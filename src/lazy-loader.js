/** Collapse concurrent first-use imports; failures do not poison later retry attempts. */
export function createLazyLoader(load) {
    let pending;
    return () => {
        if (!pending) pending = Promise.resolve().then(load).catch(error => { pending = undefined; throw error; });
        return pending;
    };
}
