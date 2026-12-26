const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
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

  beforeEach((t) => {
    const ProviderRegistry = require("../../lib/provider-registry");
    registry = new ProviderRegistry();
    editor = lumine.workspace.buildTextEditor();
    editor.setText("alpha\n");
    range = new Range([0, 0], [0, 5]);
    callback = t.mock.fn();
    const suggestion = { range, callback };
    provider = {
      providerName: "stub",
      getSuggestionForWord: t.mock.fn(() => suggestion),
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
    assert.equal(await lookup(), null);
    assert.equal(provider.getSuggestionForWord.mock.callCount(), 0);
    editor.setGrammar(grammar);
    assert.notEqual(await lookup(), null);
    assert.equal(provider.getSuggestionForWord.mock.callCount(), 1);
  });

  it("discards an answer resolved after its registration was disposed", async () => {
    const answer = deferred();
    provider.getSuggestionForWord.mock.mockImplementation(() => answer.promise);
    const subscription = registry.add(provider);
    const request = lookup();
    assert.equal(provider.getSuggestionForWord.mock.callCount(), 1);

    subscription.dispose();
    answer.resolve({ range, callback });

    assert.equal(await request, null);
    assert.ok(registry.size === 0);
    assert.equal(callback.mock.callCount(), 0);
  });

  it("asks the next provider when an awaiting registration is removed", async (t) => {
    const answer = deferred();
    provider.priority = 5;
    provider.getSuggestionForWord.mock.mockImplementation(() => answer.promise);
    const nextCallback = t.mock.fn();
    const nextSuggestion = { range, callback: nextCallback };
    const nextProvider = {
      priority: 1,
      getSuggestionForWord: t.mock.fn(() => nextSuggestion),
    };
    const subscription = registry.add(provider);
    registry.add(nextProvider);
    const request = lookup();
    const { signal } = provider.getSuggestionForWord.mock.calls.at(-1).arguments[3] ?? {};

    subscription.dispose();
    const suggestion = await request;
    answer.resolve({ range, callback });

    assert.equal(signal?.aborted, true);
    assert.equal(nextProvider.getSuggestionForWord.mock.callCount(), 1);
    assert.equal(suggestion.provider, nextProvider);
    assert.equal(suggestion.callback, nextCallback);
    assert.equal(registry.isRegistered(suggestion.registration), true);
  });

  it("advances past a removed provider while its scope lookup is pending", async (t) => {
    const scopes = deferred();
    const findScopes = t.mock.method(
      editor,
      "getScopeDescriptorsForBufferPositions",
      () => scopes.promise,
    );
    const subscription = registry.add({
      ...provider,
      priority: 5,
      disableForSelector: ".comment",
    });
    const fallback = { ...provider };
    registry.add(fallback);
    const request = lookup();
    const { signal } = findScopes.mock.calls.at(-1).arguments[1];

    subscription.dispose();
    assert.equal((await request).provider, fallback);
    assert.equal(signal?.aborted, true);
    assert.equal(findScopes.mock.callCount(), 1);
    assert.equal(provider.getSuggestionForWord.mock.callCount(), 1);
  });

  it("skips fallback lookups if the source changes while a provider is pending", async (t) => {
    const answer = deferred();
    provider.priority = 5;
    provider.getSuggestionForWord.mock.mockImplementation(() => answer.promise);
    const subscription = registry.add(provider);
    const suggestion = { range, callback };
    const fallback = t.mock.fn(() => suggestion);
    registry.add({ getSuggestionForWord: fallback });
    const request = lookup();

    editor.setText("beta\n");
    subscription.dispose();
    assert.equal(await request, null);
    assert.equal(fallback.mock.callCount(), 0);
  });

  it("discards a pending answer when the language mode changes within the same grammar", async () => {
    const answer = deferred();
    provider.getSuggestionForWord.mock.mockImplementation(() => answer.promise);
    registry.add(provider);
    const request = lookup();
    const grammar = editor.getGrammar();
    const mode = editor.getBuffer().getLanguageMode();

    editor.setGrammar(grammar);
    assert.equal(editor.getGrammar(), grammar);
    assert.notEqual(editor.getBuffer().getLanguageMode(), mode);
    answer.resolve({ range, callback });

    assert.equal(await request, null);
  });

  it("advances to the next DOM provider while a removed provider's lookup remains pending", async (t) => {
    const element = document.createElement("span");
    globalThis.attachToDOM(element);
    const answer = deferred();
    const first = t.mock.fn(() => answer.promise);
    const nextSuggestion = { element, callback };
    const next = t.mock.fn(() => nextSuggestion);
    const subscription = registry.add({
      priority: 5,
      elementSelector: "span",
      getSuggestionForElement: first,
    });
    registry.add({ elementSelector: "span", getSuggestionForElement: next });
    const request = registry.getElementSuggestion(element);
    const { signal } = first.mock.calls.at(-1).arguments[1];

    subscription.dispose();
    const suggestion = await request;
    assert.equal(signal?.aborted, true);
    assert.equal(next.mock.callCount(), 1);
    assert.equal(suggestion.element, element);
    assert.equal(suggestion.callback, callback);
  });

  it("keeps an old answer invalid when the same provider object is registered again", async (t) => {
    const answer = deferred();
    const newCallback = t.mock.fn();
    provider.getSuggestionForWord.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([
        answer.promise,
        {
          range,
          callback: newCallback,
        },
      ]),
    );
    const oldSubscription = registry.add(provider);
    const oldRequest = lookup();

    oldSubscription.dispose();
    registry.add(provider);
    answer.resolve({ range, callback });

    assert.equal(await oldRequest, null);
    const suggestion = await lookup();
    assert.equal(registry.size, 1);
    assert.equal(suggestion.callback, newCallback);
    assert.equal(registry.isRegistered(suggestion.registration), true);
    assert.equal(provider.getSuggestionForWord.mock.callCount(), 2);
  });

  it("disposes exactly its own registration when a provider object is registered twice", async () => {
    const firstSubscription = registry.add(provider);
    const secondSubscription = registry.add(provider);
    const firstSuggestion = await lookup();

    secondSubscription.dispose();

    assert.equal(registry.size, 1);
    assert.equal(registry.isRegistered(firstSuggestion.registration), true);
    assert.equal((await lookup()).registration, firstSuggestion.registration);

    firstSubscription.dispose();
    assert.ok(registry.size === 0);
    assert.equal(registry.isRegistered(firstSuggestion.registration), false);
  });

  it("notifies removal once with the registration that became invalid", async (t) => {
    const removed = t.mock.fn();
    registry.onDidRemoveProvider(removed);
    const subscription = registry.add(provider);
    const suggestion = await lookup();

    subscription.dispose();
    subscription.dispose();

    assert.deepEqual(
      removed.mock.calls.map((call) => call.arguments),
      [[suggestion.registration]],
    );
    assert.equal(registry.isRegistered(suggestion.registration), false);
  });

  it("stops removal notifications when their subscription is disposed", (t) => {
    const removed = t.mock.fn();
    const observer = registry.onDidRemoveProvider(removed);
    const subscription = registry.add(provider);

    observer.dispose();
    subscription.dispose();

    assert.equal(removed.mock.callCount(), 0);
  });

  it("invalidates pending and unasked registrations when the registry is destroyed", async (t) => {
    const answer = deferred();
    provider.priority = 5;
    provider.getSuggestionForWord.mock.mockImplementation(() => answer.promise);
    const suggestion = { range, callback };
    const nextProvider = {
      priority: 1,
      getSuggestionForWord: t.mock.fn(() => suggestion),
    };
    registry.add(provider);
    registry.add(nextProvider);
    const request = lookup();

    registry.destroy();
    answer.resolve({ range, callback });

    assert.equal(await request, null);
    assert.ok(registry.size === 0);
    assert.equal(nextProvider.getSuggestionForWord.mock.callCount(), 0);
  });
});
