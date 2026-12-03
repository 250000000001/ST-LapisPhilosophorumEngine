import { getMessageStamp } from '../../store.js';
import { cloneState, emptyState } from '../../schema.js';
import { applyDelta } from '../../reducer.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keyed = entry => entry.source !== 'user' && !entry.orphan;
const validRoot = root => record(root) && (root.v === undefined || root.v === 1);

function findRoot(input, warnings) {
    if (!record(input)) {
        warnings.push({ code: 'invalid-root' });
        return {};
    }
    if (validRoot(input.lpe_state)) return input.lpe_state;
    if (validRoot(input.vexa_state)) {
        warnings.push({ code: 'vexa-state-alias' });
        return input.vexa_state;
    }
    if (!validRoot(input) || input.lpe_state !== undefined || input.vexa_state !== undefined) {
        warnings.push({ code: 'invalid-root' });
        return {};
    }
    if (input.snapshot === undefined && input.checkpoint === undefined && input.journal === undefined &&
        Object.keys(emptyState()).some(key => Object.hasOwn(input, key))) {
        const { card_vars, cardVars, ...snapshot } = input;
        return { snapshot, cardVars: cardVars ?? card_vars };
    }
    return input;
}

function applyEntry(state, entry, context, warnings) {
    if (entry.kind === 'snapshot' && record(entry.snapshot)) return cloneState(entry.snapshot);
    if (!record(entry.delta)) throw new Error('Missing v1 payload');
    const result = applyDelta(cloneState(state), structuredClone(entry.delta),
        structuredClone({ ...context, ...entry.ctx }));
    for (const detail of result.warnings) warnings.push({ code: 'v1-delta', id: entry.id ?? null, detail });
    return result.state;
}

// All pointers index the returned swipes array. A null pointer denotes the checkpoint.
export function importV1Journal(input = {}, messages, context = {}) {
    const warnings = [];
    const root = findRoot(input, warnings);
    const snapshot = root.checkpoint?.state ?? root.snapshot ?? emptyState();
    if (!record(snapshot)) warnings.push({ code: 'invalid-snapshot' });
    const checkpoint = { seq: root.checkpoint?.seq ?? 0, state: cloneState(record(snapshot) ? snapshot : emptyState()) };
    const selected = messages ? new Map() : new Map(Object.entries(root.swipeOf ?? {}));
    for (const message of messages ?? []) {
        const { uid } = getMessageStamp(message);
        if (uid) selected.set(uid, typeof message.swipe_id === 'number' ? message.swipe_id : 0);
    }
    if (root.journal !== undefined && !Array.isArray(root.journal)) warnings.push({ code: 'invalid-journal' });
    const ordered = (Array.isArray(root.journal) ? root.journal : []).filter((entry, index) => {
        if (record(entry) && Number.isSafeInteger(entry.seq) && (!keyed(entry) || typeof entry.uid === 'string')) {
            return !entry.disabled;
        }
        warnings.push({ code: 'invalid-entry', index });
        return false;
    }).sort((a, b) => a.seq - b.seq || (a.n ?? 0) - (b.n ?? 0));

    const swipes = [];
    const stateAt = pointer => pointer === null ? checkpoint.state : swipes[pointer].state;
    const lastAlternative = new Map();
    ordered.forEach((entry, index) => { if (keyed(entry)) lastAlternative.set(entry.uid, index); });
    const bases = new Map();
    let active = null;
    for (const [index, entry] of ordered.entries()) {
        const { uid, swipe = 0 } = entry;
        const perSwipe = keyed(entry);
        const selectedSwipe = selected.has(uid) ? selected.get(uid) : messages ? undefined : 0;
        const current = !perSwipe || selectedSwipe === swipe;
        // A user edit may sort between two alternatives at the same sequence.
        // Keep a version of that edit on each pending fork until its final alternative.
        const cache = new Map();
        function project(parent) {
            if (cache.has(parent)) return cache.get(parent);
            let pointer = parent;
            try {
                const state = applyEntry(stateAt(parent), entry, context, warnings);
                pointer = swipes.length;
                swipes.push({ messageId: uid ?? null, swipeId: String(swipe), seq: entry.seq,
                    entryId: entry.id ?? null, parent, state });
            } catch {
                warnings.push({ code: 'invalid-payload', id: entry.id ?? null });
            }
            cache.set(parent, pointer);
            return pointer;
        }
        if (perSwipe && !bases.has(uid)) bases.set(uid, active);
        const pointer = project(perSwipe ? bases.get(uid) : active);
        if (current) {
            active = pointer;
            for (const [other, base] of bases) {
                if (!perSwipe || other !== uid) bases.set(other, project(base));
            }
        }
        if (perSwipe && index === lastAlternative.get(uid)) bases.delete(uid);
    }
    const vars = root.cardVars ?? root.card_vars ?? input?.card_vars ?? {};
    if (!record(vars)) warnings.push({ code: 'invalid-card-vars' });
    return structuredClone({ checkpoint, swipes, active, swipe: stateAt(active),
        chat: { card_vars: record(vars) ? vars : {} }, warnings });
}
