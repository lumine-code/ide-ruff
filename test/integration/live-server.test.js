const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Range, TextBuffer } = require("lumine");
let main;
const { findOnPath } = require("../../spec/helpers/server-resolver");
const { LiveLspClient, fileUri } = require("../../spec/helpers/live-lsp-client");

describe("ide-ruff native server", () => {
  let serverPath;
  let adapter, client, disposable, rootPath, formatEditor, projectionRegistration;

  before(
    async () => {
      serverPath = process.env.RUFF_PATH || (await findOnPath("ruff"));
    },
    { timeout: 20000 },
  );

  beforeEach(
    async () => {
      if (!serverPath) return;

      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-ruff-live-"));
      main = (await lumine.packages.activatePackage(path.resolve(specDirectory, ".."))).mainModule;
      lumine.config.set("ide-ruff.serverPath", serverPath);
      disposable = main.consumeIde({
        registerAdapter(registered) {
          adapter = registered;
          return { dispose() {} };
        },
        reportMissingServer() {},
      });
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 20000 },
  );

  afterEach(
    async () => {
      if (!serverPath) return;
      formatEditor?.destroy();
      formatEditor = null;
      projectionRegistration?.dispose();
      projectionRegistration = null;
      await client.stop();
      disposable.dispose();
      lumine.config.unset("ide-ruff.serverPath");
      await lumine.packages.deactivatePackage("ide-ruff");
      fs.rmSync(rootPath, { recursive: true, force: true });
    },
    { timeout: 20000 },
  );

  it(
    "keeps ordinary Python undefined-name diagnostics while serving Ruff features",
    { timeout: 20000 },
    async (t) => {
      if (!serverPath) return t.skip("ruff is unavailable");
      const { capabilities, serverInfo } = await client.start();
      assert.ok(serverInfo.name.toLowerCase().includes("ruff"));
      assert.equal(capabilities.diagnosticProvider.identifier, "Ruff");
      const formatting =
        capabilities.documentFormattingProvider ||
        (await client.registrationFor("textDocument/formatting"));
      assert.ok(formatting);
      assert.equal(capabilities.hoverProvider, true);

      const uri = fileUri(path.join(rootPath, "history.py"));
      client.open(uri, "value=1\nprint(_)\n");
      const report = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.equal(
        report.items.some(({ code }) => code === "F821"),
        true,
      );
      assert.ok(
        Array.isArray(
          await client.request("textDocument/formatting", {
            textDocument: { uri },
            options: { tabSize: 4, insertSpaces: true },
          }),
        ),
      );
    },
  );

  it(
    "keeps a query-URI formatting document separate from the real IPython path",
    { timeout: 20000 },
    async (t) => {
      if (!serverPath) return t.skip("ruff is unavailable");
      await client.start();
      const hostUri = fileUri(path.join(rootPath, "document.ipy"));
      const temporary = new URL(hostUri);
      temporary.searchParams.set("lumine-ruff-format", "live-proof");
      client.open(hostUri, "host_value = 1\nmissing_host_name\n");
      client.open(temporary.href, "block_value=1\n");
      try {
        const edits = await client.request("textDocument/formatting", {
          textDocument: { uri: temporary.href },
          options: { tabSize: 4, insertSpaces: true },
        });
        assert.ok(edits.length > 0);
        assert.equal(
          edits.some((edit) => edit.newText.includes("block_value = 1")),
          true,
        );
        const report = await client.request("textDocument/diagnostic", {
          textDocument: { uri: hostUri },
        });
        assert.equal(
          report.items.some(
            (diagnostic) =>
              diagnostic.code === "F821" && diagnostic.message.includes("missing_host_name"),
          ),
          true,
        );
      } finally {
        client.connection.sendNotification("textDocument/didClose", {
          textDocument: { uri: temporary.href },
        });
      }
      const after = await client.request("textDocument/diagnostic", {
        textDocument: { uri: hostUri },
      });
      assert.equal(
        after.items.some((diagnostic) => diagnostic.code === "F821"),
        true,
      );
    },
  );

  it(
    "applies the real Ruff single-edit response without a scratch buffer and keeps trailing bytes",
    { timeout: 20000 },
    async (t) => {
      if (!serverPath) return t.skip("ruff is unavailable");
      await client.start();
      const source = "# preserved header\r\nvalue='😀'; result=1\r\n";
      const uri = fileUri(path.join(rootPath, "single-edit.py"));
      client.open(uri, source);
      const edits = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 4, insertSpaces: true },
      });
      assert.equal(edits.length, 1);
      const reference = new TextBuffer({ text: source });
      try {
        const change = edits[0];
        reference.setTextInRange(
          [
            [change.range.start.line, change.range.start.character],
            [change.range.end.line, change.range.end.character],
          ],
          change.newText,
          { normalizeLineEndings: false },
        );
        const constructed = t.mock.method(TextBuffer.prototype, "setHistoryProvider");
        const formatted = require("../../lib/server-edits")(source, edits);
        assert.equal(constructed.mock.callCount(), 0);
        assert.equal(formatted, reference.getText());
        assert.ok(formatted.includes("result = 1"));
        assert.ok(formatted.includes("😀"));
        assert.equal(formatted.endsWith("\r\n"), true);
      } finally {
        reference.destroy();
      }
    },
  );

  it(
    "formats canonical cells through the real host URI with one request and exact headers",
    { timeout: 20000 },
    async (t) => {
      if (!serverPath) return t.skip("ruff is unavailable");
      await lumine.packages.activatePackage("language-ipython");
      projectionRegistration = main.consumeIpythonSource(
        lumine.packages.getActivePackage("language-ipython").mainModule.provideIPythonSource(),
      );
      const filePath = path.join(rootPath, "canonical.ipy"),
        source = "# %% One\r\nfirst=1\r\n# %% Two\r\nlast=2\r\n";
      formatEditor = await lumine.workspace.open(filePath);
      formatEditor.setText(source);
      lumine.grammars.assignLanguageMode(formatEditor.getBuffer(), "source.python.ipy");
      await formatEditor.whenGrammarSettled();
      const projection = await adapter.getDocumentProjection(formatEditor),
        uri = fileUri(filePath);
      await client.start();
      client.open(uri, projection.text);
      let requests = 0;
      const session = {
        rootPath,
        request(method, params) {
          requests++;
          assert.equal(params.textDocument.uri, uri);
          return client.request(method, params);
        },
        withTemporaryDocument() {
          throw new Error("No canonical temporary document expected");
        },
      };
      const result = await adapter.formatProjectedDocument(formatEditor, projection, {
        method: "file",
        session,
        uri,
        options: { tabSize: 4, insertSpaces: true },
      });
      assert.equal(requests, 1);
      assert.notEqual(result, null);
      assert.ok(result.text.includes("# %% One\r\nfirst = 1\r\n# %% Two\r\nlast = 2\r\n"));
      assert.equal(result.isCurrent(), true);
      formatEditor.setTextInBufferRange(
        [
          [1, 0],
          [1, 0],
        ],
        "changed = 3\r\n",
      );
      assert.equal(result.isCurrent(), false);
    },
  );

  it(
    "retains native notebook Python under %%time while excluding Markdown",
    { timeout: 20000 },
    async (t) => {
      if (!serverPath) return t.skip("ruff is unavailable");
      await client.start();
      const uri = fileUri(path.join(rootPath, "notebook.ipynb"));
      const cellPrefix = `vscode-notebook-cell:${uri.slice("file:".length)}`;
      const codeUri = `${cellPrefix}#code`;
      const markdownUri = `${cellPrefix}#markdown`;
      const plainUri = `${cellPrefix}#plain`;
      const reports = new Map();
      client.connection.onNotification(
        "textDocument/publishDiagnostics",
        ({ uri: documentUri, diagnostics }) => reports.set(documentUri, diagnostics),
      );
      await client.connection.sendNotification("notebookDocument/didOpen", {
        notebookDocument: {
          uri,
          notebookType: "jupyter-notebook",
          version: 1,
          metadata: { language_info: { name: "python" } },
          cells: [
            { kind: 1, document: markdownUri },
            { kind: 2, document: codeUri },
            { kind: 2, document: plainUri },
          ],
        },
        cellTextDocuments: [
          { uri: markdownUri, languageId: "markdown", version: 1, text: "missing_markdown_name\n" },
          { uri: codeUri, languageId: "python", version: 1, text: "%%time\nmissing_body_name\n" },
          { uri: plainUri, languageId: "python", version: 1, text: "missing_plain_name\n" },
        ],
      });
      const deadline = Date.now() + 2000;
      do {
        if (
          reports
            .get(plainUri)
            ?.some((diagnostic) => diagnostic.message.includes("missing_plain_name")) &&
          reports
            .get(codeUri)
            ?.some((diagnostic) => diagnostic.message.includes("missing_body_name"))
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      } while (Date.now() < deadline);
      assert.equal(
        reports
          .get(plainUri)
          ?.some((diagnostic) => diagnostic.message.includes("missing_plain_name")),
        true,
      );
      const diagnostics = reports.get(codeUri) || [];
      const missing = diagnostics.find((diagnostic) => diagnostic.code === "F821");
      assert.ok(missing.message.includes("missing_body_name"));
      assert.equal(missing.range.start.line, 1);
      assert.equal(
        diagnostics.some((diagnostic) => diagnostic.message.includes("missing_markdown_name")),
        false,
      );
    },
  );

  it(
    "formats actual AST blocks through the configured Ruff session without changing magic or raw source",
    { timeout: 20000 },
    async (t) => {
      if (!serverPath) return t.skip("ruff is unavailable");
      await lumine.packages.activatePackage("language-ipython");
      projectionRegistration = main.consumeIpythonSource(
        lumine.packages.getActivePackage("language-ipython").mainModule.provideIPythonSource(),
      );
      const filePath = path.join(rootPath, "format.ipy");
      formatEditor = await lumine.workspace.open(filePath);
      const source = "# %% [raw]\nraw <😀>\n# %%\n%%time -q\nvalue=1\n%pwd\n";
      formatEditor.setText(source);
      lumine.grammars.assignLanguageMode(formatEditor.getBuffer(), "source.python.ipy");
      await formatEditor.whenGrammarSettled();
      const projection = await adapter.getDocumentProjection(formatEditor);
      await client.start();
      client.open(fileUri(filePath), projection.text);
      const opened = [];
      const session = {
        rootPath,
        request: (method, params) => client.request(method, params),
        async withTemporaryDocument(item, callback) {
          opened.push(item.uri);
          await client.connection.sendNotification("textDocument/didOpen", {
            textDocument: { ...item, version: 1 },
          });
          try {
            return await callback(item.uri);
          } finally {
            await client.connection.sendNotification("textDocument/didClose", {
              textDocument: { uri: item.uri },
            });
          }
        },
      };
      const edits = await adapter.formatProjectedDocument(formatEditor, projection, {
        method: "file",
        options: { tabSize: 4, insertSpaces: true },
        session,
      });
      assert.ok(edits.length > 0);
      for (const edit of edits.sort((a, b) => b.oldRange.start.compare(a.oldRange.start)))
        formatEditor.setTextInBufferRange(edit.oldRange, edit.newText);
      assert.equal(formatEditor.getText(), source.replace("value=1", "value = 1"));
      assert.ok(opened.length > 0);
      assert.equal(
        opened.every((uri) => new URL(uri).pathname === new URL(fileUri(filePath)).pathname),
        true,
      );
      assert.equal(fs.existsSync(filePath), false);
    },
  );

  it(
    "formats a multi-cell batch with the real server and retains docstrings, imports and opaque bytes",
    { timeout: 20000 },
    async (t) => {
      if (!serverPath) return t.skip("ruff is unavailable");
      await lumine.packages.activatePackage("language-ipython");
      projectionRegistration = main.consumeIpythonSource(
        lumine.packages.getActivePackage("language-ipython").mainModule.provideIPythonSource(),
      );
      const filePath = path.join(rootPath, "batch.ipy");
      formatEditor = await lumine.workspace.open(filePath);
      const source =
        '# %% Documentation\n"""Module documentation."""\nfrom __future__ import annotations\nfirst=1\n# %% [raw]\nraw <😀>\n# %% Timed\n%%time -q\nvalue=1\n%pwd\n# %% Final\nlast=2\n';
      formatEditor.setText(source);
      lumine.grammars.assignLanguageMode(formatEditor.getBuffer(), "source.python.ipy");
      await formatEditor.whenGrammarSettled();
      const projection = await adapter.getDocumentProjection(formatEditor);
      await client.start();
      let opened = 0,
        requests = 0;
      const session = {
        rootPath,
        request(method, params) {
          requests++;
          return client.request(method, params);
        },
        async withTemporaryDocument(item, callback) {
          opened++;
          await client.connection.sendNotification("textDocument/didOpen", {
            textDocument: { ...item, version: 1 },
          });
          try {
            return await callback(item.uri);
          } finally {
            await client.connection.sendNotification("textDocument/didClose", {
              textDocument: { uri: item.uri },
            });
          }
        },
      };
      const edits = await adapter.formatProjectedDocument(formatEditor, projection, {
        method: "file",
        options: { tabSize: 4, insertSpaces: true },
        session,
      });
      assert.notEqual(edits, null);
      for (const edit of edits.sort((a, b) => b.oldRange.start.compare(a.oldRange.start)))
        formatEditor.setTextInBufferRange(edit.oldRange, edit.newText);
      const formatted = formatEditor.getText();
      assert.equal(opened, 1);
      assert.equal(requests, 1);
      assert.ok(formatted.includes('"""Module documentation."""'));
      assert.ok(formatted.includes("from __future__ import annotations"));
      assert.ok(formatted.includes("first = 1"));
      assert.ok(formatted.includes("value = 1"));
      assert.ok(formatted.includes("last = 2"));
      assert.ok(formatted.includes("# %% [raw]\nraw <😀>\n# %% Timed\n%%time -q\n"));
      assert.ok(formatted.includes("%pwd\n"));
      assert.ok(!formatted.includes("__lumine_ipy_batch_"));
      assert.equal(fs.existsSync(filePath), false);
    },
  );

  it(
    "analyzes one Python document across cells without linting Markdown fences or raw bodies",
    { timeout: 20000 },
    async (t) => {
      if (!serverPath) return t.skip("ruff is unavailable");
      await lumine.packages.activatePackage("language-ipython");
      projectionRegistration = main.consumeIpythonSource(
        lumine.packages.getActivePackage("language-ipython").mainModule.provideIPythonSource(),
      );
      lumine.config.set("ide-ruff.lint.select", ["F401", "F821"]);
      const filePath = path.join(rootPath, "shared.ipy");
      formatEditor = await lumine.workspace.open(filePath);
      formatEditor.setText(
        "# %% Setup\nimport math\nshared = 9\n# %% [markdown] Notes\n```python\nfenced_only = missing_from_markdown\n```\n# %% [raw]\nraw <bytes>\n# %% Use\nresult = math.sqrt(shared)\nundefined_real\n",
      );
      lumine.grammars.assignLanguageMode(formatEditor.getBuffer(), "source.python.ipy");
      await formatEditor.whenGrammarSettled();
      const projection = await adapter.getDocumentProjection(formatEditor);
      await client.start();
      const uri = fileUri(filePath);
      client.open(uri, projection.text);
      const report = await client.request("textDocument/diagnostic", { textDocument: { uri } });
      assert.equal(
        report.items.some((item) => item.code === "F401"),
        false,
      );
      const undefinedNames = report.items.filter((item) => item.code === "F821");
      assert.equal(undefinedNames.length, 1);
      const missing = undefinedNames[0];
      assert.ok(missing.message.includes("undefined_real"));
      assert.equal(missing.range.start.line, 11);
      assert.equal(projection.fromServerRange(new Range([11, 0], [11, 14])).start.row, 11);
      assert.ok(!projection.text.includes("missing_from_markdown"));
      assert.ok(!projection.text.includes("raw <bytes>"));
    },
  );
});
