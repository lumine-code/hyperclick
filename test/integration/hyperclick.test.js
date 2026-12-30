const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point, Range } = require("lumine");

// A workspace-hosted editor in a headless spec believes it is invisible, so the
// component bails out of updating and nothing ever renders. Build the editor
// standalone, give its element a size, and attach it.
function attachEditor(editor) {
  const element = lumine.views.getView(editor);
  element.style.height = "300px";
  element.style.width = "600px";
  globalThis.attachToDOM(element);
  element.getComponent().updateSync();
  return element;
}

// What the editor and the controller believed at the moment a wait gave up.
//
// The affordance needs four things to line up: a controller watching this
// editor, a lookup that produced a suggestion, a marker for it, and a component
// that renders the marker. A bare "timed out" is consistent with all four
// failing and they want different fixes, so name which one did.
//
// The runner has already reported `watched true` with `suggestion false` on a
// loaded Linux and Windows runner, which narrows it to the lookup. The three
// remaining shapes are told apart here: `registry 0` means the provider was
// registered on a module the live controller is not using, `pending` non-null
// means a lookup started and never came back, and both empty means the pointer
// never reached one.
function renderState(element, mainModule, editor, asked) {
  const component = element.getComponent();
  const controller = mainModule.editors.get(editor);
  return (
    `asked ${JSON.stringify(asked)}, ` +
    `line ${JSON.stringify(editor.lineTextForBufferRow(0))}, ` +
    `watched ${mainModule.editors.has(editor)}, ` +
    `suggestion ${Boolean(controller?.suggestion)}, ` +
    `registry ${controller?.registry?.size}, ` +
    `sameRegistry ${controller?.registry === mainModule.registry}, ` +
    `pending ${controller?.pendingRange?.toString() ?? "null"}, ` +
    `inFlight ${Boolean(controller?.controller)}, ` +
    `timer ${Boolean(controller?.hoverTimer)}, ` +
    `hoverDelay ${lumine.config.get("hyperclick.hoverDelay")}, ` +
    `visible ${component.visible}, measured ${component.hasInitialMeasurements}, ` +
    `rows ${component.getRenderedStartRow()}-${component.getRenderedEndRow()}, ` +
    `regions ${regionCount(element)}, class ${element.classList.contains("hyperclick")}`
  );
}

// The pixel coordinates of a buffer position, so a synthesized mouse event
// lands where the test means it to. Computed fresh on every call: the editor
// may still be settling its measurements, and a point cached from before a
// settle aims at a different word afterwards.
function rawClientPositionFor(editor, position) {
  const component = lumine.views.getView(editor).getComponent();
  const screenPosition = editor.screenPositionForBufferPosition(position);
  const { left, top } = component.pixelPositionForScreenPosition(screenPosition);
  const linesRect = component.refs.lineTiles.getBoundingClientRect();
  return {
    clientX: linesRect.left + left + 1,
    clientY: linesRect.top + top + component.getLineHeight() / 2,
  };
}

function clientPositionFor(editor, position) {
  const clientPosition = rawClientPositionFor(editor, position);

  // The point is only meaningful if the editor maps it back to the position it
  // was built from. When measurement is off -- an unrendered line, a font that
  // resolved late -- it does not, and every expectation downstream fails as a
  // timeout that never mentions the pointer. Say so here instead.
  const component = lumine.views.getView(editor).getComponent();
  const screenPosition = editor.screenPositionForBufferPosition(position);
  const landed = component.screenPositionForMouseEvent(clientPosition);
  assert.equal(
    `${landed.row},${landed.column}`,
    `${screenPosition.row},${screenPosition.column}`,
    `synthesized pointer for ${position} landed elsewhere`,
  );

  return clientPosition;
}

function mouseEvent(name, editor, position, options = {}) {
  return new MouseEvent(name, {
    bubbles: true,
    cancelable: true,
    button: 0,
    ...clientPositionFor(editor, position),
    ...options,
  });
}

// A pointer resting on a word, rather than one mousemove and then nothing.
//
// The affordance is torn down by `clear()`, which is wired to a good half dozen
// signals that have nothing to do with the pointer -- the window losing focus,
// a stray key event without the modifier, a cursor move, the editor settling
// its scroll position. A single synthesized move has to survive all of them for
// the whole wait, and on a loaded runner one of them reliably lands: the run
// that pinned this down reported the provider asked exactly once, with exactly
// the right word, and every trace of the answer then scrubbed -- the shape only
// a clear() can leave. A real hover re-establishes the affordance on the next
// pointer move, hundreds of times a second, so send the move on every poll and
// the spec depends on hyperclick answering a hover rather than on the runner
// staying quiet. A genuine regression still fails: when no provider claims the
// word, no number of moves paints a region.
//
// The round trip is asserted once up front; re-asserting on every poll would
// bury a real failure under three hundred passing expectations.
function hoverAt(element, editor, position, options = { altKey: true }) {
  clientPositionFor(editor, position);
  return () =>
    element.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...rawClientPositionFor(editor, position),
        ...options,
      }),
    );
}

function regionCount(element) {
  return element.querySelectorAll(".highlights .hyperclick .region").length;
}

describe("hyperclick", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, element, mainModule, provider, calls, asked;

  beforeEach(async () => {
    lumine.config.set("hyperclick.hoverDelay", 0);

    const pack = await lumine.packages.activatePackage("hyperclick");
    mainModule = pack.mainModule;

    editor = await lumine.workspace.open();
    editor.setText("alpha beta\ngamma delta\n");
    element = attachEditor(editor);

    calls = [];
    // Every word the provider was asked about. The stub declines anything but
    // `alpha`, so when an affordance never appears this says whether the
    // pointer resolved to the wrong word or never produced a lookup at all.
    asked = [];
    provider = {
      priority: 1,
      providerName: "stub",
      getSuggestionForWord(anEditor, text, range) {
        asked.push(text);
        if (text !== "alpha") return;
        return { range, callback: () => calls.push(text) };
      },
    };
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("hyperclick");
  });

  function register(aProvider = provider) {
    return mainModule.consumeHyperclick(aProvider);
  }

  function dispatchKey(type, options = {}) {
    // Real key events start at the editor input and pass through document,
    // where core's keymap handler stops propagation before window bubbling.
    element
      .querySelector(".hidden-input")
      .dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, ...options }));
  }

  describe("activation", () => {
    it("keeps a hidden editor's layout cold when a text edit moves its cursor", () => {
      assert.equal(mainModule.editors.has(editor), true);
      editor.setText(("alpha beta gamma ".repeat(12) + "\n").repeat(2000));
      editor.setSoftWrapped(true);
      editor.setCursorBufferPosition([1500, 0], { autoscroll: false });
      const component = element.getComponent();
      component.updateSync();
      element.style.display = "none";
      component.didHide();
      try {
        editor.update({ softWrapMaxColumn: 40 });
        assert.ok(editor.displayLayer.indexedBufferRowCount < 64);

        editor.getBuffer().insert([1, 0], "prefix\n");

        assert.deepEqual(editor.getCursorBufferPosition().toArray(), [1501, 0]);
        assert.ok(editor.displayLayer.indexedBufferRowCount < 64);
      } finally {
        element.style.removeProperty("display");
        component.didShow();
      }
    });

    it("watches editors that were already open", async () => {
      // `observeTextEditors` calls back synchronously for every open editor,
      // so activating with one on screen exercises the ordering inside
      // `activate` that a fresh-workspace activation never reaches.
      await lumine.packages.deactivatePackage("hyperclick");
      const pack = await lumine.packages.activatePackage("hyperclick");

      assert.equal(pack.mainActivated, true);
      assert.equal(pack.mainModule.editors.has(editor), true);
      // Service consumption is wired only once activation completes without
      // throwing, so a broken `activate` leaves every provider unregistered.
      assert.equal(typeof pack.mainModule.consumeHyperclick, "function");
      assert.notEqual(pack.mainModule.registry, undefined);
    });

    it("stops watching an editor once it is destroyed", () => {
      assert.equal(mainModule.editors.has(editor), true);
      editor.destroy();
      assert.equal(mainModule.editors.has(editor), false);
    });

    it("watches registered surfaces, but not hidden or mini input editors", () => {
      // A notebook cell and a read-only viewer are registered surfaces, not
      // pane items, so hyperclick works there. An unregistered model has no
      // surface, while mini input fields remain excluded.
      const fragment = lumine.workspace.buildTextEditor();
      const fragmentRegistration = lumine.textEditors.add(fragment, { role: "fragment" });
      const viewer = lumine.workspace.buildTextEditor();
      const viewerRegistration = lumine.textEditors.add(viewer, { role: "viewer" });
      const hidden = lumine.workspace.buildTextEditor();
      const mini = lumine.workspace.buildTextEditor({ mini: true });
      const miniRegistration = lumine.textEditors.add(mini, { role: "input" });

      assert.equal(mainModule.editors.has(fragment), true);
      assert.equal(mainModule.editors.has(viewer), true);
      assert.equal(mainModule.editors.has(hidden), false);
      assert.equal(mainModule.editors.has(mini), false);

      viewerRegistration.dispose();
      assert.equal(mainModule.editors.has(viewer), false);
      fragmentRegistration.dispose();
      miniRegistration.dispose();
      fragment.destroy();
      viewer.destroy();
      hidden.destroy();
      mini.destroy();
    });
  });

  describe("when Alt changes under a stationary pointer", () => {
    it("keeps the editor class untouched during ordinary pointer movement", () => {
      const observer = new MutationObserver(() => {});
      observer.observe(element, { attributeFilter: ["class"] });
      try {
        for (const column of [1, 2, 3, 2, 1]) {
          element.dispatchEvent(mouseEvent("mousemove", editor, [0, column], { buttons: 1 }));
        }
        assert.deepEqual(observer.takeRecords(), []);
      } finally {
        observer.disconnect();
      }
    });

    async function pressModifier(options = { key: "Alt", altKey: true }) {
      dispatchKey("keydown", options);
      await flushMicrotasks();
      element.getComponent().updateSync();
    }

    it("does not resolve the word again on Alt chords or repeats", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      for (const key of ["PageDown", "PageUp"]) {
        dispatchKey("keydown", { key, altKey: true });
        dispatchKey("keydown", { key, altKey: true, repeat: true });
        dispatchKey("keyup", { key, altKey: true });
      }
      dispatchKey("keydown", { key: "Alt", altKey: true, repeat: true });
      await flushMicrotasks();
      assert.deepEqual(asked, []);
      await pressModifier();
      assert.deepEqual(asked, ["alpha"]);
    });

    it("leaves idle editor controllers untouched by ordinary typing", (t) => {
      const controller = mainModule.editors.get(editor);
      controller.didLeave();
      const modifiers = t.mock.method(controller, "didChangeModifier");
      dispatchKey("keydown", { key: "a" });
      dispatchKey("keyup", { key: "a" });
      assert.equal(modifiers.mock.callCount(), 0);
    });

    it("shares the window's keyboard and blur listeners across idle editors", (t) => {
      const others = Array.from({ length: 12 }, () => lumine.workspace.buildTextEditor());
      for (const other of others) other.getElement();
      t.after(() => {
        for (const other of others) {
          mainModule.unwatch(other);
          other.destroy();
        }
      });
      const add = t.mock.method(window, "addEventListener");
      const interested = t.mock.method(mainModule.editors.get(editor), "didChangeModifier");
      const idle = others.map((other) => {
        mainModule.watch(other);
        return t.mock.method(mainModule.editors.get(other), "didChangeModifier");
      });
      assert.equal(
        add.mock.calls.filter(({ arguments: [name] }) =>
          ["keydown", "keyup", "blur"].includes(name),
        ).length,
        0,
      );
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      dispatchKey("keyup", { key: "Alt" });
      assert.equal(interested.mock.callCount(), 1);
      assert.ok(idle.every((handler) => handler.mock.callCount() === 0));
    });

    it("forgets a hidden tab's pointer and resumes after a new move", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await pressModifier();
      assert.equal(regionCount(element), 1);
      const component = element.getComponent();
      const display = element.style.display;
      element.style.display = "none";
      component.didHide();
      assert.ok(!element.classList.contains("hyperclick"));
      element.style.display = display;
      component.didShow();
      await pressModifier();
      assert.deepEqual(asked, ["alpha"]);
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await pressModifier();
      assert.deepEqual(asked, ["alpha", "alpha"]);
      assert.equal(regionCount(element), 1);
    });

    it("clears the old word while scrolling and resumes hover after the gesture", async () => {
      register();
      editor.setText("alpha beta\n".repeat(80));
      const component = element.getComponent();
      component.updateSync();
      const point = mouseEvent("mousemove", editor, [0, 2], { altKey: true });
      element.dispatchEvent(point);
      await flushMicrotasks();
      assert.ok(element.classList.contains("hyperclick"));
      await lumine.commands.dispatch(element, "editor:scroll-down");
      assert.ok(component.scrollAnimator.isAnimating());
      assert.equal(element.classList.contains("hyperclick"), false);
      element.dispatchEvent(point);
      await flushMicrotasks();
      assert.deepEqual(asked, ["alpha"]);
      component.scrollAnimator.finish();
      element.setScrollTop(0);
      component.updateSync();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { altKey: true, buttons: 1 }));
      await flushMicrotasks();
      assert.deepEqual(asked, ["alpha"]);
      element.dispatchEvent(point);
      await flushMicrotasks();
      assert.deepEqual(asked, ["alpha", "alpha"]);
      element.setScrollTop(100);
      assert.equal(element.classList.contains("hyperclick"), false);
    });

    it("shows the link and pointer cursor without another mousemove", async () => {
      lumine.config.set("hyperclick.hoverDelay", 60000);
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      assert.deepEqual(asked, []);
      assert.equal(element.classList.contains("hyperclick"), false);

      await pressModifier();

      assert.deepEqual(asked, ["alpha"]);
      assert.equal(regionCount(element), 1);
      assert.equal(element.classList.contains("hyperclick"), true);
      assert.equal(getComputedStyle(element.querySelector(".scroll-view")).cursor, "pointer");
    });

    it("keeps the link cursor out of unrelated token trees", async () => {
      register();
      editor.setText("alpha beta\n".repeat(12));
      element.getComponent().updateSync();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await pressModifier();
      assert.equal(getComputedStyle(element.querySelector(".scroll-view")).cursor, "pointer");
      const rows = element.querySelectorAll(".line[data-editor-line]");
      assert.ok(rows.length >= 2);
      for (const row of rows) {
        const token = row.querySelector("span");
        assert.equal(getComputedStyle(token).cursor, row.matches(":hover") ? "pointer" : "text");
      }
    });

    it("starts a scheduled mouse hover immediately when Alt is pressed", async () => {
      lumine.config.set("hyperclick.hoverDelay", 60000);
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { altKey: true }));
      const controller = mainModule.editors.get(editor);
      assert.deepEqual(asked, []);
      assert.notEqual(controller.hoverTimer, null);

      await pressModifier();

      assert.deepEqual(asked, ["alpha"]);
      assert.equal(controller.hoverTimer, null);
      assert.equal(regionCount(element), 1);
    });

    it("restores the link when Alt is released and pressed again", async () => {
      lumine.config.set("hyperclick.hoverDelay", 60000);
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await pressModifier();

      dispatchKey("keyup", { key: "Alt" });
      element.getComponent().updateSync();
      assert.equal(regionCount(element), 0);
      assert.equal(element.classList.contains("hyperclick"), false);
      assert.notEqual(getComputedStyle(element.querySelector(".scroll-view")).cursor, "pointer");

      await pressModifier();

      assert.deepEqual(asked, ["alpha", "alpha"]);
      assert.equal(regionCount(element), 1);
    });

    it("uses Alt even when the old modifier setting contains Ctrl", async () => {
      lumine.config.set("hyperclick.modifier", "ctrl");
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await pressModifier({ key: "Control", ctrlKey: true });
      await pressModifier({ key: "Meta", metaKey: true });
      assert.deepEqual(asked, []);
      assert.equal(regionCount(element), 0);
      assert.equal(element.classList.contains("hyperclick"), false);

      await pressModifier();
      assert.deepEqual(asked, ["alpha"]);
      assert.equal(regionCount(element), 1);
    });

    it("leaves an unclaimed word alone", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 7]));
      await pressModifier();

      assert.deepEqual(asked, ["beta"]);
      assert.equal(regionCount(element), 0);
      assert.equal(element.classList.contains("hyperclick"), false);
    });

    it("does nothing before the pointer enters the editor", async () => {
      register();
      await pressModifier();

      assert.deepEqual(asked, []);
      assert.equal(element.classList.contains("hyperclick"), false);
    });

    for (const eventName of ["mouseleave", "blur"]) {
      it(`forgets the pointer after ${eventName}`, async () => {
        register();
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
        await pressModifier();
        assert.equal(regionCount(element), 1);
        const target = eventName === "blur" ? window : element;
        target.dispatchEvent(new Event(eventName));
        element.getComponent().updateSync();
        assert.equal(regionCount(element), 0);
        await pressModifier();

        assert.deepEqual(asked, ["alpha"]);
        assert.equal(element.classList.contains("hyperclick"), false);
      });
    }

    it("keeps the pointer when moving between descendants of the editor", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      element.querySelector(".scroll-view").dispatchEvent(
        new MouseEvent("mouseout", {
          bubbles: true,
          relatedTarget: element.querySelector(".lines"),
        }),
      );
      await pressModifier();

      assert.deepEqual(asked, ["alpha"]);
      assert.equal(regionCount(element), 1);
    });

    for (const cancellation of ["Alt release", "mouseleave", "blur", "destroy", "deactivate"]) {
      it(`drops a delayed answer after ${cancellation}`, async () => {
        let release;
        provider.getSuggestionForWord = (anEditor, text, range) =>
          new Promise((resolve) => {
            release = () => resolve({ range, callback: () => calls.push(text) });
          });
        register();
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
        await pressModifier();
        const request = mainModule.editors.get(editor).controller;
        assert.equal(typeof release, "function");

        if (cancellation === "Alt release") {
          dispatchKey("keyup", { key: "Alt" });
        } else if (cancellation === "destroy") {
          editor.destroy();
        } else if (cancellation === "deactivate") {
          await lumine.packages.deactivatePackage("hyperclick");
        } else {
          const target = cancellation === "blur" ? window : element;
          target.dispatchEvent(new Event(cancellation));
        }
        assert.equal(request.signal.aborted, true);
        release();
        await flushMicrotasks();
        if (cancellation !== "destroy") element.getComponent().updateSync();

        assert.equal(regionCount(element), 0);
        assert.equal(element.classList.contains("hyperclick"), false);
        assert.deepEqual(calls, []);
      });
    }

    describe("when the document keymap handler stops propagation", () => {
      let stopAtDocument, bodyObserver, windowObserver;

      beforeEach((t) => {
        stopAtDocument = (event) => event.stopImmediatePropagation();
        bodyObserver = t.mock.fn();
        windowObserver = t.mock.fn();
        for (const type of ["keydown", "keyup"]) {
          document.addEventListener(type, stopAtDocument);
          document.body.addEventListener(type, bodyObserver);
          window.addEventListener(type, windowObserver);
        }
      });

      afterEach(() => {
        for (const type of ["keydown", "keyup"]) {
          document.removeEventListener(type, stopAtDocument);
          document.body.removeEventListener(type, bodyObserver);
          window.removeEventListener(type, windowObserver);
        }
      });

      it("updates a stationary link on Alt press, release and repress before keymap handling", async () => {
        lumine.config.set("hyperclick.hoverDelay", 60000);
        register();
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));

        await pressModifier();
        assert.equal(regionCount(element), 1);
        assert.equal(getComputedStyle(element.querySelector(".scroll-view")).cursor, "pointer");
        dispatchKey("keyup", { key: "Alt" });
        element.getComponent().updateSync();
        assert.equal(regionCount(element), 0);
        assert.notEqual(getComputedStyle(element.querySelector(".scroll-view")).cursor, "pointer");
        await pressModifier();
        assert.equal(regionCount(element), 1);
        assert.deepEqual(asked, ["alpha", "alpha"]);

        await pressModifier({ key: "Control", ctrlKey: true });
        await pressModifier({ key: "Meta", metaKey: true });
        assert.equal(regionCount(element), 0);
        assert.deepEqual(asked, ["alpha", "alpha"]);
        assert.equal(bodyObserver.mock.callCount(), 5);
        assert.equal(windowObserver.mock.callCount(), 0);
      });

      it("cancels a pending answer on Alt release even when keyup cannot reach window bubbling", async () => {
        let release;
        provider.getSuggestionForWord = (anEditor, text, range) =>
          new Promise((resolve) => {
            release = () => resolve({ range, callback: () => calls.push(text) });
          });
        register();
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
        await pressModifier();
        const request = mainModule.editors.get(editor).controller;
        dispatchKey("keyup", { key: "Alt" });
        assert.equal(request.signal.aborted, true);
        release();
        await flushMicrotasks();
        element.getComponent().updateSync();

        assert.equal(regionCount(element), 0);
        assert.equal(element.classList.contains("hyperclick"), false);
        assert.equal(bodyObserver.mock.callCount(), 2);
        assert.equal(windowObserver.mock.callCount(), 0);
      });
    });
  });

  describe("when the pointer moves with the modifier held", () => {
    it("reuses the live word interior after a pane move and resolves the exclusive edge exactly", async (t) => {
      register();
      const view = element.getComponent();
      const controller = mainModule.editors.get(editor);
      const target = () =>
        view.lineComponentForRow(0).textNodes.find((node) => node.data.includes("alpha"))
          .parentElement;
      const move = (column) =>
        controller.didMouseMove({
          ...rawClientPositionFor(editor, [0, column]),
          target: target(),
          altKey: true,
        });
      move(1);
      await flushMicrotasks();
      view.updateSync();
      const hit = t.mock.method(view, "screenPositionForMouseEvent");
      move(2);
      element.style.transform = "translateX(60px)";
      move(3);
      assert.equal(hit.mock.callCount(), 0);
      assert.equal(controller.markers.length, 1);
      move(5);
      assert.equal(hit.mock.callCount(), 1);
      assert.equal(controller.markers.length, 0);
      assert.deepEqual(asked, ["alpha"]);
    });

    it("keeps bidirectional rows on the editor's exact hit test", async (t) => {
      editor.setText("alpha שלום");
      const view = element.getComponent();
      view.updateSync();
      register();
      const event = mouseEvent("mousemove", editor, [0, 2], { altKey: true });
      const target = view
        .lineComponentForRow(0)
        .textNodes.find((node) => node.data.includes("alpha")).parentElement;
      target.dispatchEvent(event);
      await flushMicrotasks();
      const hit = t.mock.method(view, "screenPositionForMouseEvent");
      target.dispatchEvent(event);
      assert.equal(hit.mock.callCount(), 1);
      assert.deepEqual(asked, ["alpha"]);
    });

    it("retries a declined word after leaving it, releasing Alt, or editing the source", async () => {
      register();
      const move = async (column) => {
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, column], { altKey: true }));
        await flushMicrotasks();
      };
      await move(7);
      await move(8);
      assert.deepEqual(asked, ["beta"]);
      await move(5);
      await move(6);
      dispatchKey("keyup", { key: "Alt" });
      await move(7);
      editor.getBuffer().insert([1, 1], "!");
      await move(8);
      assert.deepEqual(asked, ["beta", "beta", "beta", "beta"]);
    });

    it("retries a decline for a new provider and does not suppress an explicit click", async () => {
      register();
      const event = mouseEvent("mousemove", editor, [0, 7], { altKey: true });
      element.dispatchEvent(event);
      await flushMicrotasks();
      element.dispatchEvent(mouseEvent("mousedown", editor, [0, 7], { altKey: true }));
      await flushMicrotasks();
      assert.deepEqual(asked, ["beta", "beta"]);
      element.dispatchEvent(event);
      await flushMicrotasks();
      register({
        priority: 2,
        getSuggestionForWord: (_editor, _word, range) => ({ range, callback() {} }),
      });
      element.dispatchEvent(event);
      await flushMicrotasks();
      assert.equal(mainModule.editors.get(editor).markers.length, 1);
    });

    it("allows a newly ready server to answer during the same Alt gesture", async () => {
      register();
      const event = mouseEvent("mousemove", editor, [0, 7], { altKey: true });
      element.dispatchEvent(event);
      await flushMicrotasks();
      assert.deepEqual(asked, ["beta"]);
      provider.getSuggestionForWord = (_editor, _word, range) => ({ range, callback() {} });
      await new Promise((resolve) => setTimeout(resolve, 510));
      element.dispatchEvent(event);
      await flushMicrotasks();
      assert.equal(mainModule.editors.get(editor).markers.length, 1);
    });

    it("keeps the current marker when an older Alt gesture finishes late", async () => {
      const late = Promise.withResolvers();
      let firstSignal;
      register({
        getSuggestionForWord(_editor, _text, range, { signal }) {
          if (!firstSignal) {
            firstSignal = signal;
            return late.promise;
          }
          return { range, callback() {} };
        },
      });
      const controller = mainModule.editors.get(editor);
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 1], { altKey: true }));
      dispatchKey("keyup", { key: "Alt" });
      dispatchKey("keydown", { key: "Alt", altKey: true });
      await flushMicrotasks();
      assert.equal(firstSignal.aborted, true);
      const marker = controller.markers[0];
      assert.ok(marker);
      late.resolve(undefined);
      await flushMicrotasks();
      assert.ok(controller.markers[0] === marker, "the newer hover kept its marker");
      assert.equal(controller.declined, null);
    });

    it("keeps the original markers across punctuation and the other parts of a link", async (t) => {
      editor.setText("alpha.beta tail\ngamma");
      const component = element.getComponent();
      component.updateSync();
      register({
        getSuggestionForWord(_editor, text) {
          asked.push(text);
          return {
            range: [new Range([0, 0], [0, 10]), new Range([1, 0], [1, 5])],
            callback: () => calls.push(text),
          };
        },
      });
      const controller = mainModule.editors.get(editor);
      const move = (position) =>
        element.dispatchEvent(mouseEvent("mousemove", editor, position, { altKey: true }));
      move([0, 2]);
      await flushMicrotasks();
      component.updateSync();
      assert.equal(regionCount(element), 2);
      const markers = controller.markers.slice();
      const read = t.mock.method(editor, "getTextInBufferRange");
      lumine.config.set("hyperclick.hoverDelay", 60000);
      for (const point of [
        [0, 5],
        [0, 7],
        [1, 0],
        [1, 4],
      ]) {
        move(point);
        component.updateSync();
        assert.equal(regionCount(element), 2);
        assert.ok(
          markers.every((marker, index) => controller.markers[index] === marker),
          "kept both markers",
        );
        assert.equal(controller.hoverTimer, null);
      }
      assert.equal(read.mock.callCount(), 0);
      assert.deepEqual(asked, ["alpha"]);
      element.dispatchEvent(mouseEvent("mousedown", editor, [1, 2], { altKey: true }));
      assert.deepEqual(calls, ["alpha"]);
    });

    it("uses the mouse target without another document hit test or a second word read", (t) => {
      register();
      lumine.config.set("hyperclick.hoverDelay", 60000);
      const events = [1, 2, 4].map((column) =>
        mouseEvent("mousemove", editor, [0, column], { altKey: true }),
      );
      const hit = t.mock.method(document, "elementFromPoint");
      const read = t.mock.method(editor, "getTextInBufferRange");
      for (const event of events) element.dispatchEvent(event);
      assert.equal(hit.mock.callCount(), 0);
      assert.equal(read.mock.callCount(), 1);
    });

    it("underlines a word a provider claims", async () => {
      register();
      const hover = hoverAt(element, editor, [0, 2]);
      await conditionPromise(
        () => {
          hover();
          element.getComponent().updateSync();
          return regionCount(element) > 0;
        },
        () => `an underlined region (${renderState(element, mainModule, editor, asked)})`,
      );
      assert.equal(element.classList.contains("hyperclick"), true);
    });

    it("leaves a word no provider claims alone", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 7], { altKey: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      element.getComponent().updateSync();
      assert.equal(regionCount(element), 0);
      assert.equal(element.classList.contains("hyperclick"), false);
    });

    it("does nothing without the modifier", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await new Promise((resolve) => setTimeout(resolve, 50));
      element.getComponent().updateSync();
      assert.equal(regionCount(element), 0);
    });

    for (const key of ["ctrlKey", "metaKey"]) {
      it(`ignores mouse movement with only ${key}`, async () => {
        register();
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { [key]: true }));
        await flushMicrotasks();
        element.getComponent().updateSync();

        assert.deepEqual(asked, []);
        assert.equal(regionCount(element), 0);
        assert.equal(element.classList.contains("hyperclick"), false);
        assert.notEqual(getComputedStyle(element.querySelector(".scroll-view")).cursor, "pointer");
      });
    }

    it("updates the link between words and clears it on whitespace", async () => {
      provider.getSuggestionForWord = (anEditor, text, range) => {
        asked.push(text);
        return { range, callback: () => calls.push(text) };
      };
      register();
      for (const [column, word] of [
        [2, "alpha"],
        [7, "beta"],
      ]) {
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, column], { altKey: true }));
        await flushMicrotasks();
        element.getComponent().updateSync();
        assert.equal(regionCount(element), 1);
        assert.deepEqual(
          mainModule.editors.get(editor).suggestion.wordRange,
          new Range([0, word === "alpha" ? 0 : 6], [0, word === "alpha" ? 5 : 10]),
        );
      }
      assert.deepEqual(asked, ["alpha", "beta"]);

      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 5], { altKey: true }));
      element.getComponent().updateSync();
      assert.equal(regionCount(element), 0);
      assert.equal(element.classList.contains("hyperclick"), false);
    });

    it("drops an answer for the previous word when the pointer moves on", async () => {
      let release;
      provider.getSuggestionForWord = (anEditor, text, range) => {
        if (text !== "alpha") return;
        return new Promise((resolve) => {
          release = () => resolve({ range, callback: () => calls.push(text) });
        });
      };
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { altKey: true }));
      const request = mainModule.editors.get(editor).controller;
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 7], { altKey: true }));
      assert.equal(request.signal.aborted, true);
      release();
      await flushMicrotasks();
      element.getComponent().updateSync();

      assert.equal(regionCount(element), 0);
      assert.equal(element.classList.contains("hyperclick"), false);
    });

    it("clears the affordance when the modifier is released", async () => {
      register();
      const hover = hoverAt(element, editor, [0, 2]);
      await conditionPromise(
        () => {
          hover();
          element.getComponent().updateSync();
          return regionCount(element) > 0;
        },
        () => `an underlined region (${renderState(element, mainModule, editor, asked)})`,
      );

      dispatchKey("keyup", { key: "Alt" });
      element.getComponent().updateSync();
      assert.equal(regionCount(element), 0);
      assert.equal(element.classList.contains("hyperclick"), false);
    });

    it("asks a provider once while the pointer stays inside one word", async (t) => {
      t.mock.method(provider, "getSuggestionForWord");
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 1], { altKey: true }));
      await conditionPromise(() => provider.getSuggestionForWord.mock.callCount() === 1);
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 3], { altKey: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(provider.getSuggestionForWord.mock.callCount(), 1);
    });
  });

  describe("when a claimed word is clicked with the modifier held", () => {
    it("leaves editor gestures alone when only rendered targets are registered", async (t) => {
      register({ elementSelector: ".output-link", getSuggestionForElement() {} });
      const controller = mainModule.editors.get(editor);
      const hit = t.mock.method(controller, "bufferPositionForEvent");
      const event = mouseEvent("mousedown", editor, [0, 1], { altKey: true });
      controller.didMouseMove(mouseEvent("mousemove", editor, [0, 1], { altKey: true }));
      await controller.didMouseDown(event);
      assert.equal(hit.mock.callCount(), 0);
      assert.equal(event.defaultPrevented, false);
      assert.equal(lumine.commands.canDispatch(element, "hyperclick:confirm-cursor"), false);
    });

    for (const cancel of [false, true]) {
      it(`promotes a pending hover to a click without painting it (cancel: ${cancel})`, async (t) => {
        const answer = Promise.withResolvers();
        const lookup = t.mock.fn(() => answer.promise);
        register({ getSuggestionForWord: lookup });
        const mark = t.mock.method(editor, "markBufferRange");
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, 1], { altKey: true }));
        const click = mainModule.editors
          .get(editor)
          .didMouseDown(mouseEvent("mousedown", editor, [0, 3], { altKey: true }));
        assert.equal(lookup.mock.callCount(), 1);
        if (cancel) dispatchKey("keyup", { key: "Alt" });
        assert.equal(lookup.mock.calls[0].arguments[3].signal.aborted, cancel);
        answer.resolve({ range: new Range([0, 0], [0, 5]), callback: () => calls.push("alpha") });
        await click;
        assert.deepEqual(calls, cancel ? [] : ["alpha"]);
        assert.equal(mark.mock.callCount(), 0);
      });
    }

    it("does not follow a cached link at its exclusive end", async () => {
      register();
      const controller = mainModule.editors.get(editor);
      await controller.lookup(new Range([0, 0], [0, 5]));
      const event = mouseEvent("mousedown", editor, [0, 5], { altKey: true });
      await controller.didMouseDown(event);
      assert.equal(event.defaultPrevented, false);
      assert.deepEqual(calls, []);
      assert.equal(controller.suggestion, null);
    });

    it("runs the callback and does not move the cursor", async () => {
      register();
      editor.setCursorBufferPosition([1, 0]);
      const hover = hoverAt(element, editor, [0, 2]);
      await conditionPromise(
        () => {
          hover();
          element.getComponent().updateSync();
          return regionCount(element) > 0;
        },
        () => `an underlined region (${renderState(element, mainModule, editor, asked)})`,
      );

      const event = mouseEvent("mousedown", editor, [0, 2], { altKey: true });
      element.dispatchEvent(event);
      await conditionPromise(() => calls.length === 1);

      assert.deepEqual(calls, ["alpha"]);
      assert.equal(event.defaultPrevented, true);
      assert.equal(editor.getCursorBufferPosition().isEqual([1, 0]), true);
    });

    it("resolves a click that arrives before the hover lookup has answered", async () => {
      let release;
      provider.getSuggestionForWord = (anEditor, text, range) =>
        new Promise((resolve) => {
          release = () => resolve({ range, callback: () => calls.push(text) });
        });
      register();

      const event = mouseEvent("mousedown", editor, [0, 2], { altKey: true });
      element.dispatchEvent(event);
      await conditionPromise(() => !!release);
      release();
      await conditionPromise(() => calls.length === 1);
      assert.equal(event.defaultPrevented, true);
    });

    it("cancels the pending hover timer before resolving a click", async () => {
      lumine.config.set("hyperclick.hoverDelay", 60000);
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { altKey: true }));
      const controller = mainModule.editors.get(editor);
      assert.notEqual(controller.hoverTimer, null);

      const event = mouseEvent("mousedown", editor, [0, 2], { altKey: true });
      element.dispatchEvent(event);
      await flushMicrotasks();

      assert.deepEqual(asked, ["alpha"]);
      assert.deepEqual(calls, ["alpha"]);
      assert.equal(controller.hoverTimer, null);
      assert.equal(event.defaultPrevented, true);
    });

    it("keeps a pending Alt click when the held pointer moves within the word", async () => {
      const answer = Promise.withResolvers();
      provider.getSuggestionForWord = () => answer.promise;
      register();
      const controller = mainModule.editors.get(editor);
      const click = controller.didMouseDown(
        mouseEvent("mousedown", editor, [0, 2], { altKey: true }),
      );
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 3], { altKey: true, buttons: 1 }));
      answer.resolve({ range: new Range([0, 0], [0, 5]), callback: () => calls.push("alpha") });
      await click;
      assert.deepEqual(calls, ["alpha"]);
    });

    it("does not follow a delayed click answer after Alt is released", async () => {
      let release;
      provider.getSuggestionForWord = (anEditor, text, range) =>
        new Promise((resolve) => {
          release = () => resolve({ range, callback: () => calls.push(text) });
        });
      register();
      const event = mouseEvent("mousedown", editor, [0, 2], { altKey: true });
      element.dispatchEvent(event);
      dispatchKey("keyup", { key: "Alt" });
      release();
      await flushMicrotasks();

      assert.deepEqual(calls, []);
      assert.equal(element.classList.contains("hyperclick"), false);
    });

    for (const options of [{}, { ctrlKey: true }, { metaKey: true }, { altKey: true, button: 2 }]) {
      it(`leaves a non-Alt-left click alone (${JSON.stringify(options)})`, async () => {
        register();
        const event = mouseEvent("mousedown", editor, [0, 2], options);
        element.dispatchEvent(event);
        await flushMicrotasks();

        assert.deepEqual(asked, []);
        assert.deepEqual(calls, []);
        assert.equal(event.defaultPrevented, false);
      });
    }

    it("ignores a click without the modifier", async () => {
      register();
      const hover = hoverAt(element, editor, [0, 2]);
      await conditionPromise(
        () => {
          hover();
          element.getComponent().updateSync();
          return regionCount(element) > 0;
        },
        () => `an underlined region (${renderState(element, mainModule, editor, asked)})`,
      );

      const event = mouseEvent("mousedown", editor, [0, 2]);
      element.dispatchEvent(event);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(calls, []);
      assert.equal(event.defaultPrevented, false);
    });
  });

  describe("hyperclick:confirm-cursor", () => {
    it("follows the symbol under the cursor", async () => {
      register();
      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await conditionPromise(() => calls.length === 1);
      assert.deepEqual(calls, ["alpha"]);
    });

    it("does nothing when no provider claims the word", async () => {
      register();
      editor.setCursorBufferPosition([1, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(calls, []);
    });
  });

  describe("provider selection", () => {
    it("prefers the highest priority provider", async () => {
      const low = {
        priority: 1,
        providerName: "low",
        getSuggestionForWord: (anEditor, text, range) => ({
          range,
          callback: () => calls.push("low"),
        }),
      };
      const high = {
        priority: 5,
        providerName: "high",
        getSuggestionForWord: (anEditor, text, range) => ({
          range,
          callback: () => calls.push("high"),
        }),
      };
      register(low);
      register(high);

      editor.setCursorBufferPosition([1, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await conditionPromise(() => calls.length === 1);
      assert.deepEqual(calls, ["high"]);
    });

    it("falls through to the next provider when one declines", async () => {
      const declining = {
        priority: 5,
        providerName: "declining",
        getSuggestionForWord: () => undefined,
      };
      register(declining);
      register();

      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await conditionPromise(() => calls.length === 1);
      assert.deepEqual(calls, ["alpha"]);
    });

    it("keeps asking after a provider throws", async (t) => {
      const throwing = {
        priority: 5,
        providerName: "throwing",
        getSuggestionForWord() {
          throw new Error("boom");
        },
      };
      t.mock.method(console, "error", () => {});
      register(throwing);
      register();

      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await conditionPromise(() => calls.length === 1);
      assert.ok(console.error.mock.callCount() > 0);
    });

    it("stops asking a provider once its subscription is disposed", async () => {
      const disposable = register();
      disposable.dispose();

      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(calls, []);
    });

    it("accepts an array of providers from one package", async () => {
      mainModule.consumeHyperclick([
        { priority: 1, getSuggestionForWord: () => undefined },
        provider,
      ]);
      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await conditionPromise(() => calls.length === 1);
    });

    it("skips a provider whose disableForSelector matches the scope", async () => {
      await lumine.packages.activatePackage("language-javascript");
      const jsEditor = await lumine.workspace.open("sample.js");
      jsEditor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      jsEditor.setText("// alpha beta\n");
      const languageMode = jsEditor.getBuffer().getLanguageMode();
      if (languageMode.ready) await languageMode.ready;
      attachEditor(jsEditor);

      const commentProvider = {
        priority: 1,
        providerName: "comment-shy",
        disableForSelector: ".comment",
        getSuggestionForWord: (anEditor, text, range) => ({
          range,
          callback: () => calls.push(text),
        }),
      };
      register(commentProvider);

      jsEditor.setCursorBufferPosition([0, 4]);
      lumine.commands.dispatch(lumine.views.getView(jsEditor), "hyperclick:confirm-cursor");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(calls, []);
    });
  });

  describe("provider removal", () => {
    it("retires resolved callbacks across None and resumes with a fresh lookup", async () => {
      register();
      const grammar = editor.getGrammar();
      const controller = mainModule.editors.get(editor);
      const old = await controller.lookup(new Range([0, 0], [0, 5]));
      editor.setGrammar(lumine.grammars.nullGrammar);
      assert.deepEqual(controller.markers, []);
      assert.equal(await controller.confirm(old), false);
      editor.setGrammar(grammar);
      assert.equal(await controller.confirm(old), false);
      const fresh = await controller.lookup(new Range([0, 0], [0, 5]));
      assert.equal(await controller.confirm(fresh), true);
      assert.deepEqual(calls, ["alpha"]);
    });

    it("clears displayed links immediately and refuses their cached callbacks", async () => {
      const subscription = register();
      const controller = mainModule.editors.get(editor);
      const suggestion = await controller.lookup(new Range([0, 0], [0, 5]));
      assert.equal(controller.suggestion, suggestion);
      assert.equal(controller.markers.length, 1);
      assert.equal(element.classList.contains("hyperclick"), true);

      subscription.dispose();

      assert.equal(controller.suggestion, null);
      assert.deepEqual(controller.markers, []);
      assert.equal(element.classList.contains("hyperclick"), false);
      assert.equal(await controller.confirm(suggestion), false);
      assert.deepEqual(calls, []);
    });

    it("preserves a displayed link when a different registration is removed", async () => {
      const unrelated = register({ getSuggestionForWord: () => undefined });
      register();
      const controller = mainModule.editors.get(editor);
      const suggestion = await controller.lookup(new Range([0, 0], [0, 5]));

      unrelated.dispose();

      assert.equal(controller.suggestion, suggestion);
      assert.equal(controller.markers.length, 1);
      assert.equal(element.classList.contains("hyperclick"), true);
    });

    it("does not display an answer removed before the controller receives it", async (t) => {
      const subscription = register();
      const controller = mainModule.editors.get(editor);
      const getSuggestion = controller.registry.getSuggestion.bind(controller.registry);
      t.mock.method(controller.registry, "getSuggestion", async (...args) => {
        const suggestion = await getSuggestion(...args);
        subscription.dispose();
        return suggestion;
      });

      assert.equal(await controller.lookup(new Range([0, 0], [0, 5])), null);
      assert.equal(controller.suggestion, null);
      assert.deepEqual(controller.markers, []);
    });

    it("does not revive a cached callback when the same provider is registered again", async () => {
      const subscription = register();
      const controller = mainModule.editors.get(editor);
      const oldSuggestion = await controller.lookup(new Range([0, 0], [0, 5]));

      subscription.dispose();
      register();

      assert.equal(await controller.confirm(oldSuggestion), false);
      const newSuggestion = await controller.lookup(new Range([0, 0], [0, 5]));
      assert.equal(await controller.confirm(newSuggestion), true);
      assert.deepEqual(calls, ["alpha"]);
    });

    for (const source of ["mouse", "keyboard"]) {
      it(`discards an unregistered provider's delayed ${source} answer`, async () => {
        let release;
        provider.getSuggestionForWord = (anEditor, text, range) =>
          new Promise((resolve) => {
            release = () => resolve({ range, callback: () => calls.push(text) });
          });
        const subscription = register();
        const controller = mainModule.editors.get(editor);
        editor.setCursorBufferPosition([0, 2]);
        const following =
          source === "mouse"
            ? controller.didMouseDown(mouseEvent("mousedown", editor, [0, 2], { altKey: true }))
            : controller.confirmCursor();
        assert.equal(typeof release, "function");

        subscription.dispose();
        release();

        const result = await following;
        if (source === "keyboard") assert.equal(result, false);
        assert.deepEqual(calls, []);
        assert.equal(controller.suggestion, null);
      });
    }
  });

  describe("callback failures", () => {
    for (const source of ["mouse", "keyboard"]) {
      for (const failure of ["throw", "rejection"]) {
        it(`logs a ${failure} from a ${source} callback with its provider's name`, async (t) => {
          const error = new Error("could not follow alpha");
          const callback = t.mock.fn(() => {
            if (failure === "throw") throw error;
            return Promise.reject(error);
          });
          provider.getSuggestionForWord = (anEditor, text, range) => ({ range, callback });
          register();
          t.mock.method(console, "error", () => {});
          const controller = mainModule.editors.get(editor);
          editor.setCursorBufferPosition([0, 2]);

          if (source === "mouse") {
            await controller.didMouseDown(
              mouseEvent("mousedown", editor, [0, 2], { altKey: true }),
            );
          } else {
            assert.equal(await controller.confirmCursor(), true);
          }

          assert.equal(callback.mock.callCount(), 1);
          assert.deepEqual(globalThis.callArgs(console.error), [
            ["hyperclick provider stub failed to follow its suggestion:", error],
          ]);
        });
      }
    }
  });

  describe("suggestion ranges", () => {
    it("treats a document link's coordinate pair as one clickable range", async () => {
      register({
        getSuggestionForWord() {
          return {
            range: [
              [0, 0],
              [0, 10],
            ],
            callback: () => calls.push("document link"),
          };
        },
      });
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { altKey: true }));
      await flushMicrotasks();
      element.getComponent().updateSync();
      const controller = mainModule.editors.get(editor);
      assert.equal(controller.markers.length, 1);
      assert.equal(regionCount(element), 1);
      assert.ok(
        controller.markers[0].getBufferRange().isEqual([
          [0, 0],
          [0, 10],
        ]),
      );
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 5], { altKey: true }));
      element.dispatchEvent(mouseEvent("mousedown", editor, [0, 7], { altKey: true }));
      await flushMicrotasks();
      assert.deepEqual(calls, ["document link"]);
    });

    it("underlines every range of a multi-range suggestion", async () => {
      register({
        priority: 1,
        providerName: "multi",
        getSuggestionForWord: () => ({
          range: [
            new Range(new Point(0, 0), new Point(0, 5)),
            new Range(new Point(1, 0), new Point(1, 5)),
          ],
          callback: () => calls.push("multi"),
        }),
      });

      const hover = hoverAt(element, editor, [0, 2]);
      await conditionPromise(
        () => {
          hover();
          element.getComponent().updateSync();
          return regionCount(element) >= 2;
        },
        () => `two underlined regions (${renderState(element, mainModule, editor, asked)})`,
      );
      assert.equal(regionCount(element), 2);
    });
  });
});
