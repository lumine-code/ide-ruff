const { serverContext } = require("./server-resolver");
const path = require("path");
const { pathToFileURL } = require("url");

const { LspTestClient } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "spec", "helpers", "live-lsp-client"),
);

class LiveLspClient extends LspTestClient {
  constructor(adapter, rootPath) {
    super(adapter, rootPath, { shutdownTimeout: 2000 });
    this.registrations = [];
  }

  configurationContext() {
    return super.configurationContext(serverContext().resolver);
  }

  async start() {
    const launch = await this.adapter.resolveServer(serverContext({ rootPath: this.rootPath }));
    this.connect(launch);

    this.connection.onRequest("client/registerCapability", ({ registrations = [] }) => {
      this.registrations.push(...registrations);
      return null;
    });
    this.connection.onRequest("client/unregisterCapability", () => null);
    this.connection.onRequest("workspace/diagnostic/refresh", () => null);
    this.connection.onRequest("workspace/workspaceFolders", () => this.workspaceFolders);
    this.connection.listen();

    const rootUri = pathToFileURL(this.rootPath).href;
    this.workspaceFolders = [{ uri: rootUri, name: path.basename(this.rootPath) }];
    const result = await this.request("initialize", {
      processId: process.pid,
      clientInfo: { name: "Lumine adapter integration specs", version: "1.0.0" },
      rootUri,
      workspaceFolders: this.workspaceFolders,
      capabilities: {
        notebookDocument: { synchronization: { dynamicRegistration: false } },
        workspace: {
          configuration: true,
          workspaceFolders: true,
          diagnostics: { refreshSupport: true },
        },
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: true },
          diagnostic: { dynamicRegistration: false, relatedDocumentSupport: true },
          hover: { dynamicRegistration: true, contentFormat: ["markdown", "plaintext"] },
          formatting: { dynamicRegistration: true },
          rangeFormatting: { dynamicRegistration: true },
          codeAction: {
            dynamicRegistration: true,
            dataSupport: true,
            resolveSupport: { properties: ["edit", "command"] },
          },
        },
        general: { positionEncodings: ["utf-16"] },
      },
      initializationOptions: this.adapter.getInitializationOptions?.({
        ...serverContext({ rootPath: this.rootPath }),
        rootUri,
      }),
    });
    this.connection.sendNotification("initialized", {});
    this.connection.sendNotification("workspace/didChangeConfiguration", {
      settings: (await this.adapter.getSettings?.(this.configurationContext())) ?? {},
    });
    return result;
  }

  registrationFor(method, timeout = 10000) {
    return globalThis.conditionPromise(
      () => this.registrations.find((item) => item.method === method),
      () => "Ruff registration of " + method + "; stderr: " + this.stderr,
      timeout,
      25,
    );
  }

  open(uri, text) {
    this.connection.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId: "python", version: 1, text },
    });
  }
}

exports.LiveLspClient = LiveLspClient;
exports.fileUri = (filePath) => pathToFileURL(filePath).href;
