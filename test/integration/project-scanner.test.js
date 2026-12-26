const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { resolver } = require("../../spec/helpers/server-resolver");
const fs = require("fs").promises;
const path = require("path");
const os = require("os");
const { Point } = require("lumine");

describe("Ruff project scanner", () => {
  let main, scanner, directory, delegate, registration, editor, resolverRegistration;
  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    main = (await lumine.packages.activatePackage(path.resolve(specDirectory, ".."))).mainModule;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "ide-ruff-scan-"));
    delegate = {
      dispose: mock.fn(),
      setAllMessages: mock.fn(),
    };
    registration = main.consumeLinterRegistry(() => delegate);
    delegate.setAllMessages.mock.resetCalls();
    scanner = main.ensureProjectScanner();
    const resolveScanServerResult = { command: "ruff" };
    t.mock.method(main, "resolveScanServer", async () => resolveScanServerResult);
  });
  afterEach(async () => {
    editor?.destroy();
    editor = null;
    registration?.dispose();
    registration = null;
    resolverRegistration?.dispose();
    resolverRegistration = null;
    await lumine.packages.deactivatePackage("ide-ruff");
    await fs.rm(directory, { force: true, recursive: true });
  });

  it("omits a closed None association before checking source and honors a real grammar override", async () => {
    const previous = lumine.config.get("core.customFileTypes");
    const filePath = path.join(directory, "suspended.py");
    await fs.writeFile(filePath, "unused = 1\n");
    const calls = fakeRuff(({ args }) => (args.includes("--show-files") ? filePath : "[]"));
    try {
      lumine.config.set("core.customFileTypes", {
        [lumine.grammars.nullGrammar.scopeName]: ["py"],
      });
      await scanner.runScan(scanItems());
      assert.equal(calls.length, 1);
      editor = await lumine.workspace.open(filePath);
      lumine.grammars.assignGrammar(editor, lumine.grammars.grammarForScopeName("text.plain"));
      await scanner.runScan(scanItems());
      assert.equal(calls.length, 3);
      assert.ok(calls.at(-1).args.includes(filePath));
    } finally {
      if (previous === undefined) lumine.config.unset("core.customFileTypes");
      else lumine.config.set("core.customFileTypes", previous);
    }
  });

  it("uses the client's resolver for the scanner's managed executable", async (t) => {
    main.resolveScanServer.mock.restore();
    const managed = { binaryPath: process.execPath, version: "test-version" };
    const managedServer = mock.fn(() => managed);
    const getServerResolver = mock.fn(() => resolver);
    const edge = main.consumeIde({
      registerAdapter: () => ({ dispose() {} }),
      getServerResolver,
      managedServer,
    });
    const selectResult = {
      path: process.execPath,
      kind: "executable",
      source: "managed",
      version: managed.version,
    };
    t.mock.method(resolver, "select", async () => selectResult);
    try {
      assert.deepEqual(await main.resolveScanServer(), {
        command: process.execPath,
        args: ["server"],
        version: managed.version,
      });
      assert.equal(getServerResolver.mock.callCount(), 1);
      assert.equal(managedServer.mock.callCount(), 0);
      const request = resolver.select.mock.calls.at(-1).arguments[0];
      assert.deepEqual(await request.managed(), {
        path: managed.binaryPath,
        version: managed.version,
      });
      assert.deepEqual(
        managedServer.mock.calls.map((call) => call.arguments),
        [["ide-ruff"]],
      );
    } finally {
      edge.dispose();
    }
  });

  it("uses a configured scanner executable without reading a damaged managed installation", async () => {
    main.resolveScanServer.mock.restore();
    const managedServer = mock.fn(() => {
      throw new Error("Damaged installation");
    });
    resolverRegistration = main.consumeIde({
      registerAdapter: () => ({ dispose() {} }),
      getServerResolver: () => resolver,
      managedServer,
    });
    lumine.config.set("ide-ruff.serverPath", process.execPath);
    const launch = await main.resolveScanServer();
    assert.equal(launch.command, process.execPath);
    assert.equal(managedServer.mock.callCount(), 0);
  });

  it("reports managed corruption when the scanner has no configured executable", async () => {
    main.resolveScanServer.mock.restore();
    const managedServer = mock.fn(() => {
      throw new Error("Damaged installation");
    });
    resolverRegistration = main.consumeIde({
      registerAdapter: () => ({ dispose() {} }),
      getServerResolver: () => resolver,
      managedServer,
    });
    lumine.config.set("ide-ruff.serverPath", "");
    await assert.rejects(main.resolveScanServer(), { message: "Damaged installation" });
    assert.deepEqual(
      managedServer.mock.calls.map((call) => call.arguments),
      [["ide-ruff"]],
    );
  });

  it("explains a missing client before trying a project scan", async (t) => {
    main.resolveScanServer.mock.restore();
    main.ide = null;
    t.mock.method(lumine.notifications, "addWarning", () => {});
    assert.equal(await main.resolveScanServer(), null);
    const [title, options] = lumine.notifications.addWarning.mock.calls.at(-1).arguments;
    assert.equal(title, "Ruff requires ide");
    assert.ok(options.detail.includes("Enable ide"));
  });

  const finding = (filename, extras = {}) => ({
    filename,
    code: "F821",
    message: "Undefined name",
    location: { row: 4, column: 1 },
    end_location: { row: 4, column: 6 },
    ...extras,
  });
  function projection(source, extras = {}) {
    return {
      source,
      text: "# %% [markdown]\n                 \n# %%\nvalue\n",
      isCurrent: () => true,
      fromCodePointPosition: (point) => point,
      fromServerRange: (range) => range,
      isPythonRange: (range) => range.start.row === 3,
      dispose: mock.fn(),
      ...extras,
    };
  }
  function fakeRuff(reply) {
    const calls = [];
    main.execFile = (command, args, options, callback) => {
      const call = { command, args, options, text: undefined };
      calls.push(call);
      queueMicrotask(async () => {
        try {
          callback(null, await reply(call), "");
        } catch (error) {
          callback(error, "", error.message);
        }
      });
      return {
        stdin: {
          end(text) {
            call.text = text;
          },
        },
      };
    };
    return calls;
  }
  function scanItems() {
    return [{ projectPath: directory, targetPaths: [directory] }];
  }

  it("scans discovered files and notebook cells without enabling autofix", async () => {
    const python = path.join(directory, "file.py");
    const notebook = path.join(directory, "book.ipynb");
    await fs.writeFile(python, "\n\n\nvalue\n");
    await fs.writeFile(
      notebook,
      JSON.stringify({
        cells: [
          { cell_type: "markdown", source: ["heading"] },
          { cell_type: "code", source: ["\n\n\nvalue\n"] },
        ],
      }),
    );
    lumine.config.set("ide-ruff.features.diagnostics", false);
    lumine.config.set("ide-ruff.lint.select", ["F"]);
    lumine.config.set("ide-ruff.lint.extendSelect", ["B"]);
    lumine.config.set("ide-ruff.lint.ignore", ["F401"]);
    lumine.config.set("ide-ruff.useNoqa", false);
    lumine.config.set("ide-ruff.configuration", path.join(directory, "ruff.toml"));
    lumine.config.set("ide-ruff.lineLength", 110);
    const calls = fakeRuff(({ args }) =>
      args.includes("--show-files")
        ? [python, notebook].join("\n")
        : JSON.stringify([finding(python), finding(notebook, { cell: 2 })]),
    );
    await scanner.runScan(scanItems());
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes(python));
    assert.ok(calls[1].args.includes(notebook));
    assert.ok(calls[1].args.includes("--no-fix"));
    assert.ok(calls[1].args.includes("--no-fix-only"));
    assert.ok(calls[1].args.includes("--ignore-noqa"));
    assert.ok(calls[1].args.includes('lint.select = ["F"]'));
    assert.ok(calls[1].args.includes('lint.extend-select = ["B"]'));
    assert.ok(calls[1].args.includes('lint.ignore = ["F401"]'));
    assert.ok(calls[1].args.includes("line-length = 110"));
    assert.ok(calls[1].args.includes(path.join(directory, "ruff.toml")));
    assert.equal(scanner.messages.length, 2);
    assert.equal(scanner.messages[1].location.cell, 2);
    assert.equal(scanner.notebookSnapshots.get(notebook), await fs.readFile(notebook, "utf8"));
    assert.ok(
      delegate.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          scanner.messages,
          { showProjectView: true },
          scanner.notebookSnapshots,
        ]),
      ),
    );
  });

  it("maps raw Unicode columns against each Python or notebook cell snapshot", async () => {
    const source = 'text = "😀"; missing_name\n';
    const notebook = JSON.stringify({
      cells: [
        { cell_type: "markdown", source: ["heading"] },
        { cell_type: "code", source: [source] },
      ],
    });
    const positions = { location: { row: 1, column: 13 }, end_location: { row: 1, column: 25 } };
    const messages = await scanner.rawMessages(
      [finding("unicode.py", positions), finding("unicode.ipynb", { ...positions, cell: 2 })],
      new Map([
        ["unicode.py", source],
        ["unicode.ipynb", notebook],
      ]),
      main.scanSettings(),
    );
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0].location.position, [
      [0, 13],
      [0, 25],
    ]);
    assert.deepEqual(messages[1].location.position, [
      [0, 13],
      [0, 25],
    ]);
    assert.equal(messages[1].location.cell, 2);
  });

  it("maps streamed Python and notebook CR diagnostics to physical LF buffer positions", async () => {
    const python = path.join(directory, "mixed-cr.py");
    const notebook = path.join(directory, "mixed-cr.ipynb");
    // The CRLF splits at the file reader's 64KiB boundary. The following bare
    // CR starts a Ruff logical row without starting an editor buffer row.
    const source = "x".repeat(65535) + "\r\n#😀\rmissing_name\r\nlast\r";
    await fs.writeFile(python, source);
    await fs.writeFile(
      notebook,
      JSON.stringify({
        cells: [{ cell_type: "code", source: [source.slice(0, 65536), source.slice(65536)] }],
      }),
    );
    const positions = { location: { row: 3, column: 1 }, end_location: { row: 3, column: 13 } };
    const eof = { location: { row: 5, column: 1 }, end_location: { row: 5, column: 1 } };
    fakeRuff(({ args }) =>
      args.includes("--show-files")
        ? [python, notebook].join("\n")
        : JSON.stringify([
            finding(python, positions),
            finding(python, eof),
            finding(notebook, { ...positions, cell: 1 }),
            finding(notebook, { ...eof, cell: 1 }),
          ]),
    );
    await scanner.runScan(scanItems());
    assert.equal(scanner.messages.length, 4);
    for (const file of [python, notebook]) {
      const messages = scanner.messages.filter((message) => message.location.file === file);
      assert.deepEqual(
        messages.map((message) => message.location.position),
        [
          [
            [1, 4],
            [1, 16],
          ],
          [
            [2, 5],
            [2, 5],
          ],
        ],
      );
    }
    assert.equal(scanner.messages.filter((message) => message.location.cell === 1).length, 2);
  });

  it("maps legacy in-memory source findings after bare CR without inventing buffer rows", async () => {
    const positions = { location: { row: 2, column: 1 }, end_location: { row: 2, column: 2 } };
    const messages = await scanner.rawMessages(
      [finding("bare.py", positions)],
      new Map([["bare.py", "a\rb"]]),
      main.scanSettings(),
    );
    assert.deepEqual(messages[0].location.position, [
      [0, 2],
      [0, 3],
    ]);
  });

  it("rejects notebook findings and their snapshots when the disk changes during Ruff", async () => {
    const notebook = path.join(directory, "changed.ipynb");
    const source = JSON.stringify({ cells: [{ cell_type: "code", source: ["value\n"] }] });
    await fs.writeFile(notebook, source);
    fakeRuff(async ({ args }) => {
      if (args.includes("--show-files")) return notebook;
      await fs.writeFile(
        notebook,
        JSON.stringify({
          cells: [
            { cell_type: "markdown", source: ["inserted"] },
            { cell_type: "code", source: ["value\n"] },
          ],
        }),
      );
      return JSON.stringify([
        finding(notebook, {
          cell: 1,
          location: { row: 1, column: 1 },
          end_location: { row: 1, column: 6 },
        }),
      ]);
    });
    await scanner.runScan(scanItems());
    assert.deepEqual(scanner.messages, []);
    assert.equal(scanner.notebookSnapshots.size, 0);
    assert.ok(
      delegate.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          [],
          { showProjectView: true },
          scanner.notebookSnapshots,
        ]),
      ),
    );
  });

  it("maps an ordinary Python file above the projection budget without a whole-file read", async (t) => {
    const file = path.join(directory, "large.py");
    const length = 8 * 1024 * 1024 + 1;
    await fs.writeFile(file, "x".repeat(length) + "😀missing");
    const readFile = fs.readFile.bind(fs);
    t.mock.method(fs, "readFile", (target, ...args) => {
      if (target === file) throw new Error("whole-file read forbidden");
      return readFile(target, ...args);
    });
    fakeRuff(({ args }) =>
      args.includes("--show-files")
        ? file
        : JSON.stringify([
            finding(file, {
              location: { row: 1, column: length + 2 },
              end_location: { row: 1, column: length + 9 },
            }),
          ]),
    );
    await scanner.runScan(scanItems());
    assert.equal(scanner.messages.length, 1);
    assert.deepEqual(scanner.messages[0].location.position, [
      [0, length + 2],
      [0, length + 9],
    ]);
  });

  it("rejects oversized notebook input before Ruff runs and retains the preceding scan", async (t) => {
    const file = path.join(directory, "large.ipynb");
    const handle = await fs.open(file, "w");
    try {
      await handle.truncate(25 * 1024 * 1024);
    } finally {
      await handle.close();
    }
    const preceding = [{ location: { file: "old.py" } }];
    scanner.messages = preceding;
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    const calls = fakeRuff(({ args }) => (args.includes("--show-files") ? file : "[]"));
    await scanner.runScan(scanItems());
    assert.equal(calls.length, 1);
    assert.equal(scanner.messages, preceding);
    assert.ok(notify.mock.calls.at(-1).arguments[1].detail.includes("scan budget"));
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
  });

  it("preflights open IPython source before calling a string-only projector", async (t) => {
    editor = await lumine.workspace.open(path.join(directory, "large.ipy"));
    const project = mock.fn();
    const service = main.consumeIpythonSource({ isApplicable: () => true, project });
    t.mock.method(editor.getBuffer(), "getLength", () => 600000000);
    t.mock.method(editor, "getText", () => {
      throw new Error("source was flattened");
    });
    await assert.rejects(
      scanner.scanIpython(
        editor.getPath(),
        "ruff",
        [],
        main.scanSettings(),
        new AbortController().signal,
      ),
      { message: /scan budget/ },
    );
    assert.equal(project.mock.callCount(), 0);
    service.dispose();
  });

  it("honors Ruff severities and the adapter's syntax-diagnostic switch", () => {
    const settings = main.scanSettings();
    assert.equal(
      scanner.message("sample.py", finding("sample.py", { severity: "warning" }), settings)
        .severity,
      "warning",
    );
    assert.equal(
      scanner.message("sample.py", finding("sample.py", { code: "invalid-syntax" }), {
        ...settings,
        showSyntaxErrors: false,
      }),
      null,
    );
  });

  it("uses the selected Ruff executable and never rewrites Python or notebook files", async (t) => {
    const serverPath =
      process.env.RUFF_PATH ||
      (await require("../../spec/helpers/server-resolver").findOnPath("ruff"));
    if (!serverPath) {
      return t.skip("Ruff is not installed");
    }
    main.resolveScanServer.mock.restore();
    resolverRegistration = main.consumeIde({
      registerAdapter: () => ({ dispose() {} }),
      getServerResolver: () => resolver,
      managedServer: () => null,
    });
    main.execFile = require("child_process").execFile;
    lumine.config.set("ide-ruff.serverPath", serverPath);
    lumine.config.set("ide-ruff.lint.select", ["F401", "F821"]);
    const python = path.join(directory, "unicode.py");
    const notebook = path.join(directory, "unicode.ipynb");
    const source = 'import os\ntext = "😀"; missing_name\n';
    const notebookSource = JSON.stringify({
      cells: [
        { cell_type: "markdown", metadata: {}, source: ["heading"] },
        {
          cell_type: "code",
          metadata: {},
          source: source.split(/(?<=\n)/),
          outputs: [],
          execution_count: null,
        },
      ],
      metadata: { language_info: { name: "python" } },
      nbformat: 4,
      nbformat_minor: 5,
    });
    await fs.writeFile(python, source);
    await fs.writeFile(notebook, notebookSource);
    await fs.writeFile(path.join(directory, "ruff.toml"), "fix = true\n");
    await scanner.runScan(scanItems());
    assert.equal(await fs.readFile(python, "utf8"), source);
    assert.equal(await fs.readFile(notebook, "utf8"), notebookSource);
    const undefinedNames = scanner.messages.filter((message) =>
      message.excerpt.startsWith("F821:"),
    );
    assert.equal(undefinedNames.length, 2);
    for (const message of undefinedNames)
      assert.deepEqual(message.location.position, [
        [1, 13],
        [1, 25],
      ]);
    assert.equal(
      undefinedNames.find((message) => message.location.file === notebook).location.cell,
      2,
    );
  });

  it("projects closed IPython files serially and uses the open buffer snapshot", async (t) => {
    const first = path.join(directory, "first.ipy");
    const second = path.join(directory, "second.ipy");
    const openPath = path.join(directory, "open.ipy");
    const source = "# %% [markdown]\n# Literal heading\n# %%\nvalue\n";
    await fs.writeFile(first, source);
    await fs.writeFile(second, source);
    editor = await lumine.workspace.open(openPath);
    editor.setText(source);
    let active = 0,
      maximum = 0;
    const closed = [];
    const snapshots = [];
    const project = mock.fn(async () => projection(source));
    const service = main.consumeIpythonSource({
      isApplicable: () => true,
      project,
      async projectText(text, { filePath }) {
        closed.push(filePath);
        const value = projection(text);
        snapshots.push(value);
        active++;
        maximum = Math.max(maximum, active);
        await Promise.resolve();
        active--;
        return value;
      },
    });
    const calls = fakeRuff(({ args }) =>
      args.includes("--show-files")
        ? [first, openPath, second, first].join("\n")
        : JSON.stringify([
            finding(args.find((arg) => arg.startsWith("--stdin-filename=")).slice(17)),
          ]),
    );
    const allEditors = t.mock.method(lumine.workspace, "getTextEditors");
    const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
    await scanner.runScan(scanItems());
    assert.equal(allEditors.mock.callCount(), 0);
    assert.deepEqual(
      lookup.mock.calls
        .map((call) => call.arguments)
        .filter(([, options]) => options?.exact)
        .map(([file]) => file),
      [first, openPath, second],
    );
    assert.deepEqual(closed, [first, second]);
    assert.equal(maximum, 1);
    assert.notEqual(project.mock.callCount(), 0);
    assert.equal(project.mock.calls.at(-1).arguments[0], editor);
    assert.equal(calls.length, 4);
    for (const call of calls.slice(1)) {
      assert.equal(call.text, projection(source).text);
      assert.ok(call.args.includes("--extension=ipy:python"));
      assert.ok(!call.text.includes("Literal heading"));
    }
    for (const snapshot of snapshots) assert.equal(snapshot.dispose.mock.callCount(), 1);
    assert.equal(scanner.messages.length, 3);
    assert.equal(editor.getText(), source);
    service.dispose();
  });

  it("uses disk for a differently spelled IPython path while preserving the open editor", async () => {
    const filePath = path.join(directory, "source.ipy");
    const alias = directory + path.sep + "." + path.sep + "source.ipy";
    await fs.writeFile(filePath, "from disk\n");
    editor = await lumine.workspace.open(filePath);
    editor.setText("unsaved\n");
    const project = mock.fn();
    const projectText = mock.fn(async (text) => projection(text));
    const service = main.consumeIpythonSource({ isApplicable: () => true, project, projectText });
    fakeRuff(() => "[]");
    try {
      assert.deepEqual(lumine.workspace.getTextEditorsForPath(alias), [editor]);
      await scanner.scanIpython(
        alias,
        "ruff",
        [],
        main.scanSettings(),
        new AbortController().signal,
      );
      assert.equal(project.mock.callCount(), 0);
      assert.equal(projectText.mock.callCount(), 1);
      const [text, options] = projectText.mock.calls[0].arguments;
      assert.equal(text, "from disk\n");
      assert.equal(options.filePath, alias);
      assert.equal(editor.getText(), "unsaved\n");
    } finally {
      service.dispose();
    }
  });

  it("maps projected codepoint positions and drops findings in protected source", () => {
    const convert = mock.fn((point) => new Point(point.row, point.column + 1));
    const value = projection("source", { fromCodePointPosition: convert });
    const messages = scanner.projectedMessages(
      "mixed.ipy",
      [
        finding("mixed.ipy"),
        finding("mixed.ipy", {
          location: { row: 2, column: 1 },
          end_location: { row: 2, column: 5 },
        }),
      ],
      value,
      main.scanSettings(),
    );
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].location.position, [
      [3, 1],
      [3, 6],
    ]);
    assert.equal(convert.mock.callCount(), 4);
  });

  it("disposes closed snapshots and rejects results when the disk source changes", async () => {
    const filePath = path.join(directory, "closed.ipy");
    await fs.writeFile(filePath, "before");
    const value = projection("before");
    const service = main.consumeIpythonSource({ projectText: async () => value });
    fakeRuff(async () => {
      await fs.writeFile(filePath, "changed on disk");
      return JSON.stringify([finding(filePath)]);
    });
    const controller = new AbortController();
    assert.deepEqual(
      await scanner.scanIpython(filePath, "ruff", [], main.scanSettings(), controller.signal),
      [],
    );
    assert.equal(value.dispose.mock.callCount(), 1);
    assert.equal(await fs.readFile(filePath, "utf8"), "changed on disk");
    service.dispose();
  });

  it("rejects open IPython results after edits, Save As or cancellation", async () => {
    editor = await lumine.workspace.open(path.join(directory, "open.ipy"));
    editor.setText("value\n");
    const service = main.consumeIpythonSource({
      isApplicable: () => true,
      project: async () => projection(editor.getText()),
    });
    for (const change of [
      () => editor.setText("changed"),
      () => editor.getBuffer().setPath(path.join(directory, "renamed.ipy")),
    ]) {
      fakeRuff(() => {
        change();
        return JSON.stringify([finding(editor.getPath())]);
      });
      const controller = new AbortController();
      assert.deepEqual(
        await scanner.scanIpython(
          editor.getPath(),
          "ruff",
          [],
          main.scanSettings(),
          controller.signal,
        ),
        [],
      );
    }
    const controller = new AbortController();
    fakeRuff(() => {
      controller.abort();
      return "[]";
    });
    assert.deepEqual(
      await scanner.scanIpython(
        editor.getPath(),
        "ruff",
        [],
        main.scanSettings(),
        controller.signal,
      ),
      [],
    );
    service.dispose();
  });

  it("never sends mixed IPython source when the projection service is absent", async () => {
    main.ipythonSource = null;
    const calls = fakeRuff(() => "[]");
    assert.deepEqual(
      await scanner.scanIpython(
        "absent.ipy",
        "ruff",
        [],
        main.scanSettings(),
        new AbortController().signal,
      ),
      [],
    );
    assert.equal(calls.length, 0);
  });

  it("stops an in-flight process and publishes nothing after registry disposal", async () => {
    let release, began;
    const started = new Promise((resolve) => {
      began = resolve;
    });
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    const calls = fakeRuff(() => {
      began();
      return waiting;
    });
    const pending = scanner.runScan(scanItems());
    await started;
    registration.dispose();
    release(path.join(directory, "file.py"));
    await pending;
    assert.equal(calls[0].options.signal.aborted, true);
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
    assert.notEqual(delegate.dispose.mock.callCount(), 0);
    assert.equal(scanner.controller, null);
  });

  it("aborts a running scan when its file is added to the workspace already using None", async () => {
    const filePath = path.join(directory, "file.py");
    await fs.writeFile(filePath, "unused = 1\n");
    let release, began;
    const started = new Promise((resolve) => (began = resolve));
    const waiting = new Promise((resolve) => (release = resolve));
    const calls = fakeRuff(({ args }) => {
      if (args.includes("--show-files")) return filePath;
      began();
      return waiting;
    });
    const pending = scanner.runScan(scanItems());
    await started;
    editor = lumine.workspace.buildTextEditor();
    editor.getBuffer().setPath(filePath);
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    try {
      lumine.workspace.getActivePane().addItem(editor);
      assert.equal(calls[1].options.signal.aborted, true);
    } finally {
      release("[]");
      await pending;
    }
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
    assert.equal(scanner.controller, null);
  });

  it("reports failed processes and retains the preceding successful scan", async (t) => {
    scanner.messages = [{ location: { file: "old.py" } }];
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    main.execFile = (_command, _args, _options, callback) => {
      queueMicrotask(() =>
        callback(Object.assign(new Error("failed"), { code: 2 }), "", "invalid config"),
      );
    };
    await scanner.runScan(scanItems());
    assert.ok(
      notify.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "Ruff project scan failed",
          { detail: "invalid config" },
        ]),
      ),
    );
    assert.deepEqual(scanner.messages, [{ location: { file: "old.py" } }]);
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
  });

  it("aborts a scan and clears its full cache when project folders change", async () => {
    const messages = [{ location: { file: path.join(directory, "old.py") } }];
    scanner.messages = messages;
    scanner.notebookSnapshots = new Map([["old.ipynb", "saved notebook"]]);
    main.publishScanMessages(messages, undefined, scanner.notebookSnapshots);
    let release, began;
    const started = new Promise((resolve) => {
      began = resolve;
    });
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    const calls = fakeRuff(() => {
      began();
      return waiting;
    });
    const pending = scanner.runScan(scanItems());
    await started;
    lumine.project.setPaths([directory]);
    assert.equal(calls[0].options.signal.aborted, true);
    assert.deepEqual(main.scanMessages, []);
    assert.equal(main.scanNotebookSnapshots.size, 0);
    assert.deepEqual(scanner.messages, []);
    assert.equal(scanner.notebookSnapshots.size, 0);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
    release(path.join(directory, "old.py"));
    await pending;
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
    assert.notEqual(main.ensureProjectScanner(), scanner);
  });

  it("groups existing tree selections by project and rejects empty selections", async (t) => {
    const other = path.join(directory, "other");
    await fs.mkdir(other);
    const first = path.join(directory, "file.py");
    const second = path.join(other, "file.py");
    await fs.writeFile(first, "x");
    await fs.writeFile(second, "x");
    lumine.project.setPaths([other, directory]);
    scanner = main.ensureProjectScanner();
    assert.equal(scanner.disposed, false);
    const service = main.consumeTreeViewSelection({
      selectedPaths: () => [first, second, first, path.join(directory, "missing")],
    });
    assert.deepEqual(await scanner.selectedScanItems(), [
      { projectPath: directory, targetPaths: [first] },
      { projectPath: other, targetPaths: [second] },
    ]);
    service.dispose();
    const notify = t.mock.method(lumine.notifications, "addWarning", () => {});
    await scanner.runSelectedScan();
    assert.notEqual(notify.mock.callCount(), 0);
  });

  it("clears busy progress when a scan finishes or its service disappears", async () => {
    const busy = { add: mock.fn(), dispose: mock.fn() };
    const service = main.consumeBusySignal({ create: () => busy });
    fakeRuff(() => "");
    await scanner.runScan(scanItems());
    assert.ok(
      busy.add.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["Scanning project with Ruff"]),
      ),
    );
    assert.equal(busy.dispose.mock.callCount(), 1);
    scanner.busyProvider = busy;
    service.dispose();
    assert.equal(busy.dispose.mock.callCount(), 2);
    assert.equal(main.busySignal, null);
  });

  it("keeps fresh service clears synchronous without starting scan observers", () => {
    const coordinator = {
      setAllMessages: mock.fn(),
      dispose() {},
    };
    const service = {
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: mock.fn(() => coordinator),
    };
    const edge = main.consumeIde(service);
    assert.equal(service.createProjectDiagnostics.mock.callCount(), 0);
    assert.ok(
      delegate.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [[], undefined, main.scanNotebookSnapshots]),
      ),
    );
    main.publishScanMessages([], undefined, new Map());
    assert.equal(service.createProjectDiagnostics.mock.callCount(), 0);
    const options = { showProjectView: true };
    const snapshots = new Map();
    main.publishScanMessages([], options, snapshots);
    assert.equal(service.createProjectDiagnostics.mock.callCount(), 1);
    assert.ok(
      coordinator.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [[], options, snapshots]),
      ),
    );
    main.publishScanMessages([]);
    assert.equal(service.createProjectDiagnostics.mock.callCount(), 1);
    edge.dispose();
  });

  it("coordinates an empty notebook scan snapshot when the IDE connects", () => {
    const snapshots = new Map([["clean.ipynb", "saved notebook"]]);
    scanner.notebookSnapshots = snapshots;
    main.publishScanMessages([], undefined, snapshots);
    assert.ok(
      delegate.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [[], undefined, snapshots]),
      ),
    );
    const coordinator = {
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    const service = {
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: mock.fn(() => coordinator),
    };
    const edge = main.consumeIde(service);
    assert.ok(
      service.createProjectDiagnostics.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["ide-ruff", delegate]),
      ),
    );
    assert.ok(
      coordinator.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [[], undefined, snapshots]),
      ),
    );
    edge.dispose();
    assert.equal(coordinator.dispose.mock.callCount(), 1);
    assert.ok(
      delegate.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [[], undefined, snapshots]),
      ),
    );
  });

  it("passes cached scans to the IDE coordinator and restores raw results on edge loss", () => {
    const messages = [{ location: { file: "closed.py" } }];
    scanner.messages = messages;
    const notebookSnapshots = new Map([["closed.ipynb", "saved notebook"]]);
    scanner.notebookSnapshots = notebookSnapshots;
    const coordinator = {
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    const service = {
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: mock.fn(() => coordinator),
    };
    const edge = main.consumeIde(service);
    assert.ok(
      service.createProjectDiagnostics.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["ide-ruff", delegate]),
      ),
    );
    assert.ok(
      coordinator.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [messages, undefined, notebookSnapshots]),
      ),
    );
    edge.dispose();
    assert.equal(coordinator.dispose.mock.callCount(), 1);
    assert.ok(
      delegate.setAllMessages.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [messages, undefined, notebookSnapshots]),
      ),
    );
  });

  it("retains notebook invalidations before the IDE edge disappears or reconnects", () => {
    const messages = [{ location: { file: "changed.ipynb", cell: 1 } }];
    scanner.messages = messages;
    main.publishScanMessages(messages);
    let valid = messages;
    const coordinator = {
      getMessages: () => valid,
      setAllMessages: mock.fn(),
      dispose: mock.fn(),
    };
    const service = {
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: () => coordinator,
    };
    const edge = main.consumeIde(service);
    valid = [];
    edge.dispose();
    assert.deepEqual(main.scanMessages, []);
    assert.deepEqual(scanner.messages, []);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
    const nextEdge = main.consumeIde(service);
    assert.deepEqual(coordinator.setAllMessages.mock.calls.at(-1).arguments[0], []);
    nextEdge.dispose();
  });

  it("retains notebook invalidations when the scan registry is replaced", () => {
    const messages = [{ location: { file: "changed.ipynb", cell: 1 } }];
    scanner.messages = messages;
    main.publishScanMessages(messages);
    let valid = messages;
    const edge = main.consumeIde({
      registerAdapter: () => ({ dispose() {} }),
      createProjectDiagnostics: () => ({
        getMessages: () => valid,
        setAllMessages() {},
        dispose() {},
      }),
    });
    valid = [];
    registration.dispose();
    assert.deepEqual(main.scanMessages, []);
    const nextDelegate = { dispose() {}, setAllMessages: mock.fn() };
    registration = main.consumeLinterRegistry(() => nextDelegate);
    assert.deepEqual(main.ensureProjectScanner().messages, []);
    edge.dispose();
    assert.deepEqual(nextDelegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });
});
