const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("hyperclick in editor windows", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("hyperclick");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("hyperclick");
    await lumine.workspace.discardEditorWindows();
  });
  it("routes modifier gestures and DOM links through the auxiliary document", async (t) => {
    const editor = await lumine.workspace.open();
    const extra = await lumine.workspace.detachItem(editor, { show: false });
    const main = lumine.packages.getActivePackage("hyperclick").mainModule;
    const control = main.editors.get(editor);
    const modifier = t.mock.method(control, "didChangeModifier", () => {});
    const nativeWindow = extra.getDocument().defaultView;
    editor.getElement().dispatchEvent(new nativeWindow.MouseEvent("mousemove", { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
    assert.equal(modifier.mock.callCount(), 0);
    nativeWindow.dispatchEvent(new nativeWindow.KeyboardEvent("keyup", { key: "Alt" }));
    assert.equal(modifier.mock.callCount(), 1);
    const link = extra.getDocument().createElement("span");
    link.className = "native-dom-link";
    extra.getElement().appendChild(link);
    const callback = t.mock.fn();
    const provider = main.consumeHyperclick({
      elementSelector: ".native-dom-link",
      getSuggestionForElement: (element) => ({ element, callback }),
    });
    await Promise.resolve();
    link.dispatchEvent(
      new nativeWindow.MouseEvent("mousedown", { bubbles: true, altKey: true, button: 0 }),
    );
    await conditionPromise(() => callback.mock.callCount() === 1);
    provider.dispose();
    link.remove();
    await lumine.workspace.attachWindow(extra);
    assert.equal(main.elementControllers.has(extra), false);
    modifier.mock.resetCalls();
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
    assert.equal(modifier.mock.callCount(), 0);
    editor.getElement().dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
    assert.equal(modifier.mock.callCount(), 1);
  });
});
