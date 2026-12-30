# hyperclick.provider

Resolves source words or rendered DOM locations to a callback that hyperclick follows with its shared gesture policy.

|             |                                                           |
| ----------- | --------------------------------------------------------- |
| Version     | `1.0.0`                                                   |
| Provided by | `provideHyperclick()` returning one provider              |
| Consumed by | `consumeHyperclick(provider)` returning a `Disposable`    |
| Owner       | [`hyperclick`](https://github.com/lumine-code/hyperclick) |

`hyperclick` watches the pointer while the user holds Alt, works out the word underneath, and asks each provider — highest priority first — whether it means anything. Pressing Alt checks the last pointer position immediately, without waiting for the hover delay. The first provider to answer wins: its range is underlined, and its callback runs on left Alt-click or through the keyboard navigation command.

## Registration

In your `package.json`:

```json
{
  "providedServices": {
    "hyperclick.provider": {
      "versions": { "1.0.0": "provideHyperclick" }
    }
  }
}
```

Return one provider, or an array of them.

## Contract

```ts
type HyperclickProvider = {
  getSuggestionForWord?(
    editor: TextEditor,
    text: string,
    range: Range,
    context?: { signal: AbortSignal },
  ): Suggestion | undefined | Promise<Suggestion | undefined>;

  elementSelector?: string;
  getSuggestionForElement?(
    element: HTMLElement,
    context: { signal: AbortSignal },
  ): ElementSuggestion | undefined | Promise<ElementSuggestion | undefined>;

  priority?: number;
  providerName?: string;
  disableForSelector?: string;
};

type Suggestion = {
  range: Range | Range[];
  callback(): void | Promise<unknown>;
};

type ElementSuggestion = {
  element: HTMLElement;
  callback(): void | Promise<unknown>;
  isCurrent?(): boolean;
};
```

Provide at least one lookup: `getSuggestionForWord`, or `getSuggestionForElement` together with `elementSelector`. A provider may implement both. Existing word providers need no changes.

Lookup methods:

| Member                                                | Description                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `getSuggestionForWord(editor, text, range, {signal})` | Return a suggestion, or nothing to decline. May be async.                                                    |
| `getSuggestionForElement(element, {signal})`          | Return a suggestion for the nearest element matching `elementSelector`, or nothing to decline. May be async. |

Optional:

| Member               | Description                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `priority`           | Higher is asked first, and the first answer wins. Defaults to `0`; the bundled providers use `1`.                                  |
| `providerName`       | Names the provider in diagnostics when it throws.                                                                                  |
| `disableForSelector` | A comma-separated scope selector. Ranges whose scope chain matches are never offered to you.                                       |
| `elementSelector`    | CSS selector identifying rendered navigation targets. Required for DOM lookups; editor word lookup never claims a matching target. |

The suggestion's `range` is what gets underlined, and does not have to equal the range you were asked about. Give an array to underline several ranges as one link. `callback` runs when the user follows it and may return a Promise. Synchronous errors and Promise rejections are logged with the provider's name; the returned value does not change whether the click was claimed.

Moving within the returned ranges keeps the same suggestion, including over punctuation inside a range. Each range includes its start and excludes its end. A click on a word or element with a lookup in progress uses that request and follows the answer without briefly showing a new underline.

DOM suggestions return the exact matched `element` instead of a buffer range. Only connected targets inside the workspace are accepted. `isCurrent`, when present, is checked before offering and following a cached destination; a producer should use it to guard the source, kernel and registration generation that produced the location. Render normal selectable text without its own navigation handler, permanent pointer cursor, underline or tooltip. Hyperclick owns hover delay, Alt-left-click and temporary styling. A focusable target may be followed with Enter, like the existing keyboard path for source words.

Set `data-hyperclick-boundary` on a rendered surface whose DOM must not be interpreted as editor buffer coordinates. This also blocks word fallback when the DOM provider declines. If a target is reused for different content without changing its text, update `data-hyperclick-revision` to invalidate the old hover and pending lookup. Hyperclick observes target text/removal and these attributes; opaque iframe documents are outside this DOM tracker.

## Minimal example

```js
module.exports = {
  provideHyperclick() {
    return {
      priority: 1,
      providerName: "my-package",
      disableForSelector: ".comment, .string",
      getSuggestionForWord(editor, text, range) {
        if (!editor.getGrammar().scopeName.startsWith("source.mylang")) return;
        const target = resolve(editor, text);
        if (!target) return;
        return {
          range,
          callback: () => lumine.workspace.open(target.path, { initialLine: target.row }),
        };
      },
    };
  },
};
```

## Behavior

**Declining is the common case, so make it cheap.** `getSuggestionForWord` is called as the pointer travels, not on click. Check the grammar and the token before doing any real work.

When all providers decline a word, Hyperclick skips repeated hover requests inside it for up to 500 ms. Moving away, releasing Alt, changing the source or changing registrations allows a fresh lookup. Explicit clicks and keyboard navigation always bypass this delay.

**Word lookups only receive words.** Whitespace, punctuation runs, and positions past the end of a line never reach a word provider — the word is split on the editor's scoped `nonWordCharacters` setting, so what counts as one word follows the language. DOM providers only receive elements matching their declared selector and are not asked without Alt, except when a focused target is explicitly activated from the keyboard.

**`disableForSelector` is enforced by the consumer.** You do not need to test the scope chain yourself; a provider that also does is merely redundant.

**Filter out the trivial answer.** Drop a result whose position equals the position asked about, so holding Alt over a definition produces no affordance at all rather than a link to where the pointer already is.

**A late answer is dropped.** Once the pointer moves to another word, leaves the editor, Alt is released, the editor's path or grammar changes, or the window loses focus, the lookup signal is aborted and any late result is discarded. Use the signal to cancel work owned by the lookup. Guard callbacks with the producer's own state when the source or destination can change after the lookup.

**Multiple results are yours to present.** The contract carries one callback, not a list. A provider with several candidates should open its own UI from the callback, as `symbol` does when more than one declaration matches.

## Teardown

`consumeHyperclick` returns a `Disposable` that unregisters the provider. Unregistering removes its displayed links, aborts its pending lookup signals, and prevents cached callbacks from running. If the lookup's source is still current, Hyperclick proceeds to the next registered provider even if the withdrawn provider's promise is still pending. Registering the same provider object again creates a new registration and cannot revive an old answer.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
