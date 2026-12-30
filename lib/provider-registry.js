const { Disposable, Emitter, Range, SourceRequest, waitWithSignal } = require("lumine");

// IDE document links use [[row, column], [row, column]]. Distinguish that
// single range from a provider returning several ranges for one link.
function normalizeRanges(value) {
  if (!Array.isArray(value)) return Range.fromObject(value);
  const first = value[0];
  if (typeof first?.[0] === "number" || typeof first?.row === "number") {
    return Range.fromObject(value);
  }
  return value.map((part) => Range.fromObject(part));
}

// Keeps the registered providers in priority order and asks them, best first,
// who wants to claim a word.
class ProviderRegistry {
  constructor() {
    this.registrations = [];
    this.wordProviders = [];
    this.revision = 0;
    this.elementProviders = [];
    this.emitter = new Emitter();
    this.destroyed = false;
  }

  add(provider) {
    if (this.destroyed) return new Disposable();
    const word = typeof provider?.getSuggestionForWord === "function";
    const dom =
      typeof provider?.getSuggestionForElement === "function" &&
      typeof provider.elementSelector === "string" &&
      provider.elementSelector.trim().length > 0;
    if (!word && !dom) {
      console.warn("hyperclick ignored a provider with no valid word or element lookup:", provider);
      return new Disposable(() => {});
    }
    const registration = { provider, word, dom, controller: new AbortController() };
    this.registrations.push(registration);
    // Highest priority first; registration order breaks ties, so a provider
    // that arrives later never displaces an equal-priority incumbent.
    this.registrations.sort((a, b) => (b.provider.priority ?? 0) - (a.provider.priority ?? 0));
    this.refreshProviders();
    lumine.commands.invalidateAvailability();
    return new Disposable(() => this.remove(registration));
  }

  remove(registration) {
    const index = this.registrations.indexOf(registration);
    if (index === -1) return;
    this.registrations.splice(index, 1);
    this.refreshProviders();
    registration.controller.abort();
    this.emitter.emit("did-remove-provider", registration);
    lumine.commands.invalidateAvailability();
  }

  // Publish fresh snapshots on registration changes. A lookup can await a
  // provider without copying the list or losing its place after a removal.
  refreshProviders() {
    this.revision++;
    this.wordProviders = this.registrations.filter((entry) => entry.word);
    this.elementProviders = this.registrations.filter((entry) => entry.dom);
  }

  onDidRemoveProvider(callback) {
    return this.emitter.on("did-remove-provider", callback);
  }

  isRegistered(registration) {
    return this.registrations.includes(registration);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    const registrations = this.registrations.splice(0);
    this.refreshProviders();
    for (const { controller } of registrations) controller.abort();
    this.emitter.dispose();
  }

  get size() {
    return this.registrations.length;
  }

  signalFor(registration, signal) {
    const registrationSignal = registration.controller.signal;
    return signal ? AbortSignal.any([signal, registrationSignal]) : registrationSignal;
  }

  async ask(provider, signal, lookup) {
    if (signal.aborted) return null;
    try {
      return await waitWithSignal(lookup(), signal, () => null);
    } catch (error) {
      if (!signal.aborted) {
        console.error(`hyperclick provider ${provider.providerName ?? "(unnamed)"} failed:`, error);
      }
      return null;
    }
  }

  /**
   * Ask each provider in turn for a suggestion covering `range`. The first one
   * to answer wins — providers decline by returning nothing, which is the
   * common case and must stay cheap.
   *
   * @param   {TextEditor} editor The editor the word lives in.
   * @param   {String} text The word's text.
   * @param   {Range} range The word's buffer range.
   * @param   {AbortSignal} signal Aborted when the pointer moves on; a
   *   suggestion resolved afterwards is dropped.
   * @param   {Function} [isCurrent] The caller's captured source check.
   * @returns {Promise<Object|null>} The winning suggestion, with the provider
   *   that gave it attached as `provider`.
   */
  async getSuggestion(editor, text, range, signal, isCurrent) {
    if (editor.getGrammar() === lumine.grammars.nullGrammar) return null;
    isCurrent ??= SourceRequest.capture(editor);
    let descriptor;
    const changed = () => signal?.aborted || !isCurrent();
    for (const registration of this.wordProviders) {
      if (changed()) return null;
      if (!this.isRegistered(registration)) continue;
      const { provider } = registration;
      if (typeof provider.getSuggestionForWord !== "function") continue;
      const requestSignal = this.signalFor(registration, signal);
      if (
        provider.disableForSelector &&
        !descriptor &&
        editor.getScopeDescriptorsForBufferPositions
      ) {
        const scopes = await waitWithSignal(
          editor.getScopeDescriptorsForBufferPositions([range.start], { signal: requestSignal }),
          requestSignal,
          () => null,
        );
        if (changed()) return null;
        if (requestSignal.aborted) continue;
        if (!scopes) return null;
        descriptor = scopes[0];
      }
      if (this.isDisabledAt(provider, editor, range.start, descriptor)) continue;

      const suggestion = await this.ask(provider, requestSignal, () =>
        provider.getSuggestionForWord(editor, text, range, { signal: requestSignal }),
      );

      if (changed()) return null;
      if (!this.isRegistered(registration)) continue;
      if (!suggestion || typeof suggestion.callback !== "function") continue;
      if (!suggestion.range || suggestion.range.length === 0) continue;
      try {
        return { ...suggestion, range: normalizeRanges(suggestion.range), provider, registration };
      } catch (error) {
        console.error(
          `hyperclick provider ${provider.providerName ?? "(unnamed)"} returned an invalid range:`,
          error,
        );
      }
    }
    return null;
  }

  elementFor(target, registration) {
    const { provider } = registration;
    if (
      typeof provider.getSuggestionForElement !== "function" ||
      typeof provider.elementSelector !== "string"
    )
      return null;
    try {
      return target?.closest?.(provider.elementSelector) || null;
    } catch {
      return null;
    }
  }

  elementTarget(target) {
    for (const registration of this.elementProviders) {
      const element = this.elementFor(target, registration);
      if (element) return element;
    }
    return null;
  }

  isElementBoundary(target) {
    return Boolean(target?.closest?.("[data-hyperclick-boundary]") || this.elementTarget(target));
  }

  async getElementSuggestion(target, signal) {
    for (const registration of this.elementProviders) {
      if (signal?.aborted) return null;
      if (!this.isRegistered(registration)) continue;
      const element = this.elementFor(target, registration);
      if (!element?.isConnected) continue;
      const { provider } = registration;
      const requestSignal = this.signalFor(registration, signal);
      const suggestion = await this.ask(provider, requestSignal, () =>
        provider.getSuggestionForElement(element, { signal: requestSignal }),
      );
      if (signal?.aborted) return null;
      if (!this.isRegistered(registration) || !element.isConnected) continue;
      if (suggestion?.element !== element || typeof suggestion.callback !== "function") continue;
      if (suggestion.isCurrent !== undefined && typeof suggestion.isCurrent !== "function")
        continue;
      return { ...suggestion, provider, registration };
    }
    return null;
  }

  // A provider naming a `disableForSelector` opts out wherever the scope chain
  // matches — inside comments and strings, typically. Enforced here so every
  // provider gets the same treatment whether or not it also checks itself.
  isDisabledAt(provider, editor, position, descriptor) {
    const selector = provider.disableForSelector;
    if (!selector) return false;
    const scopeChain = (
      descriptor ?? editor.scopeDescriptorForBufferPosition(position)
    ).getScopeChain();
    try {
      return scopeChain.split(/\s+/).some((scope) => this.matchesSelector(selector, scope));
    } catch {
      return false;
    }
  }

  matchesSelector(selector, scope) {
    // Scopes arrive dot-joined (`.source.js.comment.line`); an element that
    // ends with a listed selector's tail is a match.
    return selector
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .some((part) => {
        const tail = part.split(/\s+/).pop();
        return scope === tail || scope.startsWith(`${tail}.`);
      });
  }
}

module.exports = ProviderRegistry;
