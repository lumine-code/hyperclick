const { CompositeDisposable, Disposable } = require("lumine");
const { modifierHeld, modifierPressed, mouseActivation, hoverDelay } = require("./gesture");

// Rendered output has DOM locations rather than buffer ranges. The same
// consumer owns its gestures, so a producer never installs a second link policy.
class HyperclickElement {
  constructor(element, registry, { onClaimElement } = {}) {
    this.element = element;
    this.registry = registry;
    this.onClaimElement = onClaimElement;
    this.suggestion = null;
    this.pointerPosition = null;
    this.pendingElement = null;
    this.request = null;
    this.hoverTimer = null;
    this.destroyed = false;
    this.mouseGesture = null;
    this.editorGestures = new Set();
    this.disposables = new CompositeDisposable();
    this.listen(element, "mousemove", (event) => this.didMouseMove(event));
    this.listen(element, "mouseleave", () => {
      this.pointerPosition = null;
      this.clear();
    });
    this.listen(element, "mousedown", (event) => this.didMouseDown(event), true);
    // Following on mousedown must not also activate a producer button or copy
    // the output via an ancestor's click handler.
    this.listen(
      element,
      "click",
      (event) => {
        const claimed = this.mouseGesture?.contains(event.target);
        this.mouseGesture = null;
        if (claimed || (mouseActivation(event) && this.registry.elementTarget(event.target))) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      true,
    );
    const window = element.ownerDocument.defaultView;
    // Capture before the document keymap handler. DOM targets can claim a
    // gesture first, including links inside an embedded editor.
    const keyboard = (event) => {
      this.didChangeModifier(event);
      if (!this.editorGestures.size) return;
      for (const editor of [...this.editorGestures]) {
        if (!this.editorGestures.has(editor)) continue;
        if (event.key !== "Alt" && !editor.suggestion && !editor.pendingRange) continue;
        if (editor.element.ownerDocument === element.ownerDocument) editor.didChangeModifier(event);
      }
    };
    this.listen(window, "keydown", keyboard, true);
    this.listen(window, "keyup", keyboard, true);
    this.listen(window, "blur", () => {
      this.pointerPosition = null;
      this.clear();
      this.releaseEditors();
    });
    this.listen(
      element,
      "scroll",
      (event) => {
        const target = this.suggestion?.element ?? this.pendingElement;
        if (target && event.target.contains(target)) this.clear();
      },
      true,
    );
    this.disposables.add(
      registry.onDidRemoveProvider((registration) => {
        if (this.suggestion?.registration === registration) this.clear();
      }),
    );
    this.observer = new MutationObserver((records) => this.didMutate(records));
  }

  // Watch text only inside the current link. Watching direct children along
  // the path to the workspace also catches an ancestor being removed or moved.
  observeTarget(target) {
    this.observer.observe(target, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-hyperclick-revision", "data-hyperclick-boundary"],
    });
    for (
      let node = target;
      node !== this.element && node.parentElement;
      node = node.parentElement
    ) {
      this.observer.observe(node.parentElement, { childList: true });
    }
  }

  listen(target, name, handler, capture = false) {
    target.addEventListener(name, handler, capture);
    this.disposables.add(new Disposable(() => target.removeEventListener(name, handler, capture)));
  }

  didMutate(records) {
    const target = this.suggestion?.element || this.pendingElement;
    if (!target) return;
    if (!target.isConnected || !this.element.contains(target)) return this.clear();
    for (const record of records) {
      if (target.contains(record.target)) return this.clear();
      for (const removed of record.removedNodes) {
        if (removed.contains(target)) return this.clear();
      }
    }
  }

  pointedElement() {
    if (!this.pointerPosition) return null;
    const { clientX, clientY } = this.pointerPosition;
    const pointed = this.element.ownerDocument.elementFromPoint(clientX, clientY);
    return pointed && this.element.contains(pointed) ? pointed : null;
  }

  didChangeModifier(event) {
    if (event.type === "keydown" && event.key === "Enter" && !event.repeat) {
      const focused = this.registry.elementTarget(event.target);
      if (
        focused &&
        this.element.contains(focused) &&
        focused.contains(this.element.ownerDocument.activeElement)
      ) {
        event.preventDefault();
        event.stopPropagation();
        void this.follow(focused);
        return;
      }
    }
    if (!modifierHeld(event)) {
      this.clear();
      return;
    }
    if (this.pointerPosition && modifierPressed(event) && this.registry.elementProviders.length)
      this.updateHover(this.pointedElement(), true);
  }

  didMouseMove(event) {
    this.pointerPosition = { clientX: event.clientX, clientY: event.clientY };
    if (!modifierHeld(event)) {
      this.clear();
      return;
    }
    if (event.buttons || !this.registry.elementProviders.length) return;
    this.updateHover(event.target);
  }

  updateHover(target, immediate = false) {
    const element = this.registry.elementTarget(target);
    if (!element || !this.element.contains(element)) {
      this.clear();
      return;
    }
    if (this.matchesSuggestion(element)) return;
    if (this.pendingElement === element && !(immediate && this.hoverTimer !== null)) return;
    this.onClaimElement?.(element);
    this.clear();
    const delay = immediate ? 0 : hoverDelay();
    if (delay <= 0) {
      void this.lookup(element, true);
      return;
    }
    this.pendingElement = element;
    this.observeTarget(element);
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = null;
      void this.lookup(element, true);
    }, delay);
  }

  lookup(element, decorate) {
    if (!decorate && this.request?.decorate && this.pendingElement === element) {
      this.request.decorate = false;
      return this.request.promise;
    }
    if (this.pendingElement !== element || this.request || this.hoverTimer !== null) {
      this.clear();
      this.pendingElement = element;
      this.observeTarget(element);
    }
    const request = { controller: new AbortController(), decorate };
    this.request = request;
    request.promise = this.resolveLookup(element, request);
    return request.promise;
  }

  async resolveLookup(element, request) {
    const suggestion = await this.registry.getElementSuggestion(element, request.controller.signal);
    if (this.request !== request) return null;
    this.didMutate(this.observer.takeRecords());
    if (this.request !== request) return null;
    this.request = null;
    this.pendingElement = null;
    if (!this.isCurrent(suggestion)) {
      this.observer.disconnect();
      return null;
    }
    if (request.decorate) {
      // A fallback provider may match an ancestor of the original target.
      this.suggestion = { ...suggestion, target: element };
      if (suggestion.element !== element) {
        this.observer.disconnect();
        this.observeTarget(suggestion.element);
      }
      suggestion.element.classList.add("hyperclick-dom-link");
    } else this.observer.disconnect();
    return suggestion;
  }

  matchesSuggestion(element) {
    const suggestion = this.suggestion;
    return (
      (suggestion?.target === element || suggestion?.element === element) &&
      this.isCurrent(suggestion)
    );
  }

  isCurrent(suggestion) {
    if (
      this.destroyed ||
      !suggestion?.element?.isConnected ||
      !this.element.contains(suggestion.element) ||
      !this.registry.isRegistered(suggestion.registration)
    )
      return false;
    try {
      return !suggestion.isCurrent || suggestion.isCurrent();
    } catch {
      return false;
    }
  }

  async follow(element) {
    // A producer can reuse a row and dispatch a click in the same task,
    // before the mutation observer callback has run.
    if (this.suggestion || this.pendingElement) this.didMutate(this.observer.takeRecords());
    let suggestion;
    if (this.matchesSuggestion(element)) {
      suggestion = this.suggestion;
      this.clear();
    } else {
      suggestion = await this.lookup(element, false);
      if (!this.isCurrent(suggestion)) return false;
    }
    try {
      await suggestion.callback();
      return true;
    } catch (error) {
      console.error(
        `hyperclick provider ${suggestion.provider.providerName ?? "(unnamed)"} failed to follow its suggestion:`,
        error,
      );
      return false;
    }
  }

  didMouseDown(event) {
    this.mouseGesture = null;
    if (!mouseActivation(event)) return;
    const element = this.registry.elementTarget(event.target);
    if (!element || !this.element.contains(element)) return;
    this.mouseGesture = element;
    this.onClaimElement?.(element);
    event.preventDefault();
    event.stopPropagation();
    void this.follow(element);
  }

  clear() {
    if (!this.pendingElement && !this.suggestion) return;
    this.observer.disconnect();
    if (this.hoverTimer !== null) clearTimeout(this.hoverTimer);
    this.hoverTimer = null;
    const request = this.request;
    this.request = null;
    this.pendingElement = null;
    this.suggestion?.element?.classList.remove("hyperclick-dom-link");
    this.suggestion = null;
    request?.controller.abort();
  }

  releaseEditors() {
    for (const editor of [...this.editorGestures]) {
      if (this.editorGestures.has(editor)) editor.didLeave();
    }
  }

  destroy() {
    this.destroyed = true;
    this.releaseEditors();
    this.clear();
    this.pointerPosition = null;
    this.mouseGesture = null;
    this.observer.disconnect();
    this.disposables.dispose();
  }
}

module.exports = HyperclickElement;
