const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");
const { TextBuffer } = require("lumine");

describe("Ruff server edits", () => {
  let apply;
  beforeEach(async () => {
    await lumine.packages.activatePackage(path.resolve(specDirectory, ".."));
    apply = require("../../lib/server-edits");
  });
  const edit = (first, last, newText) => ({
    range: {
      start: { line: first[0], character: first[1] },
      end: { line: last[0], character: last[1] },
    },
    newText,
  });

  it("applies arbitrary single edits with scalar geometry and no native buffer", (t) => {
    const source = "#%% Header\r\nvalue='😀'\r\nnext=1\rlast=2\n";
    const constructed = t.mock.method(TextBuffer.prototype, "setHistoryProvider");
    const changes = [
      edit([1, 7], [1, 9], "😁"),
      edit([2, 4], [2, 11], " = 3\rlast"),
      edit([0, 0], [0, 0], "prefix\n"),
      edit([3, 0], [3, 0], "tail"),
    ];
    for (const change of changes) {
      const reference = new TextBuffer({ text: source });
      try {
        reference.setTextInRange(
          [
            [change.range.start.line, change.range.start.character],
            [change.range.end.line, change.range.end.character],
          ],
          change.newText,
          { normalizeLineEndings: false },
        );
        const before = constructed.mock.callCount();
        assert.equal(apply(source, [change]), reference.getText());
        assert.equal(constructed.mock.callCount(), before);
      } finally {
        reference.destroy();
      }
    }
  });

  it("rejects malformed, reversed, out-of-bounds and CRLF columns", () => {
    const source = "a😀\r\nb\n";
    for (const change of [
      edit([-1, 0], [0, 0], "x"),
      edit([0, 0.5], [0, 1], "x"),
      edit([1, 0], [0, 1], "x"),
      edit([0, 3], [0, 2], "x"),
      edit([0, 4], [1, 0], "x"),
      edit([3, 0], [3, 0], "x"),
      edit([1, 2], [1, 2], "x"),
      edit([0, 0], [0, 1], null),
      { newText: "x" },
    ])
      assert.equal(apply(source, [change]), null);
    assert.equal(apply(source, [edit([0, 1], [0, 3], "😁")]), "a😁\r\nb\n");
  });

  it("rejects an invalid multi-edit list as a whole", () => {
    const source = "first=1\nlast=2\n";
    assert.equal(
      apply(source, [edit([0, 5], [0, 5], " "), edit([1, 4], [1, 4], " ")]),
      "first =1\nlast =2\n",
    );
    assert.equal(apply(source, [edit([0, 0], [0, 4], "x"), edit([0, 2], [0, 5], "y")]), null);
    assert.equal(apply(source, [edit([0, 0], [0, 1], "x"), edit([99, 0], [99, 0], "y")]), null);
    assert.equal(apply(source, null), source);
    assert.equal(apply(source, []), source);
    assert.equal(apply(source, {}), null);
  });

  it("preserves insert order, adjacent replacements and exact mixed line endings", () => {
    const edits = [
      edit([2, 0], [2, 1], "C"),
      edit([0, 1], [0, 1], "1"),
      edit([0, 1], [0, 1], "2"),
      edit([0, 1], [0, 3], "😀"),
      edit([0, 3], [0, 4], "!"),
      edit([1, 0], [1, 1], "B\n"),
    ];
    assert.equal(apply("a😁.\r\nb\nc", Object.freeze(edits)), "a12😀!\r\nB\n\nC");
    assert.equal(apply("a\nb\nc", [edit([0, 0], [2, 1], "x"), edit([1, 0], [1, 0], "y")]), null);
  });

  it("applies thousands of edits without constructing a text buffer", (t) => {
    const rows = 4096;
    const edits = Array.from({ length: rows }, (_, i) => edit([i, 1], [i, 2], " = ")).reverse();
    const constructed = t.mock.method(TextBuffer.prototype, "setHistoryProvider");
    assert.equal(apply("v=1\r\n".repeat(rows), edits), "v = 1\r\n".repeat(rows));
    assert.equal(constructed.mock.callCount(), 0);
  });
});
