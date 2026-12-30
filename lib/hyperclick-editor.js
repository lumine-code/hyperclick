const { CompositeDisposable, Disposable, SourceRequest } = require("lumine");

const { modifierHeld, modifierPressed, mouseActivation, hoverDelay } = require("./gesture");
const { wordRangeAt } = require("./word-range");

// Tracks one editor: watches the pointer while Alt is held, asks the
// registry what the word under it means, underlines the answer, and runs it
// when clicked.
class HyperclickEditor {
  constructor(editor, registry, gesturesByDocument) {
    this.editor = editor;
    this.registry = registry;
    this.gesturesByDocument = gesturesByDocument;
    this.element = lumine.views.getView(editor);
    this.suggestion = null;
    this.markers = [];
    this.pendingRange = null;
    this.controller = null;
    this.hoverTimer = null;
    this.pointerPosition = null;
    this.scrollAnimations = 0;

    this.disposables = new CompositeDisposable();
    this.listen(this.element, "mousemove", (event) => this.didMouseMove(event));
    this.listen(this.element, "mouseleave", () => this.didLeave());
    // Capture: the editor component's own mousedown moves the cursor, and a
    // followed link must not also reposition it.
    this.listen(this.element, "mousedown", (event) => this.didMouseDown(event), true);
    this.disposables.add(
      this.element.onDidDetach(() => this.didLeave()),
      this.element.onDidChangeVisibility((visible) => {
        if (!visible) this.didLeave();
      }),
    );

    const clearHover = () => {
      if (this.suggestion || this.pendingRange) this.clear();
    };
    this.disposables.add(
      registry.onDidRemoveProvider((registration) => {
        if (this.suggestion?.registration === registration) this.clearSuggestion();
      }),
      editor.onDidChangeSelectionSet(clearHover),
      editor.onDidChange((changes) => {
        if (
          (this.suggestion || this.pendingRange) &&
          (!Array.isArray(changes) || changes.some((change) => change.origin !== "highlight"))
        ) {
          this.clear();
        }
      }),
      editor.onDidChangePath(() => this.clear()),
      editor.onDidChangeGrammar(() => {
        this.clear();
        lumine.commands.invalidateAvailability();
      }),
      editor.getBuffer().onDidChange(() => this.clear()),
      this.element.onDidChangeScrollTop(clearHover),
      this.element.onDidChangeScrollLeft(clearHover),
      this.element.onDidStartScrollAnimation(() => {
        this.scrollAnimations++;
        clearHover();
      }),
      this.element.onDidEndScrollAnimation(() => {
        this.scrollAnimations = Math.max(0, this.scrollAnimations - 1);
      }),
    );
  }

  listen(target, name, handler, capture = false) {
    target.addEventListener(name, handler, capture);
    this.disposables.add(new Disposable(() => target.removeEventListener(name, handler, capture)));
  }

  destroy() {
    this.disposables.dispose();
    this.didLeave();
  }

  // An Alt press can arrive while the pointer is stationary. A click or
  // command may also start a cancellable lookup without a preceding move.
  syncWindowGesture() {
    const gestures =
      !this.disposables.disposed && (this.pointerPosition || this.pendingRange || this.suggestion)
        ? this.gesturesByDocument.get(this.element.ownerDocument)
        : null;
    if (gestures === this.windowGestures) return;
    this.windowGestures?.delete(this);
    this.windowGestures = gestures;
    gestures?.add(this);
  }

  didChangeModifier(event) {
    if (!modifierHeld(event)) {
      if (this.suggestion || this.pendingRange) this.clear();
      return;
    }
    // Keyboard events have no pointer coordinates. Recheck the last client
    // position immediately so pressing Alt also works without moving the mouse
    // or waiting for the delay used while the pointer is travelling.
    if (this.pointerPosition && !this.scrollAnimations && modifierPressed(event))
      this.updateHover(this.pointerPosition, { immediate: true });
  }

  didMouseMove(event) {
    if (this.registry.isElementBoundary?.(event.target)) return this.didLeave();
    this.pointerPosition = { clientX: event.clientX, clientY: event.clientY };
    this.syncWindowGesture();
    if (!modifierHeld(event)) {
      this.clear();
      return;
    }

    // A held click may already be awaiting its definition. Moving the
    // pointer a pixel must neither restart that request nor cancel it.
    if (event.buttons || this.scrollAnimations) return;
    this.updateHover(this.pointerPosition);
  }

  didLeave() {
    this.pointerPosition = null;
    this.clear();
  }

  updateHover(position, { immediate = false } = {}) {
    if (this.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const range = this.wordRangeForEvent(position);
    if (!range) {
      this.clear();
      return;
    }

    // Still inside the word we already answered for, or already asking about.
    if (this.suggestion?.wordRange.isEqual(range)) return;
    if (this.pendingRange?.isEqual(range) && !(immediate && this.hoverTimer !== null)) return;

    this.clearSuggestion();
    this.scheduleLookup(range, { immediate });
  }

  async didMouseDown(event) {
    if (this.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (!mouseActivation(event)) return;
    if (this.registry.isElementBoundary?.(event.target)) return this.didLeave();

    // A click can land before the hover lookup has answered — the pointer has
    // to arrive before it can be clicked. Resolve it now rather than making
    // the user wait and click again.
    let suggestion = this.suggestion;
    if (!suggestion) {
      const range = this.wordRangeForEvent(event);
      if (!range) return;
      // Suppress the cursor move now: awaiting first would let the editor's
      // own handler run, and by then preventing it is too late.
      event.preventDefault();
      event.stopPropagation();
      suggestion = await this.lookup(range, { decorate: false });
      if (!suggestion) return;
    } else {
      const position = this.bufferPositionForEvent(event);
      if (!position || !this.containsPosition(suggestion, position)) return;
      event.preventDefault();
      event.stopPropagation();
    }

    this.clear();
    await this.confirm(suggestion);
  }

  async confirm(suggestion) {
    if (this.editor.getGrammar?.() === lumine.grammars.nullGrammar) return false;
    if (suggestion.isCurrent && !suggestion.isCurrent()) return false;
    if (!this.registry.isRegistered(suggestion.registration)) return false;
    try {
      await suggestion.callback();
    } catch (error) {
      const name = suggestion.provider?.providerName ?? "(unnamed)";
      console.error(`hyperclick provider ${name} failed to follow its suggestion:`, error);
    }
    return true;
  }

  // The keyboard path: follow whatever the cursor is sitting on.
  async confirmCursor() {
    if (this.editor.getGrammar?.() === lumine.grammars.nullGrammar) return false;
    const position = this.editor.getCursorBufferPosition();
    const range = wordRangeAt(this.editor, position);
    if (!range) return false;
    const suggestion = await this.lookup(range, { decorate: false });
    if (!suggestion) return false;
    this.clear();
    return this.confirm(suggestion);
  }

  scheduleLookup(range, { immediate = false } = {}) {
    this.cancelPending();
    this.pendingRange = range;
    const delay = immediate ? 0 : hoverDelay();
    if (delay <= 0) {
      this.lookup(range);
      return;
    }
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = null;
      this.lookup(range);
    }, delay);
  }

  async lookup(range, { decorate = true } = {}) {
    if (this.editor.getGrammar?.() === lumine.grammars.nullGrammar) return null;
    this.cancelPending();
    const inputLength = this.editor.getBuffer().getTextLengthInRange(range);
    if (inputLength > require("./word-range").MAX_WORD_UNITS) return null;
    const controller = new AbortController();
    this.controller = controller;
    this.pendingRange = range;
    this.syncWindowGesture();
    const isCurrent = SourceRequest.capture(this.editor);

    let suggestion;
    try {
      const text = this.editor.getTextInBufferRange(range);
      suggestion = await this.registry.getSuggestion(
        this.editor,
        text,
        range,
        controller.signal,
        isCurrent,
      );
    } finally {
      if (this.controller === controller) {
        this.controller = null;
        this.pendingRange = null;
        this.syncWindowGesture();
      }
    }
    if (controller.signal.aborted || !isCurrent()) return null;
    if (!suggestion || !this.registry.isRegistered(suggestion.registration)) return null;

    const resolved = { ...suggestion, wordRange: range, isCurrent };
    if (decorate) this.show(resolved);
    return resolved;
  }

  cancelPending() {
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    this.controller?.abort();
    this.controller = null;
    this.pendingRange = null;
    if (!this.pointerPosition) this.syncWindowGesture();
  }

  show(suggestion) {
    this.clearSuggestion();
    this.suggestion = suggestion;
    for (const range of this.rangesFor(suggestion)) {
      const marker = this.editor.markBufferRange(range, { invalidate: "touch" });
      this.editor.decorateMarker(marker, { type: "highlight", class: "hyperclick" });
      this.markers.push(marker);
    }
    this.element.classList.add("hyperclick");
    this.syncWindowGesture();
  }

  rangesFor(suggestion) {
    return Array.isArray(suggestion.range) ? suggestion.range : [suggestion.range];
  }

  containsPosition(suggestion, position) {
    return this.rangesFor(suggestion).some((range) => range.containsPoint(position));
  }

  clear() {
    this.cancelPending();
    this.clearSuggestion();
  }

  clearSuggestion() {
    if (this.markers.length > 0) {
      for (const marker of this.markers) marker.destroy();
      this.markers = [];
    }
    if (this.suggestion) this.suggestion = null;
    // Removing an absent class can still publish an attribute mutation on
    // every pointer move, including while dragging a selection.
    if (this.element.classList.contains("hyperclick")) this.element.classList.remove("hyperclick");
    this.syncWindowGesture();
  }

  bufferPositionForEvent(event) {
    const target =
      event.target || this.element.ownerDocument.elementFromPoint?.(event.clientX, event.clientY);
    if (this.registry.isElementBoundary?.(target)) return null;
    const component = this.element.getComponent?.() ?? this.element.component;
    if (!component) return null;
    let screenPosition;
    try {
      screenPosition = component.screenPositionForMouseEvent(event);
    } catch {
      return null;
    }
    if (!screenPosition) return null;
    return this.editor.bufferPositionForScreenPosition(screenPosition);
  }

  wordRangeForEvent(event) {
    const position = this.bufferPositionForEvent(event);
    if (!position) return null;
    return wordRangeAt(this.editor, position);
  }
}

module.exports = HyperclickEditor;
