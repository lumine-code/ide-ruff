const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");
const { Range, Point } = require("lumine");

describe("Ruff shared IPython projection", () => {
  let main, adapter, editor, serviceRegistration, adapterRegistration;
  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    main = (await lumine.packages.activatePackage(path.resolve(specDirectory, ".."))).mainModule;
    await lumine.packages.activatePackage("language-python");
    adapterRegistration = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose() {} };
      },
    });
    editor = await lumine.workspace.open("ruff-projection.ipy");
    const getGrammarResult = { scopeName: "source.python.ipy" };
    t.mock.method(editor, "getGrammar", () => getGrammarResult);
    editor.setText("# %% [raw]\nopaque <bytes>\n# %%\nx=1\n");
  });
  afterEach(() => {
    serviceRegistration?.dispose();
    serviceRegistration = null;
    adapterRegistration.dispose();
    editor.destroy();
  });
  function snapshot(overrides = {}) {
    const source = editor.getText();
    const value = {
      source,
      text: "# %% [raw]\n              \n# %%\nx=1\n",
      isCurrent: () => !editor.isDestroyed() && editor.getText() === source,
      isPythonPosition: (point) => point.row === 3,
      fromServerPosition: (point) => point,
      mapEdits: (edits) => edits,
      getFormattingBlocks: async () => [
        { range: new Range([3, 0], [4, 0]), text: "x=1\n", restore: (formatted) => formatted },
      ],
      ...overrides,
    };
    value.getFormattingBatch ??= async () => {
      const blocks = await value.getFormattingBlocks();
      return {
        text: blocks[0].text,
        restore(formatted) {
          const text = blocks[0].restore(formatted);
          return text === null ? null : [{ range: blocks[0].range, text }];
        },
        async getEditPlan(formatted) {
          const text = blocks[0].restore(formatted);
          return text === null
            ? null
            : {
                text: source.replace(blocks[0].text, text),
                edits: [{ oldRange: blocks[0].range, newText: text }],
                fallback: false,
              };
        },
      };
    };
    return Object.freeze(value);
  }
  function register(value) {
    const project = mock.fn(async () => value);
    serviceRegistration = main.consumeIpythonSource({ isApplicable: () => true, project });
    return project;
  }

  it("requests the passive shared projection instead of classifying source with regex", async () => {
    const projection = snapshot();
    const project = register(projection);
    assert.equal(adapter.needsDocumentTransform(editor), true);
    assert.equal(await adapter.getDocumentProjection(editor), projection);
    assert.ok(
      project.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [editor, { signal: undefined }]),
      ),
    );
    assert.throws(() => adapter.transformDocumentText(editor.getText(), { editor }));
  });

  it("fails closed when the AST projection provider is absent", async (t) => {
    main.ipythonSource = null;
    const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});
    assert.equal(await adapter.getDocumentProjection(editor), null);
    assert.equal(await adapter.getDocumentProjection(editor), null);
    assert.equal(warnings.mock.callCount(), 1);
  });

  it("accepts scope-only diagnostic contexts after a Python or IPython editor closes", () => {
    main.ipythonSource = null;
    for (const scope of ["source.python", "source.python.ipy"]) {
      const context = { getRootScopeDescriptor: () => [scope] };
      assert.equal(adapter.isFeatureAvailable("diagnostics", context), true);
      assert.equal(adapter.isFeatureAvailable("hover", context), true);
    }
  });

  it("keeps IPython formatting gated in neutral scope and pathname contexts", () => {
    main.ipythonSource = null;
    for (const context of [
      { getRootScopeDescriptor: () => ["source.python.ipy"] },
      { getRootScopeDescriptor: () => ({ getScopesArray: () => ["source.python.ipy"] }) },
      { getPath: () => "closed.IPY" },
    ])
      assert.equal(adapter.isFeatureAvailable("format", context), false);
    assert.equal(
      adapter.isFeatureAvailable("format", { getRootScopeDescriptor: () => ["source.python"] }),
      true,
    );
    serviceRegistration = main.consumeIpythonSource({});
    assert.equal(
      adapter.isFeatureAvailable("format", { getRootScopeDescriptor: () => ["source.python.ipy"] }),
      true,
    );
  });

  it("keeps ordinary Python incremental unless the existing noqa policy needs a transform", async (t) => {
    const result = { scopeName: "source.python" };
    editor.getGrammar.mock.mockImplementation(() => result);
    t.mock.method(editor, "getPath", () => "ordinary.py");
    lumine.config.set("ide-ruff.useNoqa", true);
    assert.equal(adapter.needsDocumentTransform(editor), false);
    lumine.config.set("ide-ruff.useNoqa", false);
    editor.setText("x = 1 # noqa\n");
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    await editor.whenGrammarSettled();
    assert.equal(adapter.needsDocumentTransform(editor), true);
    const projection = await adapter.getDocumentProjection(editor);
    assert.equal(projection.text.length, projection.source.length);
    assert.ok(!projection.text.includes("noqa"));
    const edits = projection.mapEdits([
      { oldRange: new Range([0, 0], [1, 0]), newText: projection.text },
    ]);
    assert.equal(edits[0].newText, projection.source);
    assert.deepEqual(projection.fromServerPosition(new Point(0, 4)), new Point(0, 4));
    const result2 = [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
        newText: projection.text.replace("x = 1", "x = 2"),
      },
    ];
    const request = mock.fn(async () => result2);
    const formatted = await adapter.formatProjectedDocument(editor, projection, {
      method: "file",
      uri: "file:///ordinary.py",
      options: {},
      session: { request },
    });
    assert.equal(request.mock.calls.at(-1).arguments[1].textDocument.uri, "file:///ordinary.py");
    assert.equal(formatted[0].newText, "x = 2 # noqa\n");
  });

  function formattingSession(beforeReply = () => {}) {
    const calls = [];
    let active = 0,
      maximum = 0,
      current;
    const session = {
      rootPath: path.resolve(specDirectory),
      async withTemporaryDocument(item, callback) {
        active++;
        maximum = Math.max(maximum, active);
        current = item;
        calls.push({ method: "open", item });
        try {
          return await callback(item.uri);
        } finally {
          calls.push({ method: "close", uri: item.uri });
          active--;
        }
      },
      async request(method, params) {
        beforeReply();
        calls.push({ method, params });
        return [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
            newText: current.text.replace("x=1", "x = 1"),
          },
        ];
      },
    };
    return { session, calls, maximum: () => maximum, active: () => active };
  }

  it("formats isolated blocks in the same session and leaves opaque source unchanged", async (t) => {
    const projection = snapshot();
    register(projection);
    const test = formattingSession();
    const readSelections = t.mock.method(editor, "getSelectedBufferRanges");
    const edits = await adapter.formatProjectedDocument(editor, projection, {
      method: "file",
      session: test.session,
      options: { tabSize: 4, insertSpaces: true },
    });
    assert.equal(readSelections.mock.callCount(), 1);
    assert.ok(edits.length > 0);
    assert.equal(
      edits.every((edit) => new Range([3, 0], [4, 0]).containsRange(edit.oldRange)),
      true,
    );
    assert.equal(test.calls[0].item.languageId, "python");
    assert.ok(test.calls[0].item.uri.includes("lumine-ruff-format"));
    assert.equal(test.maximum(), 1);
    assert.equal(test.active(), 0);
    assert.equal(test.calls.at(-1).method, "close");
    assert.equal(editor.getText(), projection.source);
  });

  it("returns no edits when the user changes source and still closes its temporary document", async () => {
    const projection = snapshot();
    register(projection);
    const test = formattingSession(() => editor.setText("user content"));
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session: test.session,
        options: {},
      }),
      null,
    );
    assert.equal(test.active(), 0);
    assert.equal(editor.getText(), "user content");
  });

  it("discards a reply after an IPython file changes names and returns to the original path", async () => {
    const projection = snapshot();
    const original = editor.getPath();
    const test = formattingSession(() => {
      editor.getBuffer().setPath(original + ".moved");
      editor.getBuffer().setPath(original);
    });
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session: test.session,
        options: {},
      }),
      null,
    );
    assert.equal(test.active(), 0);
    assert.equal(test.calls.at(-1).method, "close");
    assert.equal(editor.getText(), projection.source);
  });

  it("starts no temporary document when source changes during lazy block preparation", async () => {
    let release, started;
    const blocks = new Promise((resolve) => {
      release = resolve;
    });
    const preparing = new Promise((resolve) => {
      started = resolve;
    });
    const projection = snapshot({
      getFormattingBlocks: () => {
        started();
        return blocks;
      },
    });
    const test = formattingSession();
    const pending = adapter.formatProjectedDocument(editor, projection, {
      method: "file",
      session: test.session,
      options: {},
    });
    await preparing;
    editor.setText("user content");
    release([{ range: new Range([3, 0], [4, 0]), text: "x=1\n", restore: (text) => text }]);
    assert.equal(await pending, null);
    assert.equal(test.calls.length, 0);
    assert.equal(editor.getText(), "user content");
  });

  it("returns no partial edits when a formatting block cannot restore protected syntax", async () => {
    const projection = snapshot({
      getFormattingBlocks: async () => [
        { range: new Range([3, 0], [4, 0]), text: "x=1\n", restore: () => null },
      ],
    });
    register(projection);
    const test = formattingSession();
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session: test.session,
        options: {},
      }),
      null,
    );
    assert.equal(editor.getText(), projection.source);
    assert.equal(test.active(), 0);
  });

  it("honours the client invocation guard before starting formatting work", async () => {
    const projection = snapshot();
    const test = formattingSession();
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session: test.session,
        options: {},
        isInvocationCurrent: () => false,
      }),
      null,
    );
    assert.equal(test.calls.length, 0);
    assert.equal(editor.getText(), projection.source);
  });

  it("rejects malformed and overlapping server edits before restoring a block", async () => {
    const projection = snapshot();
    const test = formattingSession();
    test.session.request = async () => [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } },
        newText: "corrupted",
      },
    ];
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session: test.session,
        options: {},
      }),
      null,
    );
    test.session.request = async () => [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "a" },
      { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }, newText: "b" },
    ];
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "file",
        session: test.session,
        options: {},
      }),
      null,
    );
    assert.equal(test.active(), 0);
    assert.equal(editor.getText(), projection.source);
  });

  it("cancels source edits when the selection changes during formatting", async () => {
    const projection = snapshot();
    const test = formattingSession(() =>
      editor.setSelectedBufferRange([
        [3, 0],
        [3, 1],
      ]),
    );
    assert.equal(
      await adapter.formatProjectedDocument(editor, projection, {
        method: "range",
        range: new Range([3, 0], [4, 0]),
        session: test.session,
        options: {},
      }),
      null,
    );
    assert.equal(test.active(), 0);
    assert.equal(editor.getText(), projection.source);
  });

  it("keeps a queued request tied to the selections from its invocation", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const test = formattingSession();
    const context = { method: "file", session: test.session, options: {} };
    const held = snapshot({
      getFormattingBatch() {
        entered.resolve();
        return release.promise;
      },
    });
    const prepare = mock.fn(async () => null);
    const queued = snapshot({ getFormattingBatch: prepare });
    const first = adapter.formatProjectedDocument(editor, held, context);
    await entered.promise;
    const second = adapter.formatProjectedDocument(editor, queued, context);
    editor.setSelectedBufferRange(new Range([3, 0], [3, 1]));
    release.resolve(null);

    assert.equal(await first, null);
    assert.equal(await second, null);
    assert.equal(prepare.mock.callCount(), 0);
    assert.deepEqual(test.calls, []);
    assert.equal(editor.getText(), queued.source);
  });
});
