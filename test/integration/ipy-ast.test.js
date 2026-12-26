const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");
const { Range, TextBuffer } = require("lumine");

describe("Ruff adapter with the real IPython AST projection", () => {
  let editor, main, adapter, registration, adapterRegistration, applyFormatResult;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    await lumine.packages.activatePackage("language-ipython");
    const formatPackage = await lumine.packages.activatePackage("code-format");
    ({ applyEdits: applyFormatResult } = require(
      path.join(formatPackage.path, "lib", "apply-edits"),
    ));
    main = (await lumine.packages.activatePackage(path.resolve(specDirectory, ".."))).mainModule;
    registration = main.consumeIpythonSource(
      lumine.packages.getActivePackage("language-ipython").mainModule.provideIPythonSource(),
    );
    adapterRegistration = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose() {} };
      },
    });
    editor = await lumine.workspace.open("mixed-ide-ruff.ipy");
    editor.setText(
      "# %% [raw]\nraw <body>\n# %%\n%%time -q\nvalue=1\n%pwd\n# %%\n%%bash -e\necho 'foreign'\n",
    );
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    await editor.whenGrammarSettled();
  });
  afterEach(async () => {
    registration?.dispose();
    adapterRegistration?.dispose();
    editor?.destroy();
    await lumine.packages.deactivatePackage("code-format");
  });
  it("shares the real Python-only text and restores magics through safe formatting blocks", async () => {
    const source = editor.getText();
    const projection = await adapter.getDocumentProjection(editor);
    assert.ok(projection.text.includes("value=1"));
    for (const hidden of ["raw <", "%%time", "%pwd", "echo 'foreign'"])
      assert.ok(!projection.text.includes(hidden));
    let current,
      active = 0,
      maximum = 0;
    const session = {
      rootPath: path.resolve(specDirectory),
      async withTemporaryDocument(item, callback) {
        current = item;
        active++;
        maximum = Math.max(maximum, active);
        try {
          return await callback(item.uri);
        } finally {
          active--;
        }
      },
      async request() {
        const lines = current.text.split("\n");
        return [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: lines.length - 1, character: lines.at(-1).length },
            },
            newText: current.text.replace("value=1", "value = 1"),
          },
        ];
      },
    };
    const edits = await adapter.formatProjectedDocument(editor, projection, {
      method: "file",
      session,
      options: {},
    });
    assert.ok(edits.length > 0);
    assert.equal(maximum, 1);
    assert.equal(active, 0);
    for (const edit of edits.sort((a, b) => b.oldRange.start.compare(a.oldRange.start)))
      editor.setTextInBufferRange(edit.oldRange, edit.newText);
    assert.equal(editor.getText(), source.replace("value=1", "value = 1"));
  });
  it("rejects an edit that crosses a protected magic header", async () => {
    const projection = await adapter.getDocumentProjection(editor);
    assert.equal(
      projection.mapEdits([{ oldRange: new Range([3, 0], [4, 7]), newText: "value = 2" }]),
      null,
    );
  });

  it("formats 1000 code cells in one temporary document and one backend request", async (t) => {
    const source = Array.from(
      { length: 1000 },
      (_, index) => `# %% Cell ${index}\nvalue_${index}=1\n`,
    ).join("");
    editor.setText(source);
    await editor.whenGrammarSettled();
    const projection = await adapter.getDocumentProjection(editor);
    let current,
      opened = 0,
      requests = 0;
    const session = {
      rootPath: path.resolve(specDirectory),
      async withTemporaryDocument(item, callback) {
        opened++;
        current = item;
        return callback(item.uri);
      },
      async request() {
        requests++;
        const lines = current.text.split("\n");
        return [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: lines.length - 1, character: lines.at(-1).length },
            },
            newText: current.text.replaceAll("=1", " = 1"),
          },
        ];
      },
    };
    const nativeDiff = t.mock.method(TextBuffer.prototype, "getChangesToText");
    const edits = await adapter.formatProjectedDocument(editor, projection, {
      method: "file",
      session,
      options: {},
    });
    assert.equal(opened, 1);
    assert.equal(requests, 1);
    assert.equal(nativeDiff.mock.callCount(), 0);
    assert.equal(new Set(edits.edits.map((edit) => edit.oldRange.start.row)).size, 1000);
    const replacement = t.mock.method(editor, "setText");
    applyFormatResult(editor, edits);
    assert.equal(replacement.mock.callCount(), 1);
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), source.replaceAll("=1", " = 1"));
  });

  it("formats canonical Python on the existing host and rejects protected or stale responses", async () => {
    const source = "# %% One\r\nfirst=1\r\n# %% Two\r\nlast=2\r\n";
    editor.setText(source);
    await editor.whenGrammarSettled();
    const projection = await adapter.getDocumentProjection(editor),
      uri = "file:///canonical-host.ipy";
    assert.equal(projection.isIdentity, true);
    const calls = [];
    let response = source.replaceAll("=", " = "),
      changeSelection = false;
    const session = {
      async request(method, params) {
        calls.push({ method, uri: params.textDocument.uri });
        if (changeSelection) editor.setCursorBufferPosition([1, 1]);
        return [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 4, character: 0 } },
            newText: response,
          },
        ];
      },
      withTemporaryDocument() {
        throw new Error("Canonical host must not open a temporary document");
      },
    };
    const result = await adapter.formatProjectedDocument(editor, projection, {
      method: "file",
      session,
      uri,
      options: {},
    });
    assert.deepEqual(calls, [{ method: "textDocument/formatting", uri }]);
    assert.equal(result.text, response);
    response = response.replace("# %% One", "# %% Changed");
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session,
        uri,
        options: {},
      }),
      null,
    );
    response = source.replaceAll("=", " = ");
    changeSelection = true;
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session,
        uri,
        options: {},
      }),
      null,
    );
    assert.equal(editor.getText(), source);
  });

  it("keeps changed wire/noqa text and partial requests on guarded temporary formatting", async () => {
    const source = "# %% One\nfirst=1\n# %% Two\nlast=2\n";
    editor.setText(source);
    await editor.whenGrammarSettled();
    const projection = await adapter.getDocumentProjection(editor);
    const wireChanged = Object.freeze(
      Object.defineProperty(Object.create(projection), "text", {
        value: source.replace("first=1", "first=1 # noqa"),
      }),
    );
    let opened = 0;
    const session = {
      async withTemporaryDocument(item, callback) {
        opened++;
        return callback("file:///temporary.ipy?format");
      },
      async request(method, params) {
        assert.equal(params.textDocument.uri, "file:///temporary.ipy?format");
        return [];
      },
    };
    assert.notEqual(
      await adapter.formatProjectedDocument(editor, wireChanged, {
        method: "file",
        session,
        uri: "file:///host.ipy",
        options: {},
      }),
      null,
    );
    assert.notEqual(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "range",
        range: new Range([1, 0], [1, 7]),
        session,
        uri: "file:///host.ipy",
        options: {},
      }),
      null,
    );
    assert.equal(opened, 2);
    const original = editor.getText();
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session,
        uri: "file:///host.ipy",
        options: {},
        signal: aborted.signal,
      }),
      null,
    );
    assert.equal(opened, 2);
    assert.equal(editor.getText(), original);
  });

  it("preserves guarded multiple reversed selections when applying Python-only edits", async (t) => {
    const source = "#%% One\r\nfirst=1; chosen=2\r\n#%% Two\r\nother=3\r\n";
    editor.setText(source);
    await editor.whenGrammarSettled();
    editor.getBuffer().clearUndoStack();
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 7]), new Range([1, 9], [1, 15])]);
    editor.getSelections()[1].setBufferRange(new Range([1, 9], [1, 15]), { reversed: true });
    const projection = await adapter.getDocumentProjection(editor);
    let document;
    const session = {
      rootPath: path.resolve(specDirectory),
      async withTemporaryDocument(item, callback) {
        document = item;
        return callback(item.uri);
      },
      async request() {
        const lines = document.text.split("\n");
        return [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: lines.length - 1, character: lines.at(-1).length },
            },
            newText: document.text.replaceAll("=", " = "),
          },
        ];
      },
    };
    const diff = t.mock.method(TextBuffer.prototype, "getChangesToText");
    const edits = await adapter.formatProjectedDocument(editor, projection, {
      method: "file",
      session,
      options: {},
    });
    assert.equal(diff.mock.callCount(), 1);
    applyFormatResult(editor, edits);
    assert.deepEqual(
      editor.getSelections().map((selection) => selection.getText()),
      ["#%% One", "chosen "],
    );
    assert.equal(editor.getSelections()[1].isReversed(), true);
    assert.equal(editor.getText(), source.replaceAll("=", " = "));
    editor.undo();
    assert.equal(editor.getText(), source);
    editor.redo();
    assert.equal(editor.getText(), source.replaceAll("=", " = "));
  });
});
