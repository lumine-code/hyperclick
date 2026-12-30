const { CompositeDisposable, Disposable, SourceRequest } = require("lumine");

const { modifierHeld, modifierPressed, mouseActivation, hoverDelay } = require("./gesture");
const { wordRangeAt, MAX_WORD_UNITS } = require("./word-range");
const { wordInterior } = require("./word-interior");

// A language server can become ready without changing the document.
const RETRY_AFTER_MS = 500;

// The editor's Range.containsPoint includes the end, which belongs to the
// next character when hit testing a link.
function covers(range, position) {
  return range.containsPoint(position) && !range.end.isEqual(position);
}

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
    this.declined = null;
    this.interior = null;
    this.request = null;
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
      if (this.hasHover) this.clear();
    };
    this.disposables.add(
      registry.onDidRemoveProvider((registration) => {
        if (this.suggestion?.registration === registration) this.clearSuggestion();
      }),
      editor.onDidChangeSelectionSet(clearHover),
      editor.onDidChange((changes) => {
        if (
          this.hasHover &&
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
      editor.getBuffer().onDidChange(clearHover),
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

  get hasHover() {
    return Boolean(this.suggestion || this.pendingRange || this.declined);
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
      if (this.hasHover) this.clear();
      return;
    }
    // Keyboard events have no pointer coordinates. Recheck the last client
    // position immediately so pressing Alt also works without moving the mouse
    // or waiting for the delay used while the pointer is travelling.
    if (this.pointerPosition && !this.scrollAnimations && modifierPressed(event))
      this.updateHover(this.pointerPosition, { immediate: true });
  }

  didMouseMove(event) {
    const entered = !this.pointerPosition;
    this.pointerPosition = { clientX: event.clientX, clientY: event.clientY };
    if (entered) this.syncWindowGesture();
    if (!modifierHeld(event)) {
      if (this.hasHover) this.clear();
      return;
    }

    if (this.registry.isElementBoundary(event.target)) return this.didLeave();
    // A held click may already be awaiting its definition. Moving the
    // pointer a pixel must neither restart that request nor cancel it.
    if (event.buttons || this.scrollAnimations) return;
    this.updateHover(event);
  }

  didLeave() {
    this.pointerPosition = null;
    this.interior = null;
    if (this.hasHover) this.clear();
    else this.syncWindowGesture();
  }

  updateHover(position, { immediate = false } = {}) {
    if (!this.registry.wordProviders.length) return;
    if (this.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const miss = this.declined;
    if (
      miss &&
      (immediate ||
        miss.revision !== this.registry.revision ||
        performance.now() >= miss.expires ||
        !miss.isCurrent())
    )
      this.declined = null;
    if (!immediate && this.insideCurrentWord(position)) return;
    const point = this.bufferPositionForEvent(position);
    if (!point) return this.clear();
    if (this.declined && covers(this.declined.range, point)) return;
    this.declined = null;
    // A provider can underline a whole URL or several ranges as one link.
    // Keep its markers and cursor even over punctuation inside that link.
    if (this.suggestion && this.containsPosition(this.suggestion, point)) return;
    const range = this.wordRangeForEvent(position, point);
    if (!range) return this.clear();
    if (range === this.pendingRange) {
      if (immediate && this.hoverTimer !== null) this.lookup(range);
      return;
    }
    if (this.suggestion?.wordRange.isEqual(range)) return;

    this.clearSuggestion();
    this.scheduleLookup(range, { immediate });
  }

  insideCurrentWord(event) {
    const range = this.pendingRange ?? this.suggestion?.wordRange ?? this.declined?.range;
    if (!range) return false;
    if (this.interior?.range !== range) {
      this.interior = { range, contains: wordInterior(this.editor, this.element, range) };
    }
    return this.interior.contains?.(event) ?? false;
  }

  async didMouseDown(event) {
    if (!mouseActivation(event) || !this.registry.wordProviders.length) return;
    if (this.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (this.registry.isElementBoundary(event.target)) return this.didLeave();

    // A click can land before the hover lookup has answered — the pointer has
    // to arrive before it can be clicked. Resolve it now rather than making
    // the user wait and click again.
    const position = this.bufferPositionForEvent(event);
    if (!position) return;
    let suggestion = this.suggestion;
    if (suggestion && !this.containsPosition(suggestion, position)) {
      this.clearSuggestion();
      suggestion = null;
    }
    if (!suggestion) {
      const range = this.wordRangeForEvent(event, position);
      if (!range) return this.clear();
      // Suppress the cursor move now: awaiting first would let the editor's
      // own handler run, and by then preventing it is too late.
      event.preventDefault();
      event.stopPropagation();
      suggestion = await this.lookup(range, { decorate: false });
      if (!suggestion) return;
    } else {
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

  get controller() {
    return this.request?.controller ?? null;
  }

  lookup(range, { decorate = true } = {}) {
    if (this.editor.getGrammar?.() === lumine.grammars.nullGrammar) return null;
    if (!decorate && this.request?.decorate && this.pendingRange.isEqual(range)) {
      this.request.decorate = false;
      return this.request.promise;
    }
    this.declined = null;
    this.cancelPending();
    const inputLength = this.editor.getBuffer().getTextLengthInRange(range);
    if (inputLength > MAX_WORD_UNITS) return null;
    const request = { controller: new AbortController(), decorate };
    this.request = request;
    this.pendingRange = range;
    this.syncWindowGesture();
    request.promise = this.resolveLookup(range, request);
    return request.promise;
  }

  async resolveLookup(range, request) {
    const { controller } = request;
    const revision = this.registry.revision;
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
      if (this.request === request) {
        this.request = null;
        this.pendingRange = null;
        this.syncWindowGesture();
      }
    }
    if (controller.signal.aborted || !isCurrent()) return null;
    if (!suggestion) {
      if (request.decorate && this.pointerPosition && revision === this.registry.revision) {
        this.declined = { range, revision, isCurrent, expires: performance.now() + RETRY_AFTER_MS };
      }
      return null;
    }
    if (!this.registry.isRegistered(suggestion.registration)) return null;

    const resolved = { ...suggestion, wordRange: range, isCurrent };
    if (request.decorate) this.show(resolved);
    return resolved;
  }

  cancelPending() {
    this.interior = null;
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    const request = this.request;
    this.request = null;
    this.pendingRange = null;
    if (!this.pointerPosition) this.syncWindowGesture();
    request?.controller.abort();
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
    const { range } = suggestion;
    return Array.isArray(range)
      ? range.some((part) => covers(part, position))
      : covers(range, position);
  }

  clear() {
    this.declined = null;
    this.interior = null;
    this.cancelPending();
    this.clearSuggestion();
  }

  clearSuggestion() {
    if (!this.suggestion) return;
    this.interior = null;
    this.suggestion = null;
    for (const marker of this.markers) marker.destroy();
    this.markers = [];
    this.element.classList.remove("hyperclick");
    this.syncWindowGesture();
  }

  bufferPositionForEvent(event) {
    // Mouse events already passed the boundary check. Only a keyboard
    // gesture needs to hit-test the saved coordinates against the live DOM.
    if (!event.target) {
      const target = this.element.ownerDocument.elementFromPoint(event.clientX, event.clientY);
      if (this.registry.isElementBoundary(target)) return null;
    }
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

  wordRangeForEvent(event, position = this.bufferPositionForEvent(event)) {
    if (!position) return null;
    if (this.pendingRange && covers(this.pendingRange, position)) return this.pendingRange;
    return wordRangeAt(this.editor, position);
  }
}

module.exports = HyperclickEditor;
