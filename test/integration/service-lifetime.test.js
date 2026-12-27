const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");

describe("Ruff consumed service lifetime", () => {
  let main;
  const edges = [];
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage(path.resolve(specDirectory, ".."))).mainModule;
  });
  afterEach(async () => {
    for (const edge of edges.splice(0)) edge.dispose();
    await lumine.packages.deactivatePackage("ide-ruff");
  });

  function publish(name, service) {
    const lease = lumine.packages.serviceHub.provide(name, "1.0.0", service);
    edges.push(lease);
    return lease;
  }

  function ideService() {
    return {
      registerAdapter: mock.fn(() => {
        return { dispose: mock.fn() };
      }),
    };
  }

  for (const [name, field] of [
    ["ide", "ide"],
    ["busy-signal", "busySignal"],
    ["tree-view.selection", "treeViewSelection"],
    ["ipython.source", "ipythonSource"],
  ]) {
    it(`preserves the renewed ${field} edge when the same provider's old edge disappears`, () => {
      const service = ideService();
      const oldEdge = publish(name, service);
      const currentEdge = publish(name, service);
      const registration = service.registerAdapter.mock.calls[0]?.result;
      if (field === "ide") assert.equal(service.registerAdapter.mock.callCount(), 1);
      oldEdge.dispose();
      assert.equal(main[field], service);
      if (registration) assert.equal(registration.dispose.mock.callCount(), 0);
      currentEdge.dispose();
      assert.equal(main[field], null);
      if (registration) assert.equal(registration.dispose.mock.callCount(), 1);
    });

    it(`restores the previous ${field} when the active provider withdraws`, () => {
      const earlier = ideService();
      const newer = ideService();
      const previous = publish(name, earlier);
      const current = publish(name, newer);
      assert.equal(main[field], newer);

      current.dispose();

      assert.equal(main[field], earlier);
      if (field === "ide") {
        assert.equal(earlier.registerAdapter.mock.callCount(), 1);
        assert.equal(earlier.registerAdapter.mock.calls[0].result.dispose.mock.callCount(), 0);
        assert.equal(newer.registerAdapter.mock.calls[0].result.dispose.mock.callCount(), 1);
      }
      previous.dispose();
      assert.equal(main[field], null);
    });
  }

  it("reads the surviving tree snapshot during another consumer's cleanup", () => {
    const hub = new lumine.packages.serviceHub.constructor();
    const earlier = { getSelectionSnapshot: () => ({ count: 1 }) };
    const current = { getSelectionSnapshot: () => ({ count: 0 }) };
    let observed;
    try {
      hub.consume("tree-view.selection", "^1", (provider) => ({
        dispose() {
          if (provider === current) observed = main.treeViewSelection;
        },
      }));
      hub.consume("tree-view.selection", "^1", main.consumeTreeViewSelection.bind(main));
      hub.provide("tree-view.selection", "1.0.0", earlier);
      hub.provide("tree-view.selection", "1.0.0", current).dispose();
      assert.equal(observed, earlier);
      assert.equal(main.treeViewSelection, earlier);
    } finally {
      hub.clear();
    }
  });

  it("republishes the current scan snapshot to the previous live linter registry", () => {
    const earlier = {
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    const newer = {
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    const registerEarlier = mock.fn(() => earlier);
    const previous = publish("linter.registry", registerEarlier);
    const duplicate = publish("linter.registry", registerEarlier);
    const current = publish("linter.registry", () => newer);
    const scanner = main.ensureProjectScanner();
    const controller = new AbortController();
    scanner.controller = controller;
    const messages = [{ location: { file: "closed.py" } }];
    const snapshots = new Map([["notebook.ipynb", "snapshot"]]);
    scanner.messages = messages;
    scanner.notebookSnapshots = snapshots;
    main.publishScanMessages(messages, undefined, snapshots);

    current.dispose();
    duplicate.dispose();

    assert.equal(registerEarlier.mock.callCount(), 1);
    assert.deepEqual(earlier.setAllMessages.mock.calls.at(-1).arguments, [
      messages,
      undefined,
      snapshots,
    ]);
    assert.equal(newer.dispose.mock.callCount(), 1);
    assert.equal(main.projectScanner, scanner);
    assert.equal(controller.signal.aborted, false);
    assert.equal(earlier.dispose.mock.callCount(), 0);
    previous.dispose();
    assert.equal(earlier.dispose.mock.callCount(), 1);
    assert.equal(controller.signal.aborted, true);
  });

  it("ignores a withdrawn server resolver result and uses fallback on the next request", async () => {
    const pending = Promise.withResolvers();
    const earlier = {
      ...ideService(),
      getServerResolver: () => ({
        select: () => ({ path: "earlier-ruff" }),
        launch: (selection) => ({ command: selection.path }),
      }),
    };
    const newer = {
      ...ideService(),
      getServerResolver: () => ({
        select: () => pending.promise,
        launch: (selection) => ({ command: selection.path }),
      }),
    };
    publish("ide", earlier);
    const current = publish("ide", newer);
    const resolving = main.resolveScanServer();

    current.dispose();
    pending.resolve({ path: "withdrawn-ruff" });

    assert.equal(await resolving, null);
    assert.deepEqual(await main.resolveScanServer(), { command: "earlier-ruff" });
  });

  it("keeps a projection with its original provider until that provider withdraws", async () => {
    const ide = ideService();
    publish("ide", ide);
    const adapter = ide.registerAdapter.mock.calls[0].arguments[0];
    const editor = { getGrammar: () => ({ scopeName: "source.python.ipy" }) };
    const projection = { isCurrent: () => true };
    const pending = Promise.withResolvers();
    const earlier = {
      isApplicable: () => true,
      project: mock.fn(async () => projection),
    };
    publish("ipython.source", earlier);
    const current = publish("ipython.source", {
      isApplicable: () => true,
      project: () => pending.promise,
    });
    const requesting = adapter.getDocumentProjection(editor);

    current.dispose();
    pending.resolve(projection);

    assert.equal(await requesting, null);
    assert.equal(earlier.project.mock.callCount(), 0);
    assert.equal(await adapter.getDocumentProjection(editor), projection);
  });

  it("moves active scan progress to the previous busy service without aborting Ruff", async (t) => {
    const activeProcess = Promise.withResolvers();
    const processStarted = Promise.withResolvers();
    const fallbackBusy = {
      add: mock.fn(),
      dispose: mock.fn(),
    };
    const activeBusy = {
      add: mock.fn(),
      dispose: mock.fn(),
    };
    publish("linter.registry", () => ({ setAllMessages() {}, dispose() {} }));
    publish("busy-signal", { create: () => fallbackBusy });
    const current = publish("busy-signal", { create: () => activeBusy });
    const scanner = main.ensureProjectScanner();
    const resolveScanServerResult = { command: "ruff" };
    t.mock.method(main, "resolveScanServer", async () => resolveScanServerResult);
    t.mock.method(scanner, "runRuff", (_command, _args, _cwd, signal) => {
      processStarted.resolve(signal);
      return activeProcess.promise;
    });
    const scanning = scanner.runScan([
      { projectPath: specDirectory, targetPaths: [specDirectory] },
    ]);
    try {
      const signal = await Promise.race([processStarted.promise, scanning]);
      assert.deepEqual(globalThis.callArgs(activeBusy.add), [["Scanning project with Ruff"]]);

      current.dispose();

      assert.equal(activeBusy.dispose.mock.callCount(), 1);
      assert.deepEqual(globalThis.callArgs(fallbackBusy.add), [["Scanning project with Ruff"]]);
      assert.equal(signal?.aborted, false);
    } finally {
      activeProcess.resolve("");
      await scanning;
    }
    assert.equal(fallbackBusy.dispose.mock.callCount(), 1);
  });

  it("keeps the current IDE edge when a replacement fails to register its adapter", () => {
    const original = { registerAdapter: () => ({ dispose() {} }) };
    edges.push(main.consumeIde(original));
    assert.throws(
      () =>
        main.consumeIde({
          registerAdapter: () => {
            throw new Error("Registration failed");
          },
        }),
      { message: "Registration failed" },
    );
    assert.equal(main.ide, original);
  });

  it("releases a rejected progress handle without retaining its registration", (t) => {
    const scanner = main.ensureProjectScanner();
    const failure = new Error("Cannot display progress");
    const handle = {
      add() {
        throw failure;
      },
      dispose: t.mock.fn(),
    };
    scanner.showingProgress = true;

    try {
      assert.throws(
        () => main.consumeBusySignal({ create: () => handle }),
        (error) => error === failure,
      );
      assert.equal(handle.dispose.mock.callCount(), 1);
      assert.equal(scanner.busyProvider, null);
      assert.equal(main.busySignal, null);
    } finally {
      scanner.showingProgress = false;
    }
  });

  it("does not start reporting through a busy service that is already retiring", () => {
    const hub = new lumine.packages.serviceHub.constructor();
    const earlier = {};
    const latest = {};
    let observed;
    try {
      hub.consume("busy-signal", "^1", (service) => ({
        dispose() {
          if (service === latest) observed = main.busySignal;
        },
      }));
      hub.consume("busy-signal", "^1", main.consumeBusySignal.bind(main));
      hub.provide("busy-signal", "1.0.0", earlier);
      hub.provide("busy-signal", "1.0.0", latest).dispose();
      assert.equal(observed, earlier);
    } finally {
      hub.clear();
    }
  });

  it("releases the previous busy resource on renewal and leaves the new one to its own edge", () => {
    const service = {};
    const oldEdge = main.consumeBusySignal(service);
    const scanner = main.ensureProjectScanner();
    const previous = { dispose: mock.fn() };
    scanner.busyProvider = previous;
    const currentEdge = main.consumeBusySignal(service);
    edges.push(oldEdge, currentEdge);
    assert.equal(previous.dispose.mock.callCount(), 1);
    const current = { dispose: mock.fn() };
    scanner.busyProvider = current;
    oldEdge.dispose();
    assert.equal(current.dispose.mock.callCount(), 0);
    currentEdge.dispose();
    assert.equal(current.dispose.mock.callCount(), 1);
  });
});
