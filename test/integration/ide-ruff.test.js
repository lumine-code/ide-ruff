const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { resolver, serverContext } = require("../../spec/helpers/server-resolver");
const path = require("path");
const { resolveServer, configurationArgs, assetFor } = require("../../lib/server");
let main;
const sourceTransform = require("../../lib/source-transform");

const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
  });
  return { adapter, disposable };
};

describe("ide-ruff server resolution", () => {
  it("prefers the configured path", async () => {
    const launch = await resolveServer(serverContext(), process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["server"]);
  });
  it("resolves to null when ruff is nowhere on PATH", async (t) => {
    t.mock.method(resolver, "select", async () => null);
    assert.equal(await resolveServer(serverContext(), ""), null);
  });
  it("names the exact release asset for each platform it supports", () => {
    assert.equal(assetFor({ platform: "win32", arch: "x64" }), "ruff-x86_64-pc-windows-msvc.zip");
    assert.equal(
      assetFor({ platform: "darwin", arch: "arm64" }),
      "ruff-aarch64-apple-darwin.tar.gz",
    );
    assert.equal(
      assetFor({ platform: "linux", arch: "x64" }),
      "ruff-x86_64-unknown-linux-gnu.tar.gz",
    );
    // An unsupported platform says so rather than guessing a name.
    assert.equal(assetFor({ platform: "aix", arch: "ppc64" }), null);
  });
  it("maps fix policy without weakening ordinary Python undefined-name checks", () => {
    assert.deepEqual(
      configurationArgs({
        fixable: ["F401"],
        unfixable: ["B"],
      }),
      ["--config", 'lint.fixable = ["F401"]', "--config", 'lint.unfixable = ["B"]'],
    );
    assert.deepEqual(configurationArgs({}), []);
  });
});

describe("ide-ruff adapter", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    // Applies the configSchema, so the defaults the adapter reads are the ones
    // the manifest declares rather than a copy of them kept here.
    main = (await lumine.packages.activatePackage(path.resolve(specDirectory, ".."))).mainModule;
  });
  afterEach(async () => lumine.packages.deactivatePackage("ide-ruff"));

  it("registers with the language-server service", () => {
    const { adapter, disposable } = registerAdapter();
    assert.equal(adapter.id, "ide-ruff");
    assert.equal(adapter.displayName, "Ruff Language Server");
    assert.deepEqual(adapter.grammarScopes, ["source.python", "source.python.ipy"]);
    assert.equal(adapter.languageId, "python");
    assert.equal(adapter.sessionScope, "project-root");
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-ruff"]);
    assert.deepEqual(adapter.restartKeyPaths, [
      "ide-ruff.serverPath",
      "ide-ruff.useNoqa",
      "ide-ruff.configuration",
      "ide-ruff.configurationPreference",
      "ide-ruff.exclude",
      "ide-ruff.lineLength",
      "ide-ruff.fixAll",
      "ide-ruff.organizeImports",
      "ide-ruff.showSyntaxErrors",
      "ide-ruff.logLevel",
      "ide-ruff.logFile",
      "ide-ruff.lint.preview",
      "ide-ruff.lint.select",
      "ide-ruff.lint.extendSelect",
      "ide-ruff.lint.ignore",
      "ide-ruff.lint.fixable",
      "ide-ruff.lint.unfixable",
      "ide-ruff.format.preview",
      "ide-ruff.format.backend",
      "ide-ruff.codeAction.disableRuleComment",
      "ide-ruff.codeAction.fixViolation",
    ]);
    disposable.dispose();
  });

  it("launches `ruff server` in the resolution context's root", async () => {
    const { adapter, disposable } = registerAdapter();
    lumine.config.set("ide-ruff.serverPath", process.execPath);
    const launch = await adapter.resolveServer(serverContext({ rootPath: specDirectory }));
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["server"]);
    assert.equal(launch.cwd, specDirectory);
    assert.equal(launch.transport, "stdio");
    disposable.dispose();
  });

  it("maps editor settings into the ruff configuration section", () => {
    const { adapter, disposable } = registerAdapter();
    lumine.config.set("ide-ruff.lineLength", 120);
    lumine.config.set("ide-ruff.organizeImports", false);
    lumine.config.set("ide-ruff.codeAction.disableRuleComment", false);
    lumine.config.set("ide-ruff.lint.select", ["E", "F"]);
    lumine.config.set("ide-ruff.lint.extendSelect", ["B"]);
    lumine.config.set("ide-ruff.lint.ignore", ["E501"]);
    lumine.config.set("ide-ruff.exclude", ["build"]);
    lumine.config.set("ide-ruff.configurationPreference", "filesystemFirst");
    lumine.config.set("ide-ruff.logFile", "/tmp/ruff.log");
    lumine.config.set("ide-ruff.format.backend", "uv");

    const { ruff } = adapter.getSettings();
    assert.equal(ruff.lineLength, 120);
    assert.equal(ruff.fixAll, true);
    assert.equal(ruff.organizeImports, false);
    assert.equal(ruff.showSyntaxErrors, true);
    assert.equal(ruff.configurationPreference, "filesystemFirst");
    assert.equal(ruff.logFile, "/tmp/ruff.log");
    assert.deepEqual(ruff.exclude, ["build"]);
    assert.deepEqual(ruff.lint.select, ["E", "F"]);
    assert.deepEqual(ruff.lint.extendSelect, ["B"]);
    assert.deepEqual(ruff.lint.ignore, ["E501"]);
    assert.equal(ruff.codeAction.disableRuleComment.enable, false);
    assert.equal(ruff.codeAction.fixViolation.enable, true);
    assert.equal(ruff.format.backend, "uv");

    assert.equal(adapter.getWorkspaceConfiguration, undefined);
    // The startup handshake carries the same settings, unwrapped.
    assert.equal(adapter.getInitializationOptions().settings.lineLength, 120);
    disposable.dispose();
  });

  it("omits the settings Ruff should take from its own configuration file", () => {
    const { adapter, disposable } = registerAdapter();
    const { ruff } = adapter.getSettings();
    assert.equal(ruff.lineLength, undefined);
    assert.equal(ruff.configuration, undefined);
    assert.equal(ruff.exclude, undefined);
    assert.equal(ruff.lint.select, undefined);
    assert.equal(ruff.lint.extendSelect, undefined);
    assert.equal(ruff.lint.ignore, undefined);

    lumine.config.set("ide-ruff.configuration", "/etc/ruff.toml");
    assert.equal(adapter.getSettings().ruff.configuration, "/etc/ruff.toml");
    disposable.dispose();
  });

  it("keeps server linting and startup settings independent of diagnostic visibility", () => {
    const { adapter, disposable } = registerAdapter();
    const startup = adapter.getInitializationOptions();
    assert.equal(adapter.getSettings().ruff.lint.enable, true);
    lumine.config.set("ide-ruff.features.diagnostics", false);
    assert.equal(adapter.getSettings().ruff.lint.enable, true);
    assert.deepEqual(adapter.getInitializationOptions(), startup);
    lumine.config.set("ide-ruff.features.diagnostics", true, {
      scopeSelector: ".source.python.ipy",
    });
    assert.equal(adapter.getSettings().ruff.lint.enable, true);
    assert.deepEqual(adapter.getInitializationOptions(), startup);
    lumine.config.unset("ide-ruff.features.diagnostics", {
      scopeSelector: ".source.python.ipy",
    });
    disposable.dispose();
  });

  it("keeps switches that do not change synchronized text out of the restart contract", () => {
    const { adapter, disposable } = registerAdapter();
    assert.ok(!adapter.restartKeyPaths.includes("ide-ruff.features.hover"));
    assert.ok(!adapter.restartKeyPaths.includes("ide-ruff.features.format"));
    assert.ok(!adapter.restartKeyPaths.includes("ide-ruff.features.diagnostics"));
    assert.ok(adapter.restartKeyPaths.includes("ide-ruff.useNoqa"));
    assert.ok(!adapter.restartKeyPaths.includes("ide-ruff.notifyWhenMissing"));
    disposable.dispose();
  });

  it("offers a switch only for what Ruff advertises", () => {
    // Verified against the server's own initialize response: Ruff is a linter
    // and a formatter, so there is nothing to switch for completions,
    // navigation, symbols, inlay hints, code lens or semantic tokens.
    const { configSchema } = require("../../package.json");
    assert.deepEqual(Object.keys(configSchema.features.properties), [
      "diagnostics",
      "hover",
      "format",
      "codeActions",
    ]);
  });

  it("uses the shared IPython projection and keeps its same-width noqa policy", async () => {
    const { adapter, disposable } = registerAdapter();
    lumine.config.set("ide-ruff.useNoqa", false);
    const original = "# ruff: noqa: F401\nimport os  # noqa: F401\n%timeit os.getcwd()\n  value?\n";
    const editor = {
      getGrammar: () => ({ scopeName: "source.python.ipy" }),
      scopeDescriptorForBufferPosition: () => ({
        getScopesArray: () => ["source.python", "comment.line.number-sign.python"],
      }),
    };
    const snapshot = Object.freeze({
      source: original,
      text: "# ruff: noqa: F401\nimport os  # noqa: F401\n0\n  0\n",
      isCurrent: () => true,
      fromServerPosition: (point) => point,
      isPythonPosition: () => true,
      mapEdits: (edits) => edits,
    });
    const project = mock.fn(async () => snapshot);
    const provider = main.consumeIpythonSource({ isApplicable: () => true, project });
    const projection = await adapter.getDocumentProjection(editor);
    const transformed = projection.text;

    assert.ok(!transformed.includes("noqa"));
    assert.ok(!transformed.includes("%timeit"));
    assert.ok(!transformed.includes("value?"));
    assert.equal(
      projection.mapEdits([{ oldRange: {}, newText: transformed }])[0].newText,
      snapshot.text,
    );
    assert.ok(
      project.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [editor, { signal: undefined }]),
      ),
    );

    const pythonSource = "%timeit range(10)\n";
    assert.equal(
      adapter.transformDocumentText(pythonSource, {
        editor: {
          getGrammar: () => ({ scopeName: "source.python" }),
          scopeDescriptorForBufferPosition: () => ({
            getScopesArray: () => ["source.python"],
          }),
        },
      }),
      pythonSource,
    );
    provider.dispose();
    disposable.dispose();
  });

  it("uses Python selected for an IPython filename without requesting its projection", () => {
    const { adapter, disposable } = registerAdapter();
    lumine.config.set("ide-ruff.useNoqa", true);
    const editor = {
      getGrammar: () => ({ scopeName: "source.python" }),
      getPath: () => "mixed.ipy",
      scopeDescriptorForBufferPosition: () => ({ getScopesArray: () => ["source.python"] }),
    };
    assert.equal(adapter.needsDocumentTransform(editor), false);
    assert.equal(adapter.isFeatureAvailable("format", editor), true);
    assert.equal(adapter.transformDocumentText("value = 1\n", { editor }), "value = 1\n");
    disposable.dispose();
  });

  it("provides the IDE ownership contract for Python noqa projections and rejects stale syntax", async () => {
    await lumine.packages.activatePackage("language-python");
    const { adapter, disposable } = registerAdapter();
    lumine.config.set("ide-ruff.useNoqa", false);
    const editor = lumine.workspace.buildTextEditor();
    editor.setText('value = "# noqa"\nimport os # noqa: F401\n');
    lumine.grammars.assignGrammar(
      editor.getBuffer(),
      lumine.grammars.grammarForScopeName("source.python"),
    );
    try {
      const projection = await adapter.getDocumentProjection(editor);
      assert.equal(projection.text.split("\n")[0], 'value = "# noqa"');
      assert.ok(!projection.text.split("\n")[1].includes("noqa"));
      assert.equal(projection.ownsPosition([1, 2]), true);
      assert.equal(
        projection.ownsRange([
          [1, 0],
          [1, 6],
        ]),
        true,
      );
      editor.insertText("# changed\n");
      assert.equal(projection.isCurrent(), false);
      assert.equal(projection.ownsPosition([1, 2]), false);
      assert.equal(projection.mapEdits([]), null);
    } finally {
      editor.destroy();
      disposable.dispose();
    }
  });

  it("declines unavailable Python syntax before copying source and resumes its Noqa projection", async (t) => {
    await lumine.packages.activatePackage("language-python");
    const { adapter, disposable } = registerAdapter();
    lumine.config.set("ide-ruff.useNoqa", false);
    const editor = lumine.workspace.buildTextEditor();
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python"));
    editor.setText("import os # noqa: F401\n");
    await editor.whenGrammarSettled();
    const result = {
      available: false,
      reason: "failure",
    };
    const availability = mock.fn(() => result);
    Object.defineProperty(editor, "getSyntaxAvailability", { value: availability });
    const read = t.mock.method(editor, "getText");
    try {
      assert.equal(await adapter.getDocumentProjection(editor), null);
      assert.equal(read.mock.callCount(), 0);
      const result = { available: true };
      availability.mock.mockImplementation(() => result);
      assert.ok(!(await adapter.getDocumentProjection(editor)).text.includes("noqa"));
    } finally {
      editor.destroy();
      disposable.dispose();
    }
  });

  it("retires a Noqa projection waiting for grammar through None and immediate restoration", async (t) => {
    await lumine.packages.activatePackage("language-python");
    const { adapter, disposable } = registerAdapter();
    lumine.config.set("ide-ruff.useNoqa", false);
    const editor = lumine.workspace.buildTextEditor();
    const grammar = lumine.grammars.grammarForScopeName("source.python");
    editor.setGrammar(grammar);
    editor.setText("import os # noqa: F401\n");
    await editor.whenGrammarSettled();
    let finish;
    const whenGrammarSettledResult = new Promise((resolve) => (finish = resolve));
    const settled = t.mock.method(editor, "whenGrammarSettled", () => whenGrammarSettledResult);
    const read = t.mock.method(editor, "getText");
    try {
      const pending = adapter.getDocumentProjection(editor);
      editor.setGrammar(lumine.grammars.nullGrammar);
      editor.setGrammar(grammar);
      finish(true);
      assert.equal(await pending, null);
      assert.equal(read.mock.callCount(), 0);
      settled.mock.restore();
      assert.ok(!(await adapter.getDocumentProjection(editor)).text.includes("noqa"));
    } finally {
      editor.destroy();
      disposable.dispose();
    }
  });

  it("uses root scopes before falling back to an unclassified IPython filename", () => {
    const { adapter, disposable } = registerAdapter();
    lumine.config.set("ide-ruff.useNoqa", true);
    const scoped = (scopes) => ({
      getRootScopeDescriptor: () => ({ getScopesArray: () => scopes }),
      getPath: () => "mixed.ipy",
    });
    assert.equal(adapter.needsDocumentTransform(scoped(["source.python"])), false);
    assert.equal(adapter.needsDocumentTransform(scoped(["source.python.ipy"])), true);
    assert.equal(adapter.needsDocumentTransform({ getPath: () => "mixed.ipy" }), true);
    disposable.dispose();
  });
});

describe("ide-ruff source transforms", () => {
  it("leaves text untouched when no transformation is requested", () => {
    const source = "import os  # noqa: F401\n%timeit os.getcwd()\n";
    assert.equal(sourceTransform.transform(source, { maskMagic: false, useNoqa: true }), source);
  });

  it("does not hide noqa-shaped text outside a comment scope", () => {
    const source = 'label = "# noqa: F401"\nimport os  # noqa: F401\n';
    const transformed = sourceTransform.transform(source, {
      maskMagic: false,
      useNoqa: false,
      isComment: ([row]) => row === 1,
    });
    assert.ok(transformed.includes('"# noqa: F401"'));
    assert.ok(!transformed.includes("import os  # noqa"));
    assert.equal(sourceTransform.restoreNoqa(transformed), source);
  });

  it("leaves magic-looking text alone because only the AST provider classifies IPython", () => {
    const source =
      '!pip install numpy\nif ready:\n    %timeit work()\n# %% shell\n%%bash\necho "$HOME"\nfor file in *; do echo "$file"; done\n# %% python\nanswer = 42\n';
    const transformed = sourceTransform.transform(source, {
      useNoqa: true,
    });

    assert.equal(transformed, source);
  });
});
