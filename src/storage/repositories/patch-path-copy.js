/** Copy mutated ancestors against the current intermediate document (array edits can shift paths). */
export function clonePatchPaths(doc, path) {
    if (!doc || typeof doc !== 'object') return doc;
    const copy = value => Array.isArray(value) ? value.slice() : { ...value };
    const result = copy(doc);
    let target = result;
    for (const segment of path.split('/').slice(1, -1).map(value => value.replace(/~1/g, '/').replace(/~0/g, '~'))) {
        if (!Object.hasOwn(target, segment)) break;
        const value = target[segment];
        if (!value || typeof value !== 'object') break;
        target[segment] = copy(value);
        target = target[segment];
    }
    return result;
}
