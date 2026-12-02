import { canonicalJSON, freezeData } from '../packages/manifest.js';

export const LIFECYCLE_EVENTS = Object.freeze([
    'CHAT_LOADED', 'GENERATION_BEFORE', 'LORE_RESOLVE', 'MESSAGE_RECEIVED',
    'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'TRANSACTION_COMMITTED',
]);

export function createEventBus({ limit = 256 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 65536) throw new RangeError('Invalid hook limit');
    const listeners = new Map(), queue = [];
    let active = true, draining = false, accepted = 0, listenerCount = 0;
    function check(type) {
        if (!active) throw new Error('Disposed event bus');
        if (!LIFECYCLE_EVENTS.includes(type)) throw new Error('Unknown lifecycle event: ' + type);
    }
    return Object.freeze({
        on(type, listener) {
            check(type);
            if (typeof listener !== 'function') throw new TypeError('Expected hook function');
            if (listenerCount >= limit) throw new RangeError('Hook limit exceeded');
            if (!listeners.has(type)) listeners.set(type, new Set());
            const registration = { listener };
            const slots = listeners.get(type);
            slots.add(registration);
            listenerCount++;
            return () => {
                if (slots.delete(registration)) listenerCount--;
            };
        },
        emit(type, payload) {
            check(type);
            const event = JSON.parse(canonicalJSON(payload));
            if (!event || Array.isArray(event) || !Number.isSafeInteger(event.revision) || event.revision < 0) {
                throw new TypeError('Invalid event revision');
            }
            if (accepted >= limit) throw new RangeError('Hook queue budget exceeded');
            accepted++;
            queue.push(freezeData({ ...event, type }));
            if (draining) return;
            draining = true;
            const errors = [];
            try {
                while (queue.length) {
                    const next = queue.shift();
                    const slots = listeners.get(next.type);
                    for (const slot of [...slots ?? []]) {
                        if (!active || !slots.has(slot)) continue;
                        try { slot.listener(next); } catch (error) { errors.push(error); }
                    }
                }
            } finally {
                queue.length = 0;
                draining = false;
                accepted = 0;
            }
            if (errors.length) throw new AggregateError(errors, 'Lifecycle hook failed');
        },
        dispose() {
            active = false;
            queue.length = 0;
            for (const slots of listeners.values()) slots.clear();
            listeners.clear();
            listenerCount = 0;
        },
    });
}
