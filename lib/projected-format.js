const path = require("path");
const { pathToFileURL } = require("url");
const { Range } = require("lumine");
const applyServerEdits = require("./server-edits");

const queues = new WeakMap();
let nextDocument = 0;

async function formatBlocks(editor, projection, context, input) {
  const { session, signal, options } = context;
  const { selections, originalPath, requested, buffer, revision, pathRevision } = input;
  const current = () =>
    !signal?.aborted &&
    !editor.isDestroyed() &&
    editor.getBuffer() === buffer &&
    buffer.getPathRevision() === pathRevision &&
    buffer.getTextRevision() === revision &&
    editor.getPath() === originalPath &&
    (context.isInvocationCurrent?.() ?? true) &&
    projection.isCurrent() &&
    editor.hasSelectedBufferRanges(selections);
  if (!session?.request || !current()) return null;
  const batch = await projection.getFormattingBatch(requested);
  if (!current()) return null;
  if (!batch) return [];
  const wholeDocument = context.method === "file" || context.method === "save";
  let formatted;
  if (
    !requested &&
    wholeDocument &&
    context.uri &&
    projection.isIdentity &&
    projection.text === projection.source &&
    batch.text === projection.text
  ) {
    const returned = await session.request(
      "textDocument/formatting",
      { textDocument: { uri: context.uri }, options },
      { signal },
    );
    if (!current()) return null;
    formatted = applyServerEdits(batch.text, returned);
  } else {
    if (!session.withTemporaryDocument) return null;
    const filePath = originalPath || path.join(session.rootPath, `untitled-${editor.id}.ipy`);
    // A query gives the wire document its own identity while retaining the
    // real pathname used by Ruff's per-file configuration. Live server specs
    // verify that the real host document remains independent.
    const uri = pathToFileURL(filePath);
    uri.searchParams.set("lumine-ruff-format", String(++nextDocument));
    formatted = await session.withTemporaryDocument(
      { uri: uri.href, languageId: "python", text: batch.text },
      async (temporaryUri) => {
        if (!current()) return null;
        const returned = await session.request(
          "textDocument/formatting",
          { textDocument: { uri: temporaryUri }, options },
          { signal },
        );
        return current() ? applyServerEdits(batch.text, returned) : null;
      },
      { signal },
    );
  }
  if (!current() || formatted === null) return null;
  const plan = await batch.getEditPlan(
    formatted,
    selections.flatMap((selection) => [selection.start, selection.end]),
  );
  if (!plan || !current()) return null;
  if (plan.replaceWholeDocument && wholeDocument)
    return { text: plan.text, edits: plan.edits, isCurrent: current };
  return plan.edits;
}

module.exports = async function formatProjectedDocument(editor, projection, context) {
  const { session, range, signal } = context;
  if (!session || signal?.aborted || editor.isDestroyed()) return null;
  // Capture the selection before waiting for this session's previous job.
  // The projection needs the same endpoints to refine its final edit plan.
  const buffer = editor.getBuffer();
  const input = {
    buffer,
    revision: buffer.getTextRevision(),
    pathRevision: buffer.getPathRevision(),
    selections: editor.getSelectedBufferRanges(),
    originalPath: editor.getPath(),
    requested: range ? Range.fromObject(range).copy() : null,
  };
  const previous = queues.get(session) || Promise.resolve();
  const pending = previous
    .catch(() => {})
    .then(() => formatBlocks(editor, projection, context, input));
  queues.set(session, pending);
  try {
    return await pending;
  } finally {
    if (queues.get(session) === pending) queues.delete(session);
  }
};
