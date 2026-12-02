import allLanguages from 'highlight.js';

/**
 * Load the package's standard language definitions onto the existing instance.
 * Preserve application and extension plugins, options, and custom languages.
 * @param {typeof allLanguages} hljs The running highlighter.
 */
export function registerHighlightLanguages(hljs) {
    for (const name of allLanguages.listLanguages()) {
        if (hljs.getLanguage(name)) continue;
        // Highlight.js exposes the registered definition on each language object.
        // A fresh registration avoids mutating an already compiled grammar.
        const grammar = /** @type {{rawDefinition: (hljs: typeof allLanguages) => import('highlight.js').Language}} */ (
            /** @type {unknown} */ (allLanguages.getLanguage(name))
        );
        hljs.registerLanguage(name, grammar.rawDefinition);
    }
}
