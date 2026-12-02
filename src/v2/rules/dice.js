function hash32(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return hash >>> 0;
}

function mulberry32(seed) {
    return () => {
        seed = (seed + 0x6D2B79F5) >>> 0;
        let value = Math.imul(seed ^ seed >>> 15, 1 | seed);
        value ^= value + Math.imul(value ^ value >>> 7, 61 | value);
        return (value ^ value >>> 14) >>> 0;
    };
}

export function createDice({ chatId, branchRevision, ruleId, sequence, swipeId = '' }) {
    if (![chatId, ruleId].every(s => typeof s === 'string' && s.length) || typeof swipeId !== 'string' ||
        ![branchRevision, sequence].every(n => Number.isSafeInteger(n) && n >= 0)) throw new TypeError('Invalid dice key');
    const key = Object.freeze({ chatId, branchRevision, ruleId, sequence, swipeId });
    const streams = new Map(), history = [];
    function draw(sides, stream, previous) {
        if (!Number.isInteger(sides) || sides < 1 || sides > 0x100000000) throw new RangeError('Invalid die size');
        if (typeof stream !== 'string' || !stream.length) throw new TypeError('Expected a stream name');
        if (!streams.has(stream)) {
            const seed = hash32(JSON.stringify([chatId, branchRevision, ruleId, sequence, swipeId, stream]));
            streams.set(stream, { next: mulberry32(seed), draws: 0 });
        }
        const state = streams.get(stream);
        // Reject the uneven tail so every face has the same probability.
        const ceiling = 0x100000000 - (0x100000000 % sides);
        let raw;
        do { raw = state.next(); } while (raw >= ceiling);
        const receipt = Object.freeze({
            ...key, stream, sides, draw: state.draws++, value: 1 + raw % sides,
            rerollOf: previous?.draw ?? null,
        });
        history.push(receipt);
        return receipt;
    }
    return Object.freeze({
        roll: (sides, stream = 'default') => draw(sides, stream),
        reroll(receipt) {
            if (!history.includes(receipt)) throw new Error('Unknown roll receipt');
            return draw(receipt.sides, receipt.stream, receipt);
        },
        receipts: () => Object.freeze([...history]),
    });
}
