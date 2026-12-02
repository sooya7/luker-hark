/** One editable entry copy for scanning and extension events, from a private cache view. */
export function projectGenerationEntries(data, world) {
    return data ? Object.values(data.entries ?? {}).map(entry => {
        const { uid, ...rest } = structuredClone(entry);
        return { uid, world, ...rest };
    }) : [];
}
