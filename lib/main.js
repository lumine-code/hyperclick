const { CompositeDisposable } = require("lumine");

const HyperclickElement = require("./hyperclick-element");
const ProviderRegistry = require("./provider-registry");

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "hyperclick",
      tips: [
        "{% if keys['hyperclick:confirm-cursor'] %}You can follow the symbol under the cursor to its definition with {{ 'hyperclick:confirm-cursor' | keystroke }}{% else %}You can hold Alt and click a symbol to jump to its definition.{% endif %}",
      ],
    };
  },

  activate() {
    this.registry = new ProviderRegistry();
    this.editors = new Map();
    // Assigned before observing: `observeTextEditors` calls back synchronously
    // for every editor already open, and `watch` adds to this.
    this.subscriptions = new CompositeDisposable();
    this.elementControllers = new Map();
    this.editorGestures = new WeakMap();
    this.subscriptions.add(
      lumine.workspace.observeWindows((window) => {
        const controller = new HyperclickElement(window.getElement(), this.registry, {
          onClaimElement: (element) => {
            this.editors.get(lumine.workspace.getTextEditorForElement(element))?.didLeave();
          },
        });
        const document = window.getDocument();
        this.editorGestures.set(document, controller.editorGestures);
        this.elementControllers.set(window, controller);
        if (window.isMain()) this.elementController = controller;
        const lease = window.onWillDestroy(() => {
          this.editorGestures.delete(document);
          this.elementControllers.delete(window);
          this.subscriptions.remove(lease);
          lease.dispose();
          controller.destroy();
        });
        this.subscriptions.add(lease);
      }),
    );

    this.subscriptions.add(
      // The registry rather than the workspace: embedded editors — a notebook
      // cell — are registered there without being pane items, and hyperclick
      // works wherever the pointer does.
      lumine.textEditors.observe((editor) => this.watch(editor)),
      lumine.textEditors.onDidRemoveEditor((editor) => this.unwatch(editor)),
      lumine.commands.add("lumine-text-editor:not([mini])", {
        "hyperclick:confirm-cursor": {
          description: "Follow whatever the cursor is on, as a click would.",
          isAvailable: (event) => {
            if (!this.registry.size) return false;
            const editor = lumine.workspace.getTextEditorForElement(event.currentTarget);
            if (!editor || editor.getGrammar() === lumine.grammars.nullGrammar) return false;
            return (
              (this.registry.wordProviders.length > 0 && this.editors.has(editor)) ||
              Boolean(
                this.registry.elementTarget(event.target) &&
                this.elementControllers.has(event.context?.window),
              )
            );
          },
          didDispatch: (event) => {
            const target = this.registry.elementTarget(event.target);
            if (target) {
              (this.elementControllers.get(event.context?.window) ?? this.elementController)
                .follow(target)
                .then((followed) => {
                  if (!followed) event.abortKeyBinding();
                });
              return;
            }
            if (this.registry.isElementBoundary(event.target)) {
              event.abortKeyBinding();
              return;
            }
            const editor = lumine.workspace.getTextEditorForElement(event.currentTarget);
            const controller = this.editors.get(editor);
            if (!controller) return;
            controller.confirmCursor().then((followed) => {
              // Nothing under the cursor is something another binding may want.
              if (!followed) event.abortKeyBinding();
            });
          },
        },
      }),
    );
  },

  deactivate() {
    for (const controller of this.elementControllers?.values() ?? []) controller.destroy();
    this.elementControllers?.clear();
    this.elementController = null;
    for (const controller of this.editors?.values() ?? []) controller.destroy();
    this.editors?.clear();
    this.subscriptions?.dispose();
    this.subscriptions = null;
    this.registry?.destroy();
    this.registry = null;
  },

  watch(editor) {
    if (editor.isMini() || this.editors.has(editor)) return;
    const HyperclickEditor = require("./hyperclick-editor");
    const controller = new HyperclickEditor(editor, this.registry, this.editorGestures);
    this.editors.set(editor, controller);
    lumine.commands.invalidateAvailability();
  },

  unwatch(editor) {
    const controller = this.editors.get(editor);
    if (!controller) return;
    this.editors.delete(editor);
    lumine.commands.invalidateAvailability();
    controller.destroy();
  },

  consumeHyperclick(provider) {
    const providers = Array.isArray(provider) ? provider : [provider];
    const disposables = providers.map((entry) => this.registry.add(entry));
    return new CompositeDisposable(...disposables);
  },
};
