const { Point, Range } = require("lumine");

// A workspace-hosted editor in a headless spec believes it is invisible, so the
// component bails out of updating and nothing ever renders. Build the editor
// standalone, give its element a size, and attach it.
function attachEditor(editor) {
  const element = lumine.views.getView(editor);
  element.style.height = "300px";
  element.style.width = "600px";
  jasmine.attachToDOM(element);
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
  expect(`${landed.row},${landed.column}`).toBe(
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
    jasmine.useRealClock();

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
      expect(mainModule.editors.has(editor)).toBe(true);
      editor.setText(("alpha beta gamma ".repeat(12) + "\n").repeat(2000));
      editor.setSoftWrapped(true);
      editor.setCursorBufferPosition([1500, 0], { autoscroll: false });
      const component = element.getComponent();
      component.updateSync();
      element.style.display = "none";
      component.didHide();
      try {
        editor.update({ softWrapMaxColumn: 40 });
        expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);

        editor.getBuffer().insert([1, 0], "prefix\n");

        expect(editor.getCursorBufferPosition()).toEqual([1501, 0]);
        expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);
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

      expect(pack.mainActivated).toBe(true);
      expect(pack.mainModule.editors.has(editor)).toBe(true);
      // Service consumption is wired only once activation completes without
      // throwing, so a broken `activate` leaves every provider unregistered.
      expect(typeof pack.mainModule.consumeHyperclick).toBe("function");
      expect(pack.mainModule.registry).not.toBeUndefined();
    });

    it("stops watching an editor once it is destroyed", async () => {
      expect(mainModule.editors.has(editor)).toBe(true);
      editor.destroy();
      expect(mainModule.editors.has(editor)).toBe(false);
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

      expect(mainModule.editors.has(fragment)).toBe(true);
      expect(mainModule.editors.has(viewer)).toBe(true);
      expect(mainModule.editors.has(hidden)).toBe(false);
      expect(mainModule.editors.has(mini)).toBe(false);

      viewerRegistration.dispose();
      expect(mainModule.editors.has(viewer)).toBe(false);
      fragmentRegistration.dispose();
      miniRegistration.dispose();
      fragment.destroy();
      viewer.destroy();
      hidden.destroy();
      mini.destroy();
    });
  });

  describe("when Alt changes under a stationary pointer", () => {
    async function pressModifier(options = { key: "Alt", altKey: true }) {
      dispatchKey("keydown", options);
      await flushMicrotasks();
      element.getComponent().updateSync();
    }

    it("shows the link and pointer cursor without another mousemove", async () => {
      lumine.config.set("hyperclick.hoverDelay", 60000);
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      expect(asked).toEqual([]);
      expect(element.classList.contains("hyperclick")).toBe(false);

      await pressModifier();

      expect(asked).toEqual(["alpha"]);
      expect(regionCount(element)).toBe(1);
      expect(element.classList.contains("hyperclick")).toBe(true);
      expect(getComputedStyle(element.querySelector(".scroll-view")).cursor).toBe("pointer");
    });

    it("starts a scheduled mouse hover immediately when Alt is pressed", async () => {
      lumine.config.set("hyperclick.hoverDelay", 60000);
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { altKey: true }));
      const controller = mainModule.editors.get(editor);
      expect(asked).toEqual([]);
      expect(controller.hoverTimer).not.toBeNull();

      await pressModifier();

      expect(asked).toEqual(["alpha"]);
      expect(controller.hoverTimer).toBeNull();
      expect(regionCount(element)).toBe(1);
    });

    it("restores the link when Alt is released and pressed again", async () => {
      lumine.config.set("hyperclick.hoverDelay", 60000);
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await pressModifier();

      dispatchKey("keyup", { key: "Alt" });
      element.getComponent().updateSync();
      expect(regionCount(element)).toBe(0);
      expect(element.classList.contains("hyperclick")).toBe(false);
      expect(getComputedStyle(element.querySelector(".scroll-view")).cursor).not.toBe("pointer");

      await pressModifier();

      expect(asked).toEqual(["alpha", "alpha"]);
      expect(regionCount(element)).toBe(1);
    });

    it("uses Alt even when the old modifier setting contains Ctrl", async () => {
      lumine.config.set("hyperclick.modifier", "ctrl");
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await pressModifier({ key: "Control", ctrlKey: true });
      await pressModifier({ key: "Meta", metaKey: true });
      expect(asked).toEqual([]);
      expect(regionCount(element)).toBe(0);
      expect(element.classList.contains("hyperclick")).toBe(false);

      await pressModifier();
      expect(asked).toEqual(["alpha"]);
      expect(regionCount(element)).toBe(1);
    });

    it("leaves an unclaimed word alone", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 7]));
      await pressModifier();

      expect(asked).toEqual(["beta"]);
      expect(regionCount(element)).toBe(0);
      expect(element.classList.contains("hyperclick")).toBe(false);
    });

    it("does nothing before the pointer enters the editor", async () => {
      register();
      await pressModifier();

      expect(asked).toEqual([]);
      expect(element.classList.contains("hyperclick")).toBe(false);
    });

    for (const eventName of ["mouseleave", "blur"]) {
      it(`forgets the pointer after ${eventName}`, async () => {
        register();
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
        await pressModifier();
        expect(regionCount(element)).toBe(1);
        const target = eventName === "blur" ? window : element;
        target.dispatchEvent(new Event(eventName));
        element.getComponent().updateSync();
        expect(regionCount(element)).toBe(0);
        await pressModifier();

        expect(asked).toEqual(["alpha"]);
        expect(element.classList.contains("hyperclick")).toBe(false);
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

      expect(asked).toEqual(["alpha"]);
      expect(regionCount(element)).toBe(1);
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
        expect(typeof release).toBe("function");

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
        expect(request.signal.aborted).toBe(true);
        release();
        await flushMicrotasks();
        if (cancellation !== "destroy") element.getComponent().updateSync();

        expect(regionCount(element)).toBe(0);
        expect(element.classList.contains("hyperclick")).toBe(false);
        expect(calls).toEqual([]);
      });
    }

    describe("when the document keymap handler stops propagation", () => {
      let stopAtDocument, bodyObserver, windowObserver;

      beforeEach(() => {
        stopAtDocument = (event) => event.stopImmediatePropagation();
        bodyObserver = jasmine.createSpy("body observer");
        windowObserver = jasmine.createSpy("window bubble observer");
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
        expect(regionCount(element)).toBe(1);
        expect(getComputedStyle(element.querySelector(".scroll-view")).cursor).toBe("pointer");
        dispatchKey("keyup", { key: "Alt" });
        element.getComponent().updateSync();
        expect(regionCount(element)).toBe(0);
        expect(getComputedStyle(element.querySelector(".scroll-view")).cursor).not.toBe("pointer");
        await pressModifier();
        expect(regionCount(element)).toBe(1);
        expect(asked).toEqual(["alpha", "alpha"]);

        await pressModifier({ key: "Control", ctrlKey: true });
        await pressModifier({ key: "Meta", metaKey: true });
        expect(regionCount(element)).toBe(0);
        expect(asked).toEqual(["alpha", "alpha"]);
        expect(bodyObserver).toHaveBeenCalledTimes(5);
        expect(windowObserver).not.toHaveBeenCalled();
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
        expect(request.signal.aborted).toBe(true);
        release();
        await flushMicrotasks();
        element.getComponent().updateSync();

        expect(regionCount(element)).toBe(0);
        expect(element.classList.contains("hyperclick")).toBe(false);
        expect(bodyObserver).toHaveBeenCalledTimes(2);
        expect(windowObserver).not.toHaveBeenCalled();
      });
    });
  });

  describe("when the pointer moves with the modifier held", () => {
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
      expect(element.classList.contains("hyperclick")).toBe(true);
    });

    it("leaves a word no provider claims alone", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 7], { altKey: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      element.getComponent().updateSync();
      expect(regionCount(element)).toBe(0);
      expect(element.classList.contains("hyperclick")).toBe(false);
    });

    it("does nothing without the modifier", async () => {
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2]));
      await new Promise((resolve) => setTimeout(resolve, 50));
      element.getComponent().updateSync();
      expect(regionCount(element)).toBe(0);
    });

    for (const key of ["ctrlKey", "metaKey"]) {
      it(`ignores mouse movement with only ${key}`, async () => {
        register();
        element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { [key]: true }));
        await flushMicrotasks();
        element.getComponent().updateSync();

        expect(asked).toEqual([]);
        expect(regionCount(element)).toBe(0);
        expect(element.classList.contains("hyperclick")).toBe(false);
        expect(getComputedStyle(element.querySelector(".scroll-view")).cursor).not.toBe("pointer");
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
        expect(regionCount(element)).toBe(1);
        expect(mainModule.editors.get(editor).suggestion.wordRange).toEqual(
          new Range([0, word === "alpha" ? 0 : 6], [0, word === "alpha" ? 5 : 10]),
        );
      }
      expect(asked).toEqual(["alpha", "beta"]);

      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 5], { altKey: true }));
      element.getComponent().updateSync();
      expect(regionCount(element)).toBe(0);
      expect(element.classList.contains("hyperclick")).toBe(false);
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
      expect(request.signal.aborted).toBe(true);
      release();
      await flushMicrotasks();
      element.getComponent().updateSync();

      expect(regionCount(element)).toBe(0);
      expect(element.classList.contains("hyperclick")).toBe(false);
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
      expect(regionCount(element)).toBe(0);
      expect(element.classList.contains("hyperclick")).toBe(false);
    });

    it("asks a provider once while the pointer stays inside one word", async () => {
      spyOn(provider, "getSuggestionForWord").and.callThrough();
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 1], { altKey: true }));
      await conditionPromise(() => provider.getSuggestionForWord.calls.count() === 1);
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 3], { altKey: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(provider.getSuggestionForWord.calls.count()).toBe(1);
    });
  });

  describe("when a claimed word is clicked with the modifier held", () => {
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

      expect(calls).toEqual(["alpha"]);
      expect(event.defaultPrevented).toBe(true);
      expect(editor.getCursorBufferPosition().isEqual([1, 0])).toBe(true);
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
      expect(event.defaultPrevented).toBe(true);
    });

    it("cancels the pending hover timer before resolving a click", async () => {
      lumine.config.set("hyperclick.hoverDelay", 60000);
      register();
      element.dispatchEvent(mouseEvent("mousemove", editor, [0, 2], { altKey: true }));
      const controller = mainModule.editors.get(editor);
      expect(controller.hoverTimer).not.toBeNull();

      const event = mouseEvent("mousedown", editor, [0, 2], { altKey: true });
      element.dispatchEvent(event);
      await flushMicrotasks();

      expect(asked).toEqual(["alpha"]);
      expect(calls).toEqual(["alpha"]);
      expect(controller.hoverTimer).toBeNull();
      expect(event.defaultPrevented).toBe(true);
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

      expect(calls).toEqual([]);
      expect(element.classList.contains("hyperclick")).toBe(false);
    });

    for (const options of [{}, { ctrlKey: true }, { metaKey: true }, { altKey: true, button: 2 }]) {
      it(`leaves a non-Alt-left click alone (${JSON.stringify(options)})`, async () => {
        register();
        const event = mouseEvent("mousedown", editor, [0, 2], options);
        element.dispatchEvent(event);
        await flushMicrotasks();

        expect(asked).toEqual([]);
        expect(calls).toEqual([]);
        expect(event.defaultPrevented).toBe(false);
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
      expect(calls).toEqual([]);
      expect(event.defaultPrevented).toBe(false);
    });
  });

  describe("hyperclick:confirm-cursor", () => {
    it("follows the symbol under the cursor", async () => {
      register();
      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await conditionPromise(() => calls.length === 1);
      expect(calls).toEqual(["alpha"]);
    });

    it("does nothing when no provider claims the word", async () => {
      register();
      editor.setCursorBufferPosition([1, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toEqual([]);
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
      expect(calls).toEqual(["high"]);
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
      expect(calls).toEqual(["alpha"]);
    });

    it("keeps asking after a provider throws", async () => {
      const throwing = {
        priority: 5,
        providerName: "throwing",
        getSuggestionForWord() {
          throw new Error("boom");
        },
      };
      spyOn(console, "error");
      register(throwing);
      register();

      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await conditionPromise(() => calls.length === 1);
      expect(console.error).toHaveBeenCalled();
    });

    it("stops asking a provider once its subscription is disposed", async () => {
      const disposable = register();
      disposable.dispose();

      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(element, "hyperclick:confirm-cursor");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toEqual([]);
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
      expect(calls).toEqual([]);
    });
  });

  describe("provider removal", () => {
    it("retires resolved callbacks across None and resumes with a fresh lookup", async () => {
      register();
      const grammar = editor.getGrammar();
      const controller = mainModule.editors.get(editor);
      const old = await controller.lookup(new Range([0, 0], [0, 5]));
      editor.setGrammar(lumine.grammars.nullGrammar);
      expect(controller.markers).toEqual([]);
      expect(await controller.confirm(old)).toBeFalse();
      editor.setGrammar(grammar);
      expect(await controller.confirm(old)).toBeFalse();
      const fresh = await controller.lookup(new Range([0, 0], [0, 5]));
      expect(await controller.confirm(fresh)).toBeTrue();
      expect(calls).toEqual(["alpha"]);
    });

    it("clears displayed links immediately and refuses their cached callbacks", async () => {
      const subscription = register();
      const controller = mainModule.editors.get(editor);
      const suggestion = await controller.lookup(new Range([0, 0], [0, 5]));
      expect(controller.suggestion).toBe(suggestion);
      expect(controller.markers.length).toBe(1);
      expect(element.classList.contains("hyperclick")).toBe(true);

      subscription.dispose();

      expect(controller.suggestion).toBeNull();
      expect(controller.markers).toEqual([]);
      expect(element.classList.contains("hyperclick")).toBe(false);
      expect(await controller.confirm(suggestion)).toBe(false);
      expect(calls).toEqual([]);
    });

    it("preserves a displayed link when a different registration is removed", async () => {
      const unrelated = register({ getSuggestionForWord: () => undefined });
      register();
      const controller = mainModule.editors.get(editor);
      const suggestion = await controller.lookup(new Range([0, 0], [0, 5]));

      unrelated.dispose();

      expect(controller.suggestion).toBe(suggestion);
      expect(controller.markers.length).toBe(1);
      expect(element.classList.contains("hyperclick")).toBe(true);
    });

    it("does not display an answer removed before the controller receives it", async () => {
      const subscription = register();
      const controller = mainModule.editors.get(editor);
      const getSuggestion = controller.registry.getSuggestion.bind(controller.registry);
      spyOn(controller.registry, "getSuggestion").and.callFake(async (...args) => {
        const suggestion = await getSuggestion(...args);
        subscription.dispose();
        return suggestion;
      });

      expect(await controller.lookup(new Range([0, 0], [0, 5]))).toBeNull();
      expect(controller.suggestion).toBeNull();
      expect(controller.markers).toEqual([]);
    });

    it("does not revive a cached callback when the same provider is registered again", async () => {
      const subscription = register();
      const controller = mainModule.editors.get(editor);
      const oldSuggestion = await controller.lookup(new Range([0, 0], [0, 5]));

      subscription.dispose();
      register();

      expect(await controller.confirm(oldSuggestion)).toBe(false);
      const newSuggestion = await controller.lookup(new Range([0, 0], [0, 5]));
      expect(await controller.confirm(newSuggestion)).toBe(true);
      expect(calls).toEqual(["alpha"]);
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
        expect(release).toEqual(jasmine.any(Function));

        subscription.dispose();
        release();

        const result = await following;
        if (source === "keyboard") expect(result).toBe(false);
        expect(calls).toEqual([]);
        expect(controller.suggestion).toBeNull();
      });
    }
  });

  describe("callback failures", () => {
    for (const source of ["mouse", "keyboard"]) {
      for (const failure of ["throw", "rejection"]) {
        it(`logs a ${failure} from a ${source} callback with its provider's name`, async () => {
          const error = new Error("could not follow alpha");
          const callback = jasmine.createSpy("failed callback").and.callFake(() => {
            if (failure === "throw") throw error;
            return Promise.reject(error);
          });
          provider.getSuggestionForWord = (anEditor, text, range) => ({ range, callback });
          register();
          spyOn(console, "error");
          const controller = mainModule.editors.get(editor);
          editor.setCursorBufferPosition([0, 2]);

          if (source === "mouse") {
            await controller.didMouseDown(
              mouseEvent("mousedown", editor, [0, 2], { altKey: true }),
            );
          } else {
            expect(await controller.confirmCursor()).toBe(true);
          }

          expect(callback).toHaveBeenCalledTimes(1);
          expect(console.error).toHaveBeenCalledOnceWith(
            "hyperclick provider stub failed to follow its suggestion:",
            error,
          );
        });
      }
    }
  });

  describe("suggestion ranges", () => {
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
      expect(regionCount(element)).toBe(2);
    });
  });
});
