const { Range } = require("lumine");

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("hyperclick provider registrations", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let registry, editor, range, callback, provider;

  beforeEach(() => {
    const ProviderRegistry = require("../lib/provider-registry");
    registry = new ProviderRegistry();
    editor = lumine.workspace.buildTextEditor();
    editor.setText("alpha\n");
    range = new Range([0, 0], [0, 5]);
    callback = jasmine.createSpy("follow alpha");
    provider = {
      providerName: "stub",
      getSuggestionForWord: jasmine
        .createSpy("getSuggestionForWord")
        .and.returnValue({ range, callback }),
    };
  });

  afterEach(() => {
    registry.destroy();
    editor.destroy();
  });

  function lookup() {
    return registry.getSuggestion(editor, "alpha", range);
  }

  it("does not query providers with None and resumes with a grammar", async () => {
    const grammar = editor.getGrammar();
    registry.add(provider);
    editor.setGrammar(lumine.grammars.nullGrammar);
    expect(await lookup()).toBeNull();
    expect(provider.getSuggestionForWord).not.toHaveBeenCalled();
    editor.setGrammar(grammar);
    expect(await lookup()).not.toBeNull();
    expect(provider.getSuggestionForWord).toHaveBeenCalledTimes(1);
  });

  it("discards an answer resolved after its registration was disposed", async () => {
    const answer = deferred();
    provider.getSuggestionForWord.and.returnValue(answer.promise);
    const subscription = registry.add(provider);
    const request = lookup();
    expect(provider.getSuggestionForWord).toHaveBeenCalledTimes(1);

    subscription.dispose();
    answer.resolve({ range, callback });

    expect(await request).toBeNull();
    expect(registry.size).toBe(0);
    expect(callback).not.toHaveBeenCalled();
  });

  it("asks the next provider when an awaiting registration is removed", async () => {
    const answer = deferred();
    provider.priority = 5;
    provider.getSuggestionForWord.and.returnValue(answer.promise);
    const nextCallback = jasmine.createSpy("follow with next provider");
    const nextProvider = {
      priority: 1,
      getSuggestionForWord: jasmine
        .createSpy("next provider")
        .and.returnValue({ range, callback: nextCallback }),
    };
    const subscription = registry.add(provider);
    registry.add(nextProvider);
    const request = lookup();
    const { signal } = provider.getSuggestionForWord.calls.mostRecent().args[3] ?? {};

    subscription.dispose();
    const suggestion = await request;
    answer.resolve({ range, callback });

    expect(signal?.aborted).toBeTrue();
    expect(nextProvider.getSuggestionForWord).toHaveBeenCalledTimes(1);
    expect(suggestion.provider).toBe(nextProvider);
    expect(suggestion.callback).toBe(nextCallback);
    expect(registry.isRegistered(suggestion.registration)).toBe(true);
  });

  it("advances past a removed provider while its scope lookup is pending", async () => {
    const scopes = deferred();
    const findScopes = spyOn(editor, "getScopeDescriptorsForBufferPositions").and.returnValue(
      scopes.promise,
    );
    const subscription = registry.add({
      ...provider,
      priority: 5,
      disableForSelector: ".comment",
    });
    const fallback = { ...provider };
    registry.add(fallback);
    const request = lookup();
    const { signal } = findScopes.calls.mostRecent().args[1];

    subscription.dispose();
    expect((await request).provider).toBe(fallback);
    expect(signal?.aborted).toBeTrue();
    expect(findScopes).toHaveBeenCalledTimes(1);
    expect(provider.getSuggestionForWord).toHaveBeenCalledTimes(1);
  });

  it("skips fallback lookups if the source changes while a provider is pending", async () => {
    const answer = deferred();
    provider.priority = 5;
    provider.getSuggestionForWord.and.returnValue(answer.promise);
    const subscription = registry.add(provider);
    const fallback = jasmine.createSpy("next provider").and.returnValue({ range, callback });
    registry.add({ getSuggestionForWord: fallback });
    const request = lookup();

    editor.setText("beta\n");
    subscription.dispose();
    expect(await request).toBeNull();
    expect(fallback).not.toHaveBeenCalled();
  });

  it("discards a pending answer when the language mode changes within the same grammar", async () => {
    const answer = deferred();
    provider.getSuggestionForWord.and.returnValue(answer.promise);
    registry.add(provider);
    const request = lookup();
    const grammar = editor.getGrammar();
    const mode = editor.getBuffer().getLanguageMode();

    editor.setGrammar(grammar);
    expect(editor.getGrammar()).toBe(grammar);
    expect(editor.getBuffer().getLanguageMode()).not.toBe(mode);
    answer.resolve({ range, callback });

    expect(await request).toBeNull();
  });

  it("advances to the next DOM provider while a removed provider's lookup remains pending", async () => {
    const element = document.createElement("span");
    jasmine.attachToDOM(element);
    const answer = deferred();
    const first = jasmine.createSpy("first DOM provider").and.returnValue(answer.promise);
    const next = jasmine.createSpy("next DOM provider").and.returnValue({ element, callback });
    const subscription = registry.add({
      priority: 5,
      elementSelector: "span",
      getSuggestionForElement: first,
    });
    registry.add({ elementSelector: "span", getSuggestionForElement: next });
    const request = registry.getElementSuggestion(element);
    const { signal } = first.calls.mostRecent().args[1];

    subscription.dispose();
    const suggestion = await request;
    expect(signal?.aborted).toBeTrue();
    expect(next).toHaveBeenCalledTimes(1);
    expect(suggestion.element).toBe(element);
    expect(suggestion.callback).toBe(callback);
  });

  it("keeps an old answer invalid when the same provider object is registered again", async () => {
    const answer = deferred();
    const newCallback = jasmine.createSpy("follow new registration");
    provider.getSuggestionForWord.and.returnValues(answer.promise, {
      range,
      callback: newCallback,
    });
    const oldSubscription = registry.add(provider);
    const oldRequest = lookup();

    oldSubscription.dispose();
    registry.add(provider);
    answer.resolve({ range, callback });

    expect(await oldRequest).toBeNull();
    const suggestion = await lookup();
    expect(registry.size).toBe(1);
    expect(suggestion.callback).toBe(newCallback);
    expect(registry.isRegistered(suggestion.registration)).toBe(true);
    expect(provider.getSuggestionForWord).toHaveBeenCalledTimes(2);
  });

  it("disposes exactly its own registration when a provider object is registered twice", async () => {
    const firstSubscription = registry.add(provider);
    const secondSubscription = registry.add(provider);
    const firstSuggestion = await lookup();

    secondSubscription.dispose();

    expect(registry.size).toBe(1);
    expect(registry.isRegistered(firstSuggestion.registration)).toBe(true);
    expect((await lookup()).registration).toBe(firstSuggestion.registration);

    firstSubscription.dispose();
    expect(registry.size).toBe(0);
    expect(registry.isRegistered(firstSuggestion.registration)).toBe(false);
  });

  it("notifies removal once with the registration that became invalid", async () => {
    const removed = jasmine.createSpy("removed registration");
    registry.onDidRemoveProvider(removed);
    const subscription = registry.add(provider);
    const suggestion = await lookup();

    subscription.dispose();
    subscription.dispose();

    expect(removed).toHaveBeenCalledOnceWith(suggestion.registration);
    expect(registry.isRegistered(suggestion.registration)).toBe(false);
  });

  it("stops removal notifications when their subscription is disposed", () => {
    const removed = jasmine.createSpy("removed registration");
    const observer = registry.onDidRemoveProvider(removed);
    const subscription = registry.add(provider);

    observer.dispose();
    subscription.dispose();

    expect(removed).not.toHaveBeenCalled();
  });

  it("invalidates pending and unasked registrations when the registry is destroyed", async () => {
    const answer = deferred();
    provider.priority = 5;
    provider.getSuggestionForWord.and.returnValue(answer.promise);
    const nextProvider = {
      priority: 1,
      getSuggestionForWord: jasmine
        .createSpy("provider after destroy")
        .and.returnValue({ range, callback }),
    };
    registry.add(provider);
    registry.add(nextProvider);
    const request = lookup();

    registry.destroy();
    answer.resolve({ range, callback });

    expect(await request).toBeNull();
    expect(registry.size).toBe(0);
    expect(nextProvider.getSuggestionForWord).not.toHaveBeenCalled();
  });
});
