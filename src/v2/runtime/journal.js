/** Finite JSON values, stable key ordering, detached deeply frozen snapshots. */
export function canonical(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value;
    if (Array.isArray(value)) return Object.freeze(Array.from(value, canonical));
    if (value && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
        return Object.freeze(Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])));
    }
    throw new TypeError('Expected finite JSON data');
}

export function createJournal(offset = 0) {
    const events = [];
    return {
        get sequence() { return offset + events.length; },
        append(event) {
            if (event.sequence !== this.sequence + 1) throw new Error('Out-of-order journal event');
            events.push(event);
        },
        entries() { return Object.freeze(events.slice()); },
    };
}
