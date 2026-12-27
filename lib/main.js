const { resolveServer, configurationArgs, managedServer } = require("./server");
const sourceTransform = require("./source-transform");
const path = require("path");
const { CompositeDisposable, Disposable, Point, Range, ServiceSelection } = require("lumine");
const { execFile } = require("child_process");

const isIpython = (context) => {
  const scopeName = context?.getGrammar?.()?.scopeName;
  if (scopeName) return scopeName === "source.python.ipy";
  const descriptor = context?.getRootScopeDescriptor?.();
  const scopes = Array.isArray(descriptor) ? descriptor : descriptor?.getScopesArray?.() || [];
  if (scopes.length) return scopes.includes("source.python.ipy");
  return path.extname(context?.getPath?.() || "").toLowerCase() === ".ipy";
};

const setting = (key) => lumine.config.get(`ide-ruff.${key}`);
const GRAMMAR_SCOPES = ["source.python", "source.python.ipy"];
const optionalList = (key) => {
  const value = setting(key);
  return value?.length ? value : undefined;
};

// Ruff merges the settings it receives over the `ruff.toml` / `pyproject.toml`
// it discovers, so a value that only restates a default would silently win over
// the project's own configuration. `configuration` and `lineLength` are
// therefore dropped while they are empty. Rule lists are omitted for the same
// reason, while the remaining values are server-only behavior toggles.
const ruffSettings = () => {
  const lineLength = setting("lineLength");
  return {
    configuration: setting("configuration") || undefined,
    configurationPreference: setting("configurationPreference"),
    exclude: optionalList("exclude"),
    lineLength: lineLength > 0 ? lineLength : undefined,
    fixAll: setting("fixAll"),
    organizeImports: setting("organizeImports"),
    showSyntaxErrors: setting("showSyntaxErrors"),
    logLevel: setting("logLevel"),
    logFile: setting("logFile") || undefined,
    lint: {
      // Visibility belongs to the client. Keep server reports available for
      // its cache and code actions even while the diagnostic feature is hidden.
      enable: true,
      preview: setting("lint.preview"),
      select: optionalList("lint.select"),
      extendSelect: optionalList("lint.extendSelect"),
      ignore: optionalList("lint.ignore"),
    },
    format: {
      preview: setting("format.preview"),
      backend: setting("format.backend"),
    },
    codeAction: {
      disableRuleComment: { enable: setting("codeAction.disableRuleComment") },
      fixViolation: { enable: setting("codeAction.fixViolation") },
    },
  };
};

module.exports = {
  execFile,

  activate() {
    this.scanMessages = [];
    this.scanSnapshotPublished = false;
    this.scanNotebookSnapshots = new Map();
    this.serviceConnections = new Map();
    this.treeSelection = new ServiceSelection({
      onDidChange: () => lumine.commands.invalidateAvailability(),
    });
    this.busySelection = new ServiceSelection({
      onDidChange: () => this.projectScanner?.refreshBusyMessage(),
    });
    this.disposables = new CompositeDisposable(
      this.treeSelection,
      this.busySelection,
      lumine.commands.add("lumine-workspace", {
        "ide-ruff:lint-projects": {
          description: "Run Ruff over the files in every project folder.",
          isAvailable: () => this.canScan(false),
          didDispatch: () => this.ensureProjectScanner().runScan(),
        },
        "ide-ruff:lint-selected": {
          description: "Run Ruff over the files and folders selected in the tree view.",
          isAvailable: () => this.canScan(true),
          didDispatch: () => this.ensureProjectScanner().runSelectedScan(),
        },
      }),
      lumine.project.onDidChangePaths(() => {
        this.projectScanner?.dispose();
        this.projectScanner = null;
        this.publishScanMessages([], undefined, new Map());
      }),
    );
  },

  canScan(selected = false) {
    if (!this.scanDelegate || this.projectScanner?.controller) return false;
    return selected
      ? Boolean(this.treeViewSelection?.getSelectionSnapshot?.().count)
      : lumine.project.getPaths().length > 0;
  },

  deactivate() {
    this.serviceConnections = null;
    this.projectScanner?.dispose();
    this.projectScanner = null;
    this.projectDiagnostics?.dispose();
    this.projectDiagnostics = null;
    this.disposables?.dispose();
    this.disposables = null;
    this.scanDelegate = null;
    this.busySelection = null;
    this.treeSelection = null;
    lumine.commands.invalidateAvailability();
    this.ide = null;
    this.ipythonSource = null;
    this.scanMessages = [];
    this.scanSnapshotPublished = false;
    this.scanNotebookSnapshots = new Map();
  },

  ensureProjectScanner() {
    this.projectScanner ??= new (require("./project-scanner"))(this);
    return this.projectScanner;
  },

  provideBackgroundTips() {
    return {
      packageName: "ide-ruff",
      tips: [
        "{% if keys['ide-ruff:lint-projects'] %}You can check Python files and notebooks across the project with {{ 'ide-ruff:lint-projects' | keystroke }}{% else %}You can check Python files and notebooks across the project with Ruff, including files you have not opened.{% endif %}",
      ],
    };
  },

  consumeLinterRegistry(registerIndie) {
    return this.connectService("scanDelegate", registerIndie, {
      setup: () => {
        const delegate = registerIndie({ name: "Ruff/Project", deleteOnOpen: false });
        return { value: delegate, dispose: () => delegate.dispose() };
      },
      apply: (delegate) => {
        this.refreshProjectDiagnostics();
        if (!delegate) {
          this.projectScanner?.dispose();
          this.projectScanner = null;
        }
        lumine.commands.invalidateAvailability();
      },
    });
  },

  connectService(field, service, { setup, apply } = {}) {
    const owner = this.disposables;
    const connections = this.serviceConnections;
    if (!connections || owner.disposed) return new Disposable();
    let state = connections.get(field);
    if (!state) connections.set(field, (state = { edges: [], resources: new Map() }));
    const { edges, resources } = state;
    // Keep an edge per publication. Identical IDE and linter services can
    // share one adapter or delegate until their final publication disappears.
    let resource = resources.get(service);
    if (!resource) {
      resource = { ...(setup?.() ?? { value: service }), references: 0 };
      if (this.serviceConnections !== connections || owner.disposed) {
        resource.dispose?.();
        return new Disposable();
      }
      resources.set(service, resource);
    }

    const edge = { resource };
    const previous = edges.at(-1);
    edges.push(edge);
    resource.references++;
    const refresh = (before) => {
      const current = edges.at(-1);
      if (current === before || current?.resource === before?.resource) return;
      this[field] = current?.resource.value ?? null;
      apply?.(this[field]);
    };
    const registration = new Disposable(() => {
      const before = edges.at(-1);
      edges.splice(edges.indexOf(edge), 1);
      owner.remove(registration);
      const released = --resource.references === 0;
      if (released) resources.delete(service);
      try {
        if (this.serviceConnections === connections && !owner.disposed) refresh(before);
      } finally {
        if (released) resource.dispose?.();
      }
    });
    owner.add(registration);
    try {
      refresh(previous);
    } catch (error) {
      try {
        registration.dispose();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Unable to connect Ruff service", {
          cause: cleanupError,
        });
      }
      throw error;
    }
    return registration;
  },

  captureService(field) {
    const service = this[field];
    const connections = this.serviceConnections;
    const resources = connections?.get(field)?.resources;
    const resource = resources?.get(service);
    const isLive = () =>
      this.serviceConnections === connections &&
      (resource ? resources.get(service) === resource : this[field] === service);
    return { service, isLive };
  },

  refreshProjectDiagnostics() {
    this.retainProjectDiagnostics();
    this.projectDiagnostics?.dispose();
    this.projectDiagnostics = null;
    if (this.scanDelegate)
      this.publishScanMessages(
        this.projectScanner?.messages || this.scanMessages,
        undefined,
        this.projectScanner?.notebookSnapshots || this.scanNotebookSnapshots,
      );
  },

  retainProjectDiagnostics() {
    const messages = this.projectDiagnostics?.getMessages?.();
    if (Array.isArray(messages)) {
      this.scanMessages = messages;
      if (this.projectScanner) this.projectScanner.messages = messages;
    }
  },

  publishScanMessages(messages, options, notebookSnapshots = this.scanNotebookSnapshots) {
    this.scanMessages = messages;
    this.scanNotebookSnapshots = notebookSnapshots;
    // A fresh delegate needs clearing, but has no scan to reconcile. Observe
    // server diagnostics once a real scan or notebook snapshot is published.
    if (
      this.scanSnapshotPublished ||
      !Array.isArray(messages) ||
      messages.length > 0 ||
      options !== undefined ||
      notebookSnapshots?.size > 0
    ) {
      this.scanSnapshotPublished = true;
      this.ensureProjectDiagnostics();
    }
    (this.projectDiagnostics || this.scanDelegate)?.setAllMessages(
      messages,
      options,
      notebookSnapshots,
    );
  },

  ensureProjectDiagnostics() {
    if (
      !this.projectDiagnostics &&
      this.scanSnapshotPublished &&
      this.scanDelegate &&
      this.ide?.createProjectDiagnostics
    ) {
      this.projectDiagnostics = this.ide.createProjectDiagnostics("ide-ruff", this.scanDelegate);
    }
    return this.projectDiagnostics;
  },

  get busySignal() {
    return this.busySelection?.current?.service ?? null;
  },

  consumeBusySignal(service, delivery) {
    // Ruff renews its progress handle for each new registration of the same service.
    return this.busySelection?.add({ service }, delivery) ?? new Disposable();
  },

  get treeViewSelection() {
    return this.treeSelection?.current ?? null;
  },

  consumeTreeViewSelection(service, delivery) {
    return this.treeSelection?.add(service, delivery) ?? new Disposable();
  },

  scanSettings() {
    return {
      ...ruffSettings(),
      useNoqa: setting("useNoqa"),
      fixable: setting("lint.fixable"),
      unfixable: setting("lint.unfixable"),
    };
  },

  async resolveScanServer({ signal } = {}) {
    const { service, isLive } = this.captureService("ide");
    const current = () => isLive() && !signal?.aborted;
    if (!service) {
      lumine.notifications.addWarning("Ruff requires ide", {
        detail: "Enable ide to resolve Ruff and run project scans.",
        dismissable: true,
      });
      return null;
    }
    let launch;
    try {
      launch = await resolveServer(
        {
          resolver: service.getServerResolver(),
          getManagedServer: () => (current() ? service.managedServer("ide-ruff") : null),
          signal,
        },
        setting("serverPath"),
      );
    } catch (error) {
      if (current()) throw error;
      return null;
    }
    if (!current()) return null;
    if (!launch) {
      lumine.notifications.addWarning("Ruff was not found", {
        detail: "Install Ruff from Manage Servers or set Server Path in the ide-ruff settings.",
        dismissable: true,
      });
    }
    return launch;
  },

  consumeIpythonSource(service) {
    return this.connectService("ipythonSource", service, {
      apply: () => {
        this.projectionMissingNotified = false;
      },
    });
  },

  consumeIde(service) {
    return this.connectService("ide", service, {
      setup: () => {
        const registration = this.registerIdeAdapter(service);
        return { value: service, dispose: () => registration.dispose() };
      },
      apply: () => this.refreshProjectDiagnostics(),
    });
  },

  registerIdeAdapter(service) {
    const owner = this;
    const adapter = {
      id: "ide-ruff",
      displayName: "Ruff Language Server",
      // The IPython dialect is not in the client's scope table and its grammar
      // name would resolve to an identifier no server knows, so the whole
      // adapter declares the Python language identifier.
      languageId: "python",
      grammarScopes: GRAMMAR_SCOPES,
      sessionScope: "project-root",
      // Kept although Ruff currently discards the push it triggers. If its
      // handler is implemented upstream, the restart list below can be narrowed
      // without adding a new configuration observer.
      settingsKeyPaths: ["ide-ruff"],
      // Ruff reads these while resolving the launch or initializing. Its
      // didChangeConfiguration handler is currently an empty stub upstream.
      // useNoqa also restarts: it changes the text synchronized to the server,
      // and a settings push alone cannot replace already-open documents.
      restartKeyPaths: [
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
      ],
      managedServer,
      async resolveServer(context) {
        const launch = await resolveServer(context, setting("serverPath"));
        if (!launch) {
          // The hub owns the wording, the once-per-window dedupe, the Install
          // button and the opt-out, so every adapter says this the same way.
          service.reportMissingServer("ide-ruff", {
            description:
              "Install [Ruff](https://docs.astral.sh/ruff/installation/) and make sure it is on your PATH, or set its location in the ide-ruff settings. The editor can also fetch it for you.",
          });
          return null;
        }
        return {
          ...launch,
          args: [
            ...(launch.args || []),
            ...configurationArgs({
              fixable: setting("lint.fixable"),
              unfixable: setting("lint.unfixable"),
            }),
          ],
          cwd: context.rootPath,
          transport: "stdio",
        };
      },
      // Ruff reads its startup settings from the initialization options and
      // later updates from the `ruff` configuration section.
      getInitializationOptions() {
        return { settings: ruffSettings() };
      },
      getSettings() {
        return { ruff: ruffSettings() };
      },
      needsDocumentTransform(editor) {
        return isIpython(editor) || !setting("useNoqa");
      },
      async getDocumentProjection(editor, { signal } = {}) {
        const buffer = editor.getBuffer?.();
        const mode = buffer?.getLanguageMode();
        const pathRevision = buffer?.getPathRevision?.();
        const revision = buffer?.getTextRevision?.();
        const available = () =>
          !signal?.aborted &&
          !editor.isDestroyed?.() &&
          editor.getBuffer?.() === buffer &&
          buffer?.getPathRevision?.() === pathRevision &&
          buffer?.getTextRevision?.() === revision &&
          editor.getGrammar?.() !== lumine.grammars.nullGrammar &&
          editor.getSyntaxAvailability?.()?.available !== false &&
          (!buffer || buffer.getLanguageMode() === mode);
        if (!available()) return null;
        if (!isIpython(editor)) {
          if (setting("useNoqa")) return null;
          await editor.whenGrammarSettled();
          signal?.throwIfAborted();
          if (!available()) return null;
          const source = editor.getText();
          const token = buffer.getSyntaxSnapshotToken();
          const sourceRange = buffer.getRange();
          const isCurrent = () =>
            available() &&
            !setting("useNoqa") &&
            token !== null &&
            buffer.getSyntaxSnapshotToken() === token;
          const text = await sourceTransform.transformScoped(source, editor, { signal });
          if (!isCurrent())
            throw Object.assign(new Error("Source changed while preparing Ruff projection"), {
              name: "AbortError",
            });
          return Object.freeze({
            source,
            text,
            isCurrent,
            ownsPosition: () => isCurrent(),
            ownsRange: () => isCurrent(),
            toServerPosition: (position) => new Point(position.row, position.column),
            fromServerPosition: (position) => new Point(position.row, position.column),
            toServerRange: (range) => Range.fromObject(range).copy(),
            fromServerRange: (range) => Range.fromObject(range).copy(),
            mapEdits: (edits) => {
              if (!isCurrent() || !Array.isArray(edits)) return null;
              const output = [];
              for (const edit of edits) {
                if (typeof edit?.newText !== "string") return null;
                const oldRange = Range.fromObject(edit.oldRange).copy();
                if (!sourceRange.containsRange(oldRange)) return null;
                output.push({ oldRange, newText: sourceTransform.restoreNoqa(edit.newText) });
              }
              return isCurrent() ? output : null;
            },
          });
        }
        const { service: source, isLive } = owner.captureService("ipythonSource");
        if (!source?.isApplicable(editor)) {
          if (!owner.projectionMissingNotified) {
            owner.projectionMissingNotified = true;
            lumine.notifications.addWarning(
              "Enable language-ipython and its grammar to analyze this IPython document.",
            );
          }
          return null;
        }
        if (!isLive()) return null;
        let projection;
        try {
          projection = await source.project(editor, { signal });
        } catch (error) {
          if (isLive()) throw error;
          return null;
        }
        if (!available() || !isLive()) return null;
        if (!projection || setting("useNoqa")) return projection;
        const text = await sourceTransform.transformScoped(projection.text, editor, {
          signal,
          mapPosition: ([row, column]) => {
            const original = projection.fromServerPosition(new Point(row, column));
            return original && projection.isPythonPosition(original) ? original : null;
          },
        });
        const isCurrent = () =>
          available() && isLive() && projection.isCurrent() && !setting("useNoqa");
        if (!isCurrent())
          throw Object.assign(new Error("Ruff projection was invalidated"), { name: "AbortError" });
        return Object.freeze(
          Object.defineProperties(Object.create(projection), {
            text: { value: text, enumerable: true },
            isCurrent: {
              value: isCurrent,
              enumerable: true,
            },
            mapEdits: {
              value: (edits) =>
                isCurrent() &&
                Array.isArray(edits) &&
                edits.every((edit) => typeof edit?.newText === "string")
                  ? projection.mapEdits(
                      edits.map((edit) => ({
                        ...edit,
                        newText: sourceTransform.restoreNoqa(edit.newText),
                      })),
                    )
                  : null,
              enumerable: true,
            },
          }),
        );
      },
      formatProjectedDocument(editor, projection, context) {
        if (!isIpython(editor)) {
          const method =
            context.method === "range" ? "textDocument/rangeFormatting" : "textDocument/formatting";
          return context.session
            .request(
              method,
              {
                textDocument: { uri: context.uri },
                options: context.options,
                ...(context.range
                  ? {
                      range: {
                        start: {
                          line: context.range.start.row,
                          character: context.range.start.column,
                        },
                        end: { line: context.range.end.row, character: context.range.end.column },
                      },
                    }
                  : {}),
              },
              { signal: context.signal },
            )
            .then((edits) =>
              projection.mapEdits(
                (edits || []).map((edit) => ({
                  oldRange: new Range(
                    [edit.range.start.line, edit.range.start.character],
                    [edit.range.end.line, edit.range.end.character],
                  ),
                  newText: edit.newText,
                })),
              ),
            );
        }
        return require("./projected-format")(editor, projection, context);
      },
      isFeatureAvailable(feature, editor) {
        if (!editor || !isIpython(editor)) return true;
        return feature !== "format" || Boolean(owner.ipythonSource);
      },
      transformDocumentText(text, { editor }) {
        if (isIpython(editor))
          throw new Error("IPython documents require the shared source projection");
        return sourceTransform.transform(text, {
          maskMagic: false,
          useNoqa: setting("useNoqa"),
          isComment: (position) =>
            editor
              .scopeDescriptorForBufferPosition(position)
              .getScopesArray()
              .some((scope) => scope.includes("comment")),
        });
      },
      restoreDocumentText(text) {
        return sourceTransform.restoreNoqa(text);
      },
    };

    return service.registerAdapter(adapter);
  },
};
