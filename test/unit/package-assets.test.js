const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const path = require("path");

const root = path.join(specDirectory, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const pkg = JSON.parse(read("package.json"));
const readme = read("README.md");

// Guards for the workspace-wide package conventions: one canonical description
// sentence shared by the manifest and the README, no legacy editor branding,
// keyword hygiene, and the language-server service contract this adapter is
// built on.
describe("ide-ruff package assets", () => {
  it("carries the same description in the manifest and the README", () => {
    const lines = readme.split(/\r?\n/);
    assert.equal(lines[0], `# ${pkg.name}`);
    assert.equal(lines[1], "");
    assert.equal(lines[2], pkg.description);
    assert.equal(pkg.description.endsWith("."), true);
    assert.ok(pkg.description.length < 80);
  });

  it("is published under lumine-code", () => {
    assert.equal(pkg.name, "ide-ruff");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/ide-ruff");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/ide-ruff/issues");
    assert.equal(pkg.license, "MIT");
    assert.ok(read("LICENSE").includes("Copyright (c) 2026 lumine-code"));
  });

  it("has no legacy editor branding", () => {
    const sources = [readme, read("package.json"), read("lib/main.js"), read("lib/server.js")];
    for (const source of sources) assert.doesNotMatch(source, /\b(Atom|Pulsar|atom-ide)\b/);
  });

  it("keeps the README free of badges and keybindings", () => {
    assert.doesNotMatch(readme, /shields\.io|badge\.svg/);
    assert.doesNotMatch(readme, /keymap|keybinding|keystroke/i);
  });

  it("uses existing screenshots beneath Features", () => {
    const images = [...readme.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)];
    assert.ok(images.length > 0);
    for (const image of images) {
      assert.ok(image.index > readme.indexOf("## Features"));
      assert.ok(image.index < readme.indexOf("## Installation"));
      assert.equal(fs.existsSync(path.join(root, image[1])), true);
    }
  });

  it("keeps keyword hygiene", () => {
    assert.ok(pkg.keywords.length > 2);
    assert.ok(pkg.keywords.length < 9);
    for (const keyword of pkg.keywords) {
      assert.equal(keyword, keyword.toLowerCase());
      assert.doesNotMatch(keyword, /\s/);
      // A keyword contained in the package name is a wasted slot: the Install
      // tab already scores the name match higher.
      assert.equal(pkg.name.includes(keyword), false);
    }
  });

  it("consumes the language-server service and ships no runtime dependencies", () => {
    assert.equal(pkg.consumedServices["ide"].versions["^1.0.0"], "consumeIde");
    assert.equal(pkg.providedServices["linter.provider"], undefined);
    assert.equal(
      pkg.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
    assert.equal(pkg.dependencies, undefined);
    assert.ok(readme.includes("- `ide`: consumed to"));
  });

  it("declares every setting the adapter reads, with no `order` keys", () => {
    const lookup = (keyPath) =>
      keyPath
        .split(".")
        .reduce(
          (schema, key) => (schema === pkg.configSchema ? schema : schema?.properties)?.[key],
          pkg.configSchema,
        );
    const used = [...read("lib/main.js").matchAll(/setting\("([A-Za-z.]+)"\)/g)].map((m) => m[1]);
    assert.ok(used.length > 0);
    for (const keyPath of new Set(used))
      assert.equal(`${keyPath}: ${!!lookup(keyPath)}`, `${keyPath}: true`);

    const check = (entry, keyPath) => {
      assert.equal(`${keyPath}: ${entry.order}`, `${keyPath}: undefined`);
      assert.equal(typeof entry.description, "string");
      // `title`, `description`, `type`, then the rest. A leaf ends with its
      // `default`; a group has none and ends with the settings it holds.
      const keys = Object.keys(entry);
      assert.equal(`${keyPath}: ${keys.slice(0, 3)}`, `${keyPath}: title,description,type`);
      const last = entry.type === "object" ? "properties" : "default";
      assert.equal(`${keyPath}: ${keys[keys.length - 1]}`, `${keyPath}: ${last}`);
      if (entry.type === "object")
        for (const [key, nested] of Object.entries(entry.properties))
          check(nested, `${keyPath}.${key}`);
    };
    for (const [key, entry] of Object.entries(pkg.configSchema)) check(entry, key);
  });
});
