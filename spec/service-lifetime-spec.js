const path = require("node:path");

describe("Ruff consumed service lifetime", () => {
  let main;
  const edges = [];
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage(path.resolve(__dirname, ".."))).mainModule;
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
      registerAdapter: jasmine.createSpy("register adapter").and.callFake(() => {
        return { dispose: jasmine.createSpy("dispose adapter") };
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
      const registration = service.registerAdapter.calls.first()?.returnValue;
      if (field === "ide") expect(service.registerAdapter).toHaveBeenCalledTimes(1);
      oldEdge.dispose();
      expect(main[field]).toBe(service);
      if (registration) expect(registration.dispose).not.toHaveBeenCalled();
      currentEdge.dispose();
      expect(main[field]).toBeNull();
      if (registration) expect(registration.dispose).toHaveBeenCalledTimes(1);
    });

    it(`restores the previous ${field} when the active provider withdraws`, () => {
      const earlier = ideService();
      const newer = ideService();
      const previous = publish(name, earlier);
      const current = publish(name, newer);
      expect(main[field]).toBe(newer);

      current.dispose();

      expect(main[field]).toBe(earlier);
      if (field === "ide") {
        expect(earlier.registerAdapter).toHaveBeenCalledTimes(1);
        expect(earlier.registerAdapter.calls.first().returnValue.dispose).not.toHaveBeenCalled();
        expect(newer.registerAdapter.calls.first().returnValue.dispose).toHaveBeenCalledTimes(1);
      }
      previous.dispose();
      expect(main[field]).toBeNull();
    });
  }

  it("republishes the current scan snapshot to the previous live linter registry", () => {
    const earlier = {
      setAllMessages: jasmine.createSpy("earlier publish"),
      dispose: jasmine.createSpy("dispose earlier delegate"),
    };
    const newer = {
      setAllMessages: jasmine.createSpy("newer publish"),
      dispose: jasmine.createSpy("dispose newer delegate"),
    };
    const registerEarlier = jasmine.createSpy("earlier registry").and.returnValue(earlier);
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

    expect(registerEarlier).toHaveBeenCalledTimes(1);
    expect(earlier.setAllMessages.calls.mostRecent().args).toEqual([
      messages,
      undefined,
      snapshots,
    ]);
    expect(newer.dispose).toHaveBeenCalledTimes(1);
    expect(main.projectScanner).toBe(scanner);
    expect(controller.signal.aborted).toBe(false);
    expect(earlier.dispose).not.toHaveBeenCalled();
    previous.dispose();
    expect(earlier.dispose).toHaveBeenCalledTimes(1);
    expect(controller.signal.aborted).toBe(true);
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

    expect(await resolving).toBeNull();
    expect(await main.resolveScanServer()).toEqual({ command: "earlier-ruff" });
  });

  it("keeps a projection with its original provider until that provider withdraws", async () => {
    const ide = ideService();
    publish("ide", ide);
    const adapter = ide.registerAdapter.calls.first().args[0];
    const editor = { getGrammar: () => ({ scopeName: "source.python.ipy" }) };
    const projection = { isCurrent: () => true };
    const pending = Promise.withResolvers();
    const earlier = {
      isApplicable: () => true,
      project: jasmine.createSpy("earlier projection").and.resolveTo(projection),
    };
    publish("ipython.source", earlier);
    const current = publish("ipython.source", {
      isApplicable: () => true,
      project: () => pending.promise,
    });
    const requesting = adapter.getDocumentProjection(editor);

    current.dispose();
    pending.resolve(projection);

    expect(await requesting).toBeNull();
    expect(earlier.project).not.toHaveBeenCalled();
    expect(await adapter.getDocumentProjection(editor)).toBe(projection);
  });

  it("moves active scan progress to the previous busy service without aborting Ruff", async () => {
    const activeProcess = Promise.withResolvers();
    const processStarted = Promise.withResolvers();
    const fallbackBusy = {
      add: jasmine.createSpy("fallback add"),
      dispose: jasmine.createSpy("fallback dispose"),
    };
    const activeBusy = {
      add: jasmine.createSpy("active add"),
      dispose: jasmine.createSpy("active dispose"),
    };
    publish("linter.registry", () => ({ setAllMessages() {}, dispose() {} }));
    publish("busy-signal", { create: () => fallbackBusy });
    const current = publish("busy-signal", { create: () => activeBusy });
    const scanner = main.ensureProjectScanner();
    spyOn(main, "resolveScanServer").and.resolveTo({ command: "ruff" });
    spyOn(scanner, "runRuff").and.callFake((_command, _args, _cwd, signal) => {
      processStarted.resolve(signal);
      return activeProcess.promise;
    });
    const scanning = scanner.runScan([{ projectPath: __dirname, targetPaths: [__dirname] }]);
    try {
      const signal = await Promise.race([processStarted.promise, scanning]);
      expect(activeBusy.add).toHaveBeenCalledOnceWith("Scanning project with Ruff");

      current.dispose();

      expect(activeBusy.dispose).toHaveBeenCalledTimes(1);
      expect(fallbackBusy.add).toHaveBeenCalledOnceWith("Scanning project with Ruff");
      expect(signal?.aborted).toBe(false);
    } finally {
      activeProcess.resolve("");
      await scanning;
    }
    expect(fallbackBusy.dispose).toHaveBeenCalledTimes(1);
  });

  it("keeps the current IDE edge when a replacement fails to register its adapter", () => {
    const original = { registerAdapter: () => ({ dispose() {} }) };
    edges.push(main.consumeIde(original));
    expect(() =>
      main.consumeIde({
        registerAdapter: () => {
          throw new Error("Registration failed");
        },
      }),
    ).toThrowError("Registration failed");
    expect(main.ide).toBe(original);
  });

  it("releases the previous busy resource on renewal and leaves the new one to its own edge", () => {
    const service = {};
    const oldEdge = main.consumeBusySignal(service);
    const scanner = main.ensureProjectScanner();
    const previous = { dispose: jasmine.createSpy("previous busy resource") };
    scanner.busyProvider = previous;
    const currentEdge = main.consumeBusySignal(service);
    edges.push(oldEdge, currentEdge);
    expect(previous.dispose).toHaveBeenCalledTimes(1);
    const current = { dispose: jasmine.createSpy("current busy resource") };
    scanner.busyProvider = current;
    oldEdge.dispose();
    expect(current.dispose).not.toHaveBeenCalled();
    currentEdge.dispose();
    expect(current.dispose).toHaveBeenCalledTimes(1);
  });
});
