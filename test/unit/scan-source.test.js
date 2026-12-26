const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs").promises;
const path = require("node:path");
const os = require("node:os");

describe("Ruff streaming scan sources", () => {
  let directory, source;
  beforeEach(async () => {
    source = require("../../lib/scan-source");
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "ruff-source-"));
  });
  afterEach(async () => fs.rm(directory, { recursive: true, force: true }));

  it("maps code points across every chunk boundary and physical line ending", () => {
    const text = "a😀b\r\n\r𐀀z\n\ud800x\udfff\r";
    const lines = [];
    let start = 0;
    for (const ending of text.matchAll(/\r\n|\r|\n/g)) {
      lines.push({ text: text.slice(start, ending.index), start });
      start = ending.index + ending[0].length;
    }
    lines.push({ text: text.slice(start), start });
    const points = [],
      expected = [];
    lines.forEach((line, row) => {
      const characters = Array.from(line.text);
      for (let column = 0; column <= characters.length + 1; column++) {
        points.push({ row: row + 1, column: column + 1 });
        if (column <= characters.length) {
          const absoluteOffset = line.start + characters.slice(0, column).join("").length;
          const prefix = text.slice(0, absoluteOffset);
          const physicalRow = [...prefix.matchAll(/\n/g)].length;
          const physicalColumn = absoluteOffset - prefix.lastIndexOf("\n") - 1;
          expected.push([`${row + 1}:${column + 1}`, [physicalRow, physicalColumn]]);
        }
      }
    });
    points.push({ row: -1, column: 1 }, { row: 1.5, column: 2 }, { row: 1, column: Infinity });
    for (let width = 1; width <= text.length; width++) {
      const mapper = new source.PositionMapper(points);
      for (let offset = 0; offset < text.length; offset += width)
        mapper.write(text.slice(offset, offset + width));
      mapper.write("", true);
      assert.deepEqual([...mapper.positions], expected, `chunk width ${width}`);
    }
  });

  it("defers a post-CR position until CRLF or bare-CR EOF is known", () => {
    const mapper = new source.PositionMapper([{ row: 2, column: 1 }]);
    mapper.write("a\r");
    assert.equal(mapper.positions.size, 0);
    mapper.write("");
    assert.equal(mapper.positions.size, 0);
    mapper.write("\n");
    assert.deepEqual(mapper.positions.get("2:1"), [1, 0]);
    const bare = new source.PositionMapper([{ row: 2, column: 1 }]);
    bare.write("a\r");
    bare.write("", true);
    assert.deepEqual(bare.positions.get("2:1"), [0, 2]);
  });

  it("keeps bare-CR logical rows on the same physical row across empty and surrogate chunks", () => {
    const mapper = new source.PositionMapper([
      { row: 2, column: 1 },
      { row: 2, column: 2 },
      { row: 3, column: 1 },
    ]);
    for (const chunk of ["a\r", "", "\ud83d", "\ude00", "\r", ""]) mapper.write(chunk);
    mapper.write("", true);
    assert.deepEqual(
      [...mapper.positions],
      [
        ["2:1", [0, 2]],
        ["2:2", [0, 4]],
        ["3:1", [0, 5]],
      ],
    );
  });

  it("maps a row beyond V8's string limit without retaining its contents", () => {
    const chunk = "x".repeat(65536);
    const count = Math.ceil(require("node:buffer").constants.MAX_STRING_LENGTH / chunk.length) + 1;
    const length = count * chunk.length;
    const mapper = new source.PositionMapper([
      { row: 1, column: length + 1 },
      { row: 2, column: 2 },
    ]);
    for (let index = 0; index < count; index++) mapper.write(chunk);
    mapper.write("\r\n😀", true);
    assert.deepEqual(
      [...mapper.positions],
      [
        [`1:${length + 1}`, [0, length]],
        ["2:2", [1, 2]],
      ],
    );
    assert.equal(mapper.points.length, 2);
    assert.equal(mapper.high, "");
  });

  it("streams decoded positions and fingerprints without readFile or line arrays", async (t) => {
    const file = path.join(directory, "source.py");
    const prefix = "x".repeat(65535);
    await fs.writeFile(file, prefix + "😀\r\ny\r𐀀z");
    const readFile = fs.readFile.bind(fs);
    t.mock.method(fs, "readFile", (target, ...args) => {
      if (target === file) throw new Error("whole-file read forbidden");
      return readFile(target, ...args);
    });
    const before = await source.readSource(file);
    assert.equal(before.text, undefined);
    const after = await source.readSource(file, {
      expected: before,
      points: [
        { row: 1, column: 65537 },
        { row: 3, column: 2 },
      ],
    });
    assert.deepEqual(
      [...after.positions],
      [
        ["1:65537", [0, 65537]],
        ["3:2", [1, 4]],
      ],
    );
    assert.equal(after.digest, before.digest);
  });

  it("checks exact bytes even when supplied file metadata matches a same-size edit", async () => {
    const file = path.join(directory, "changed.py");
    await fs.writeFile(file, "before");
    const before = await source.readSource(file);
    await fs.writeFile(file, "after!");
    before.stat = await fs.stat(file);
    assert.equal(await source.readSource(file, { expected: before }), null);
  });

  it("preflights oversized input and bounds decoded text independently of byte size", async (t) => {
    const file = path.join(directory, "bounded.ipynb");
    await fs.writeFile(file, "1234567890");
    const open = fs.open.bind(fs);
    let read;
    t.mock.method(fs, "open", async (...args) => {
      const handle = await open(...args);
      if (args[0] !== file) return handle;
      read = t.mock.method(handle, "read");
      return handle;
    });
    await assert.rejects(source.readSource(file, { text: true, maxUnits: 3 }), {
      message: /budget/,
    });
    assert.equal(read.mock.callCount(), 0);
    await assert.rejects(source.readSource(file, { text: true, maxUnits: 5 }), {
      message: /budget/,
    });
    assert.notEqual(read.mock.callCount(), 0);
  });

  it("rejects growth during a read and closes its file descriptor", async (t) => {
    const file = path.join(directory, "growing.py");
    await fs.writeFile(file, "before");
    const open = fs.open.bind(fs);
    let close;
    t.mock.method(fs, "open", async (...args) => {
      const handle = await open(...args);
      if (args[0] !== file) return handle;
      const read = handle.read.bind(handle);
      let grew = false;
      t.mock.method(handle, "read", async (...values) => {
        if (!grew) {
          grew = true;
          await fs.appendFile(file, "after");
        }
        return read(...values);
      });
      close = t.mock.method(handle, "close");
      return handle;
    });
    await assert.rejects(source.readSource(file), { message: /Source changed/ });
    assert.equal(close.mock.callCount(), 1);
  });

  it("honors cancellation before I/O and during cooperative in-memory mapping", async (t) => {
    const controller = new AbortController();
    controller.abort();
    t.mock.method(fs, "open", () => {
      throw new Error("cancelled operation opened a file");
    });
    await assert.rejects(source.readSource("missing", { signal: controller.signal }));
    await assert.rejects(source.mapText("x", [], controller.signal));
    assert.equal(fs.open.mock.callCount(), 0);
  });
});
