const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

async function flush() {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("hyperclick rendered DOM locations", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main;
  let root;
  let surface;
  let link;
  let child;
  let follow;
  let lookup;
  let registration;
  let previousDelay;
  let editor;

  beforeEach(async (t) => {
    previousDelay = lumine.config.get("hyperclick.hoverDelay");
    lumine.config.set("hyperclick.hoverDelay", 0);
    const pack = await lumine.packages.activatePackage("hyperclick");
    main = pack.mainModule;
    root = lumine.views.getView(lumine.workspace);
    if (!root.isConnected) globalThis.attachToDOM(root);
    surface = document.createElement("div");
    surface.setAttribute("data-hyperclick-boundary", "");
    surface.className = "dom-contract-surface";
    link = document.createElement("span");
    link.className = "dom-contract-link";
    link.setAttribute("data-hyperclick-revision", "0");
    link.setAttribute("role", "link");
    link.tabIndex = 0;
    child = document.createElement("span");
    child.textContent = "File example.py, line 4";
    link.appendChild(child);
    surface.appendChild(link);
    root.appendChild(surface);
    follow = t.mock.fn();
    lookup = t.mock.fn((element) => {
      const revision = element.getAttribute("data-hyperclick-revision");
      return {
        element,
        callback: follow,
        isCurrent: () => element.getAttribute("data-hyperclick-revision") === revision,
      };
    });
    registration = main.consumeHyperclick({
      providerName: "dom-contract",
      elementSelector: ".dom-contract-link",
      getSuggestionForElement: lookup,
    });
    await flush();
  });

  afterEach(async () => {
    registration?.dispose();
    await lumine.packages.deactivatePackage("hyperclick");
    surface.remove();
    editor?.destroy();
    editor = null;
    if (previousDelay === undefined) lumine.config.unset("hyperclick.hoverDelay");
    else lumine.config.set("hyperclick.hoverDelay", previousDelay);
  });

  function mouse(type, options = {}, target = child) {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 25,
      clientY: 30,
      ...options,
    });
    target.dispatchEvent(event);
    return event;
  }
  function key(type, options, target = window) {
    const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...options });
    target.dispatchEvent(event);
    return event;
  }
  async function hover() {
    mouse("mousemove", { altKey: true });
    await flush();
  }

  it("publishes one workspace DOM controller and accepts an element-only provider", () => {
    assert.equal(main.elementController.element, root);
    assert.equal(main.elementController.registry, main.registry);
    assert.equal(main.registry.elementTarget(child), link);
  });

  it("does no lookup, decoration or navigation for plain hover and plain click", async () => {
    mouse("mousemove");
    const down = mouse("mousedown");
    const click = mouse("click");
    await flush();
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(follow.mock.callCount(), 0);
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
    assert.equal(down.defaultPrevented, false);
    assert.equal(click.defaultPrevented, false);
  });

  it("observes only an active target and its path to the workspace", async (t) => {
    const mutations = t.mock.method(main.elementController, "didMutate");
    const other = document.createElement("div");
    surface.append(other);
    child.textContent = "Idle link";
    await flush();
    assert.equal(mutations.mock.callCount(), 0);
    await hover();
    mutations.mock.resetCalls();
    other.textContent = "Unrelated output";
    other.dispatchEvent(new Event("scroll"));
    await flush();
    assert.equal(mutations.mock.callCount(), 0);
    assert.ok(link.classList.contains("hyperclick-dom-link"));
    surface.remove();
    root.append(surface);
    await flush();
    assert.ok(!link.classList.contains("hyperclick-dom-link"));
    mutations.mock.resetCalls();
    child.textContent = "Idle again";
    await flush();
    assert.equal(mutations.mock.callCount(), 0);
  });

  it("keeps the link box stable and reuses a current suggestion on click", async () => {
    link.style.display = "inline-block";
    const before = link.getBoundingClientRect();
    assert.ok(before.height > 0);
    await hover();
    assert.ok(link.classList.contains("hyperclick-dom-link"));
    assert.equal(link.getBoundingClientRect().height, before.height);
    mouse("mousedown", { altKey: true });
    await flush();
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(follow.mock.callCount(), 1);
  });

  it("rechecks a reused target even before the mutation callback runs", async (t) => {
    await hover();
    const next = t.mock.fn();
    lookup.mock.mockImplementation(() => ({ element: link, callback: next }));
    child.firstChild.data = "New destination";
    mouse("mousedown", { altKey: true });
    await flush();
    assert.equal(follow.mock.callCount(), 0);
    assert.equal(next.mock.callCount(), 1);
  });

  it("follows a pending hover without starting a second lookup or flashing a class", async () => {
    const answer = Promise.withResolvers();
    lookup.mock.mockImplementation(() => answer.promise);
    const changes = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(link, { attributeFilter: ["class"] });
    try {
      await hover();
      mouse("mousedown", { altKey: true });
      answer.resolve({ element: link, callback: follow });
      await flush();
      assert.equal(lookup.mock.callCount(), 1);
      assert.equal(follow.mock.callCount(), 1);
      assert.equal(changes.length, 0);
    } finally {
      observer.disconnect();
    }
  });

  it("keeps a fallback ancestor underlined across moves over a declining child", async (t) => {
    lookup.mock.mockImplementation(() => null);
    const fallback = t.mock.fn(() => ({ element: surface, callback: follow }));
    const lease = main.consumeHyperclick({
      priority: -1,
      elementSelector: ".dom-contract-surface",
      getSuggestionForElement: fallback,
    });
    try {
      await hover();
      assert.ok(surface.classList.contains("hyperclick-dom-link"));
      mouse("mousemove", { altKey: true });
      assert.ok(surface.classList.contains("hyperclick-dom-link"));
      await flush();
      assert.equal(fallback.mock.callCount(), 1);
      surface.dispatchEvent(new Event("scroll"));
      assert.ok(!surface.classList.contains("hyperclick-dom-link"));
    } finally {
      lease.dispose();
    }
  });

  it("waits for the configured Alt hover delay before offering a DOM affordance", async () => {
    lumine.config.set("hyperclick.hoverDelay", 30);
    mouse("mousemove", { altKey: true });
    assert.notEqual(main.elementController.hoverTimer, null);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
    await delay(60);
    await flush();
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(link.classList.contains("hyperclick-dom-link"), true);
    assert.equal(follow.mock.callCount(), 0);
  });

  it("follows Alt left mousedown once and suppresses its trailing click and ancestor copy", async (t) => {
    const ancestor = t.mock.fn();
    surface.addEventListener("click", ancestor);
    await hover();
    const down = mouse("mousedown", { altKey: true });
    await flush();
    const click = mouse("click", { altKey: true });
    await flush();
    assert.equal(down.defaultPrevented, true);
    assert.equal(click.defaultPrevented, true);
    assert.equal(follow.mock.callCount(), 1);
    assert.equal(ancestor.mock.callCount(), 0);
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
  });

  it("consumes the trailing click even if Alt was released after following on mousedown", async (t) => {
    const ancestor = t.mock.fn();
    surface.addEventListener("click", ancestor);
    mouse("mousedown", { altKey: true });
    await flush();
    assert.equal(follow.mock.callCount(), 1);
    key("keyup", { key: "Alt", altKey: false });
    const click = mouse("click", { altKey: false });
    await flush();
    assert.equal(click.defaultPrevented, true);
    assert.equal(follow.mock.callCount(), 1);
    assert.equal(ancestor.mock.callCount(), 0);
    mouse("mousedown", { altKey: false });
    const next = mouse("click", { altKey: false });
    assert.equal(next.defaultPrevented, false);
    assert.equal(ancestor.mock.callCount(), 1);
  });

  it("does not follow right or middle Alt clicks", async () => {
    mouse("mousedown", { altKey: true, button: 1 });
    mouse("mousedown", { altKey: true, button: 2 });
    await flush();
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(follow.mock.callCount(), 0);
  });

  it("keeps a pending Alt click while the pointer moves within the same DOM target", async () => {
    const answer = Promise.withResolvers();
    lookup.mock.mockImplementation(() => answer.promise);
    mouse("mousedown", { altKey: true });
    mouse("mousemove", { altKey: true, buttons: 1 });
    answer.resolve({ element: link, callback: follow });
    await flush();
    assert.equal(follow.mock.callCount(), 1);
    assert.equal(lookup.mock.callCount(), 1);
  });

  it("checks a stationary pointer immediately when Alt is pressed", async (t) => {
    lumine.config.set("hyperclick.hoverDelay", 10000);
    t.mock.method(document, "elementFromPoint", () => child);
    mouse("mousemove");
    assert.equal(lookup.mock.callCount(), 0);
    key("keydown", { key: "Alt", altKey: true });
    await flush();
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(link.classList.contains("hyperclick-dom-link"), true);
    assert.equal(main.elementController.hoverTimer, null);
  });

  it("ignores key repeats and unrelated Alt chords over a stationary DOM target", async (t) => {
    const hit = t.mock.method(document, "elementFromPoint", () => child);
    mouse("mousemove");
    const target = t.mock.method(main.elementController.registry, "elementTarget");
    key("keydown", { key: "PageDown", altKey: true });
    key("keydown", { key: "PageDown", altKey: true, repeat: true });
    key("keyup", { key: "PageDown", altKey: true });
    key("keydown", { key: "Alt", altKey: true, repeat: true });
    await flush();
    assert.equal(hit.mock.callCount(), 0);
    assert.equal(target.mock.callCount(), 0);
    assert.equal(lookup.mock.callCount(), 0);
  });

  it("aborts a pending lookup and drops its answer when Alt is released", async () => {
    const answer = Promise.withResolvers();
    lookup.mock.mockImplementation(() => answer.promise);
    mouse("mousemove", { altKey: true });
    const signal = lookup.mock.calls.at(-1).arguments[1].signal;
    key("keyup", { key: "Alt", altKey: false });
    assert.equal(signal.aborted, true);
    answer.resolve({ element: link, callback: follow });
    await flush();
    assert.equal(main.elementController.suggestion, null);
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
    assert.equal(follow.mock.callCount(), 0);
  });

  it("drops pending navigation when the window loses focus", async () => {
    const answer = Promise.withResolvers();
    lookup.mock.mockImplementation(() => answer.promise);
    mouse("mousedown", { altKey: true });
    const signal = lookup.mock.calls.at(-1).arguments[1].signal;
    window.dispatchEvent(new Event("blur"));
    assert.equal(signal.aborted, true);
    answer.resolve({ element: link, callback: follow });
    await flush();
    assert.equal(follow.mock.callCount(), 0);
    assert.equal(main.elementController.suggestion, null);
  });

  it("removes displayed links and refuses late callbacks after provider withdrawal", async () => {
    await hover();
    assert.equal(link.classList.contains("hyperclick-dom-link"), true);
    registration.dispose();
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
    mouse("mousedown", { altKey: true });
    await flush();
    assert.equal(follow.mock.callCount(), 0);
  });

  it("drops an awaiting answer if its provider is withdrawn and registered again", async () => {
    registration.dispose();
    const answer = Promise.withResolvers();
    const provider = {
      elementSelector: ".dom-contract-link",
      getSuggestionForElement: () => answer.promise,
    };
    registration = main.consumeHyperclick(provider);
    mouse("mousedown", { altKey: true });
    registration.dispose();
    registration = main.consumeHyperclick(provider);
    answer.resolve({ element: link, callback: follow });
    await flush();
    assert.equal(follow.mock.callCount(), 0);
    assert.equal(main.elementController.suggestion, null);
  });

  it("keeps the hover alive for a fallback DOM element when the pending provider withdraws", async (t) => {
    const answer = Promise.withResolvers();
    lookup.mock.mockImplementation(() => answer.promise);
    const nextSuggestion = {
      element: surface,
      callback: follow,
    };
    const fallback = t.mock.fn(() => nextSuggestion);
    const subscription = main.consumeHyperclick({
      priority: -1,
      elementSelector: ".dom-contract-surface",
      getSuggestionForElement: fallback,
    });
    try {
      await hover();
      const { signal } = lookup.mock.calls.at(-1).arguments[1];
      registration.dispose();
      await flush();

      assert.equal(signal.aborted, true);
      assert.equal(fallback.mock.callCount(), 1);
      assert.equal(main.elementController.suggestion?.element, surface);
      assert.equal(surface.classList.contains("hyperclick-dom-link"), true);
      assert.equal(link.classList.contains("hyperclick-dom-link"), false);
      answer.resolve({ element: link, callback: follow });
      await flush();
      assert.equal(main.elementController.suggestion?.element, surface);
    } finally {
      subscription.dispose();
    }
  });

  it("clears temporary classes when the registered element is removed", async () => {
    await hover();
    assert.equal(link.classList.contains("hyperclick-dom-link"), true);
    link.remove();
    await flush();
    assert.equal(main.elementController.suggestion, null);
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
    assert.equal(follow.mock.callCount(), 0);
  });

  it("invalidates a pending click when a producer reuses the element with a new revision", async () => {
    const answer = Promise.withResolvers();
    lookup.mock.mockImplementation(() => answer.promise);
    mouse("mousedown", { altKey: true });
    link.setAttribute("data-hyperclick-revision", "1");
    await flush();
    answer.resolve({ element: link, callback: follow });
    await flush();
    assert.equal(follow.mock.callCount(), 0);
    assert.equal(main.elementController.suggestion, null);
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
  });

  it("clears a displayed stale revision without reacting to unrelated workspace changes", async () => {
    await hover();
    const unrelated = document.createElement("div");
    surface.appendChild(unrelated);
    unrelated.textContent = "Another output changed";
    await flush();
    assert.equal(link.classList.contains("hyperclick-dom-link"), true);
    link.setAttribute("data-hyperclick-revision", "1");
    await flush();
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
    assert.equal(main.elementController.suggestion, null);
  });

  it("follows a focused DOM link with Enter without requiring the pointer modifier", async () => {
    link.focus();
    assert.equal(document.activeElement, link);
    const event = key("keydown", { key: "Enter", altKey: false }, link);
    await flush();
    assert.equal(event.defaultPrevented, true);
    assert.equal(follow.mock.callCount(), 1);
    assert.equal(link.classList.contains("hyperclick-dom-link"), false);
  });

  it("does not run an editor word lookup beneath an unresolved output boundary", async (t) => {
    editor = await lumine.workspace.open();
    editor.setText("alpha\n");
    const editorElement = lumine.views.getView(editor);
    editorElement.style.height = "180px";
    editorElement.style.width = "400px";
    if (!editorElement.isConnected) root.appendChild(editorElement);
    const boundary = document.createElement("div");
    boundary.setAttribute("data-hyperclick-boundary", "");
    boundary.textContent = "Unresolved traceback text";
    editorElement.appendChild(boundary);
    const controller = main.editors.get(editor);
    const wordLookup = t.mock.fn();
    const words = main.consumeHyperclick({ getSuggestionForWord: wordLookup });
    try {
      const range = t.mock.method(controller, "bufferPositionForEvent", () => null);
      mouse("mousemove", { altKey: true }, boundary);
      mouse("mousedown", { altKey: true }, boundary);
      key("keydown", { key: "Alt", altKey: true });
      await flush();
      assert.equal(range.mock.callCount(), 0);
      assert.equal(wordLookup.mock.callCount(), 0);
      assert.equal(controller.pointerPosition, null);
    } finally {
      words.dispose();
      boundary.remove();
    }
  });
});
