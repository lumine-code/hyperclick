const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

describe("hyperclick package assets", () => {
  it("is named `hyperclick` and points its metadata at its repository", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "hyperclick");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/hyperclick");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/hyperclick/issues");
    assert.equal(pkg.main, "./lib/main");
  });

  it("consumes hyperclick.provider and provides background tips", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(
      pkg.consumedServices["hyperclick.provider"].versions["^1.0.0"],
      "consumeHyperclick",
    );
    assert.equal(
      pkg.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
  });

  it("owns the contract document for the service it consumes", () => {
    assert.equal(exists("docs/hyperclick.provider.md"), true);
    const doc = read("docs/hyperclick.provider.md");
    assert.ok(doc.includes("consumeHyperclick"));
    assert.equal(doc.split(/\r?\n/)[0], "# hyperclick.provider");
  });

  it("defines the config schema under the hyperclick namespace without order keys", () => {
    const pkg = JSON.parse(read("package.json"));
    const schema = pkg.configSchema;
    assert.deepEqual(Object.keys(schema), ["hoverDelay"]);
    for (const entry of Object.values(schema)) {
      assert.equal(entry.order, undefined);
      assert.notEqual(entry.title, undefined);
      assert.notEqual(entry.description, undefined);
      assert.notEqual(entry.type, undefined);
      const keys = Object.keys(entry);
      assert.equal(keys[keys.length - 1], "default");
    }
  });

  it("provides one to three background tips", () => {
    const contribution = require("../../lib/main").provideBackgroundTips();
    assert.equal(contribution.packageName, "hyperclick");
    assert.ok(contribution.tips.length > 0);
    assert.ok(contribution.tips.length < 4);
  });

  it("scopes its stylesheet to a highlight decoration, not a text decoration", () => {
    const css = read("styles/main.css");
    assert.ok(css.includes(".highlights .hyperclick .region"));
    assert.ok(css.includes("var(--"));
  });

  it("keeps the README description in sync with package.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# hyperclick");
    const sentence = lines.find((line, index) => index > 0 && line.trim().length > 0);
    assert.equal(sentence, pkg.description);
  });

  it("declares no runtime dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.dependencies, undefined);
  });
});
