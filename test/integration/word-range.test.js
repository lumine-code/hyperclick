const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point } = require("lumine");

const { wordRangeAt } = require("../../lib/word-range");

describe("wordRangeAt", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor;

  beforeEach(async () => {
    editor = await lumine.workspace.open();
  });

  function textAt(row, column) {
    const range = wordRangeAt(editor, new Point(row, column));
    return range ? editor.getTextInBufferRange(range) : null;
  }

  it("finds the word around a position", () => {
    editor.setText("alpha beta gamma\n");
    assert.equal(textAt(0, 0), "alpha");
    assert.equal(textAt(0, 3), "alpha");
    assert.equal(textAt(0, 6), "beta");
    assert.equal(textAt(0, 13), "gamma");
  });

  it("resolves a complete word far into a long row without reading the whole row", (t) => {
    editor.setText("x".repeat(100000) + " target tail");
    t.mock.method(editor, "lineTextForBufferRow", () => {
      throw new Error("whole line read");
    });
    const read = t.mock.method(editor, "getTextInBufferRange");
    const range = wordRangeAt(editor, new Point(0, 100003));
    assert.equal(range.start.column, 100001);
    assert.equal(range.end.column, 100007);
    assert.equal(read.mock.callCount(), 1);
    assert.ok(read.mock.calls[0].result.length <= 128);
  });

  it("expands past either edge of the first window without clipping the word", () => {
    for (const size of [64, 65, 4096, 4097]) {
      const identifier = "a".repeat(size);
      editor.setText(".".repeat(80) + identifier + ".".repeat(80));
      for (const column of [80, 80 + size - 1]) {
        assert.equal(textAt(0, column), size > 4096 ? null : identifier);
      }
    }
  });

  it("declines oversized words instead of supplying a truncated target", () => {
    editor.setText("a".repeat(4097));
    assert.equal(wordRangeAt(editor, new Point(0, 2000)), null);
    editor.setText("a".repeat(4096));
    assert.equal(wordRangeAt(editor, new Point(0, 2000)).end.column, 4096);
  });

  it("guards direct provider lookups before reading a large selected range", async (t) => {
    const { TextBuffer } = require("lumine");
    let source = TextBuffer.createTextSnapshot("a".repeat(8192));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    editor.setText(source);
    const read = t.mock.method(editor, "getTextInBufferRange", () => {
      throw new Error("Oversized source read");
    });
    const resolve = t.mock.fn();
    const context = {
      editor,
      registry: { getSuggestion: resolve },
      cancelPending: t.mock.fn(),
    };
    assert.equal(
      await require("../../lib/hyperclick-editor").prototype.lookup.call(
        context,
        editor.getBuffer().getRange(),
      ),
      null,
    );
    assert.equal(read.mock.callCount(), 0);
    assert.equal(resolve.mock.callCount(), 0);
    assert.ok(context.cancelPending.mock.callCount() > 0);
  });

  it("returns null on whitespace", () => {
    editor.setText("alpha beta\n");
    assert.equal(textAt(0, 5), null);
  });

  it("returns null past the end of a line", () => {
    // The editor clamps a mouse position into the text area, so the empty
    // space right of a short line reports its last column. Answering there
    // would underline the final word of every line the pointer crossed.
    editor.setText("alpha\n");
    assert.equal(textAt(0, 5), null);
    assert.equal(textAt(0, 40), null);
  });

  it("returns null on an empty line", () => {
    editor.setText("\nalpha\n");
    assert.equal(textAt(0, 0), null);
  });

  it("splits on the editor's non-word characters", () => {
    editor.setText("foo.bar(baz)\n");
    assert.equal(textAt(0, 1), "foo");
    assert.equal(textAt(0, 5), "bar");
    assert.equal(textAt(0, 9), "baz");
    // The punctuation itself is not a target.
    assert.equal(textAt(0, 3), null);
    assert.equal(textAt(0, 7), null);
  });

  it("honors a nonWordCharacters override", () => {
    // `-` is a word boundary by default, so a hyphenated identifier is two
    // words until the setting says otherwise.
    editor.setText("foo-bar\n");
    assert.equal(textAt(0, 1), "foo");
    assert.equal(textAt(0, 5), "bar");

    // Per-grammar word boundaries live under `language.*`, not `editor.*`.
    lumine.config.set("editor.nonWordCharacters", "()[]{}");
    assert.equal(textAt(0, 1), "foo-bar");
    assert.equal(textAt(0, 5), "foo-bar");
  });

  it("returns null for a row that does not exist", () => {
    editor.setText("alpha\n");
    assert.equal(wordRangeAt(editor, new Point(9, 0)), null);
  });
});
