const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Hyperclick command availability", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, lease;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("hyperclick")).mainModule;
    editor = await lumine.workspace.open();
  });
  afterEach(async () => {
    lease?.dispose();
    editor.destroy();
    await lumine.packages.deactivatePackage("hyperclick");
    lease = null;
  });
  it("requires a registered provider without running a provider lookup", (t) => {
    const getSuggestionForWord = t.mock.fn();
    assert.equal(lumine.commands.canDispatch(editor.element, "hyperclick:confirm-cursor"), false);
    lease = main.consumeHyperclick({ getSuggestionForWord });
    assert.equal(lumine.commands.canDispatch(editor.element, "hyperclick:confirm-cursor"), true);
    lease.dispose();
    assert.equal(lumine.commands.canDispatch(editor.element, "hyperclick:confirm-cursor"), false);
    assert.equal(getSuggestionForWord.mock.callCount(), 0);
  });
  it("does not advertise word navigation for an editor with no controller", () => {
    lease = main.consumeHyperclick({ getSuggestionForWord() {} });
    const unobserved = lumine.workspace.buildTextEditor();
    lumine.workspace.getElement().appendChild(unobserved.element);
    assert.equal(
      lumine.commands.canDispatch(unobserved.element, "hyperclick:confirm-cursor"),
      false,
    );
    unobserved.destroy();
  });

  it("checks a saved editor element without creating a model", (t) => {
    lease = main.consumeHyperclick({ getSuggestionForWord() {} });
    const dormant = document.createElement("lumine-text-editor");
    const build = t.mock.method(lumine.workspace, "buildTextEditor");
    assert.equal(lumine.commands.canDispatch(dormant, "hyperclick:confirm-cursor"), false);
    assert.equal(build.mock.callCount(), 0);
  });
});
