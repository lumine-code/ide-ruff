function validPosition(point) {
  return (
    Number.isSafeInteger(point?.line) &&
    point.line >= 0 &&
    Number.isSafeInteger(point.character) &&
    point.character >= 0
  );
}

function compare(a, b) {
  return a.line - b.line || a.character - b.character;
}

// All LSP ranges address the original text. Visit endpoints in source order
// so validation and assembly share one scan, even for thousands of edits.
function applyServerEdits(text, edits) {
  if (edits == null) return text;
  if (!Array.isArray(edits)) return null;
  if (!edits.length) return text;
  for (const edit of edits) {
    const { start, end } = edit?.range || {};
    if (
      typeof edit?.newText !== "string" ||
      !validPosition(start) ||
      !validPosition(end) ||
      compare(start, end) > 0
    )
      return null;
  }

  // Stable sorting preserves the wire order of inserts at the same offset.
  const ordered =
    edits.length === 1 ? edits : edits.toSorted((a, b) => compare(a.range.start, b.range.start));
  const endings = /\r?\n/g;
  let next = endings.exec(text),
    row = 0,
    lineStart = 0;
  const offset = (point) => {
    while (row < point.line) {
      if (!next) return -1;
      row++;
      lineStart = endings.lastIndex;
      next = endings.exec(text);
    }
    const index = lineStart + point.character;
    return index <= (next?.index ?? text.length) ? index : -1;
  };

  let cursor = 0;
  const pieces = [];
  for (const { range, newText } of ordered) {
    // A previous replacement may have advanced the scanner past this row.
    if (range.start.line < row) return null;
    const start = offset(range.start);
    if (start < cursor) return null;
    const end = offset(range.end);
    if (end < start) return null;
    if (ordered.length === 1) return text.slice(0, start) + newText + text.slice(end);
    pieces.push(text.slice(cursor, start), newText);
    cursor = end;
  }
  pieces.push(text.slice(cursor));
  return pieces.join("");
}

module.exports = applyServerEdits;
