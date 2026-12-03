import { createHost } from './index.js';
import { bucketKey } from './runtime/scopes.js';

const namespace = 'lpe_v2_kernel';
const turnZero = 'st-turn-zero';
const makeId = kind => 'st-' + kind + ':' + globalThis.crypto.randomUUID();

function characterKey(ctx) {
    if (ctx.groupId != null) return undefined;
    const avatar = ctx.characters?.[ctx.characterId]?.avatar;
    return typeof avatar === 'string' && avatar ? avatar : undefined;
}

function fileKey(ctx) {
    return JSON.stringify([ctx.groupId ?? characterKey(ctx) ?? '', ctx.chatId ?? ctx.getCurrentChatId?.()]);
}

function normalizeSwipeIndex(message) {
    const raw = message?.swipe_id ?? 0;
    if (!Number.isSafeInteger(raw) || raw < 0) return 0;
    const swipesLen = Array.isArray(message?.swipes) ? message.swipes.length : 0;
    return Math.min(raw, swipesLen);
}

function activeIdentity(message, swipeIndex = normalizeSwipeIndex(message)) {
    const record = message?.[namespace];
    const swipeId = record?.swipes?.[swipeIndex];
    if (!swipeId) return undefined;
    const { chatId, messageId, characterId } = record;
    return { chatId, messageId, swipeId, ...(characterId ? { characterId } : {}) };
}

function sequenceOf(record) {
    return (record?.checkpoint?.sequence ?? 0) + (record?.events.length ?? 0);
}

function createMetadataStorage(getContext, settings, saveSettings, saveChat, ensureMetadata) {
    const previous = settings[namespace];
    if (previous !== undefined && (!previous || typeof previous !== 'object' ||
        (previous.events !== undefined && !Array.isArray(previous.events)))) throw new Error('Invalid v2 storage');
    const state = { ...previous };
    const legacy = new Map();
    const heads = new Map(state.shared ?? []);
    if (state.events?.length) {
        // Validate the old sequence before partitioning. Migration is lazy per chat.
        createHost({ events: state.events }).dispose();
        for (const event of state.events) {
            const id = event.identity.chatId;
            if (!legacy.has(id)) legacy.set(id, []);
            const events = legacy.get(id);
            events.push({ ...event, sequence: events.length + 1 });
            if (state.shared) continue;
            for (const scope of ['character', 'global']) {
                if (!Object.hasOwn(event.states, scope)) continue;
                const key = bucketKey(event.identity, scope);
                heads.set(key, { revision: (heads.get(key)?.revision ?? 0) + 1,
                    state: event.states[scope], owners: event.owners });
            }
        }
    }

    function current(id) {
        const ctx = getContext();
        const meta = ensureMetadata(ctx, { create: false });
        const record = meta?.[namespace];
        if (record?.id !== id || record.file !== fileKey(ctx)) throw new Error('Chat journal is unavailable in the current chat');
        return record;
    }

    return {
        shared: [...heads],
        read(id) {
            return current(id).journal ?? { events: legacy.get(id) ?? [] };
        },
        write(id, record, shared, expectedSequence) {
            const chat = current(id);
            const old = chat.journal;
            const oldSettings = settings[namespace];
            if (sequenceOf(old ?? { events: legacy.get(id) ?? [] }) !== expectedSequence) {
                throw new Error('Out-of-date chat journal');
            }
            const migrated = legacy.has(id);
            const changedShared = JSON.stringify(oldSettings?.shared ?? []) !== JSON.stringify(shared);
            const next = { ...oldSettings, shared };
            if (migrated) {
                const remaining = next.events.filter(event => event.identity.chatId !== id);
                if (remaining.length) next.events = remaining.map((event, index) => ({ ...event, sequence: index + 1 }));
                else delete next.events;
            }
            chat.journal = record;
            try {
                if (migrated || changedShared) {
                    settings[namespace] = next;
                    saveSettings?.();
                }
                saveChat?.();
            } catch (error) {
                if (old === undefined) delete chat.journal;
                else chat.journal = old;
                if (oldSettings === undefined) delete settings[namespace];
                else settings[namespace] = oldSettings;
                throw error;
            }
            if (migrated) legacy.delete(id);
        },
    };
}

export function installV2({
    target = globalThis.window, getContext, saveSettings, saveChat, onHostError, journalStorage, widgets,
} = {}) {
    if (!target) return () => {};
    const listeners = [];
    let host, bridge, disposed = false;
    const report = error => {
        try { onHostError?.(error); } catch { /* Error reporting cannot interrupt ST. */ }
    };
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        for (const remove of listeners) {
            try { remove(); } catch (error) { report(error); }
        }
        if (bridge && target.__lpeV2Api === bridge) delete target.__lpeV2Api;
        host?.dispose();
    };

    try {
        const initial = getContext();
        const settings = initial.extensionSettings;
        if (!settings) throw new Error('Missing SillyTavern user settings');
        const detachedMetadata = new Map();
        const ensureMetadata = (ctx, { create = true } = {}) => {
            if (!ctx || typeof ctx !== 'object') return null;
            if (ctx.chatMetadata) return ctx.chatMetadata;
            const key = fileKey(ctx);
            if (detachedMetadata.has(key)) {
                ctx.chatMetadata = detachedMetadata.get(key);
                return ctx.chatMetadata;
            }
            if (create && (Array.isArray(ctx.chat) || ctx.chatId !== undefined)) {
                const fresh = {};
                detachedMetadata.set(key, fresh);
                ctx.chatMetadata = fresh;
                return fresh;
            }
            return null;
        };
        const storage = journalStorage ?? createMetadataStorage(getContext, settings, saveSettings, saveChat, ensureMetadata);
        const known = new Map();
        host = createHost({
            chatStorage: storage, grants: settings[namespace]?.grants ?? {}, onHostError: report, widgets,
            saveGrants(snapshot) {
                const old = settings[namespace];
                settings[namespace] = { ...old, grants: snapshot };
                try { saveSettings?.(); }
                catch (error) {
                    if (old === undefined) delete settings[namespace];
                    else settings[namespace] = old;
                    throw error;
                }
            },
        });
        const { api } = host;

        function bindChat(ctx) {
            const meta = ensureMetadata(ctx, { create: true });
            if (!meta) throw new Error('No loaded SillyTavern chat');
            const file = fileKey(ctx);
            let chat = meta[namespace];
            if (chat?.file !== file) {
                const characterId = characterKey(ctx);
                chat = { file, id: makeId('chat'), ...(characterId ? { characterId } : {}) };
                meta[namespace] = chat;
            }
            host.activateChat(chat.id);
            if (!known.has(chat.id)) {
                const live = new Map();
                const journal = storage.read(chat.id);
                for (const branch of journal?.checkpoint?.branches ?? []) {
                    const id = branch.identity;
                    if (!branch.deleted && id.messageId.startsWith('st-message:')) live.set(id.swipeId, id);
                }
                for (const event of journal?.events ?? []) {
                    const id = event.identity;
                    if (event.type === 'open' && id.messageId.startsWith('st-message:')) live.set(id.swipeId, id);
                    if (event.type === 'tombstone') live.delete(id.swipeId);
                }
                known.set(chat.id, live);
            }
            if (!chat.root) {
                const characterId = chat.characterId ?? characterKey(ctx);
                chat.root = { chatId: chat.id, messageId: turnZero, swipeId: turnZero,
                    ...(characterId ? { characterId } : {}) };
            }
            return api.open(chat.root);
        }

        function bindMessage(index) {
            if (disposed) throw new Error('Disposed v2 binding');
            const ctx = getContext();
            if (!Number.isSafeInteger(index) || index < 0 || !ctx.chat?.[index]) throw new Error('Unknown ST message');
            let prior = bindChat(ctx);
            const live = known.get(prior.chatId);
            const seen = new Set();
            for (let n = 0; n <= index; n++) {
                const message = ctx.chat[n];
                if (!message) continue;
                const swipe = normalizeSwipeIndex(message);
                let record = message[namespace];
                if (record?.chatId !== prior.chatId || seen.has(record.messageId)) {
                    record = { chatId: prior.chatId, messageId: makeId('message'), swipes: [],
                        parent: { identity: prior, revision: api.revision(prior) },
                        ...(prior.characterId ? { characterId: prior.characterId } : {}) };
                }
                seen.add(record.messageId);
                if (!record.swipes[swipe]) {
                    // Install the mapping before the journal save so ST snapshots it in the same chat write.
                    const old = message[namespace];
                    const next = { ...record, swipes: [...record.swipes] };
                    next.swipes[swipe] = makeId('swipe');
                    message[namespace] = next;
                    try {
                        prior = api.open(activeIdentity(message, swipe), next.parent ?? undefined);
                        } catch (error) {
                        if (old === undefined) delete message[namespace];
                        else message[namespace] = old;
                        throw error;
                    }
                    live.set(prior.swipeId, prior);
                    if (journalStorage) saveChat?.();
                } else {
                    prior = api.open(activeIdentity(message, swipe), record.parent ?? undefined);
                    live.set(prior.swipeId, prior);
                }
            }
            return prior;
        }

        function reconcile(ctx, chatId) {
            const pending = known.get(chatId);
            if (!pending?.size) return 0;
            const live = new Set();
            for (const m of ctx.chat) {
                const record = m[namespace];
                if (record?.chatId === chatId) for (const swipe of record.swipes) live.add(swipe);
            }
            let removed = 0;
            for (const [swipe, id] of pending) {
                if (live.has(swipe)) continue;
                const receipt = api.tombstone(id, { expectedRevision: api.revision(id), key: 'st-delete:' + swipe });
                if (!receipt.ok) throw new Error('ST tombstone rejected: ' + receipt.code);
                pending.delete(swipe);
                emit('MESSAGE_DELETED', id);
                removed++;
            }
            return removed;
        }

        const source = initial.eventSource;
        const types = initial.eventTypes ?? initial.event_types ?? {};
        function listen(name, fn) {
            const type = types[name];
            if (!type || !source?.on) return;
            const handler = (...args) => {
                try { fn(getContext(), ...args); } catch (error) { report(error); }
            };
            source.on(type, handler);
            listeners.push(() => (source.removeListener ?? source.off)?.call(source, type, handler));
        }
        function emit(type, id) {
            host.lifecycle(type, id ? { identity: id, branchId: id.messageId, revision: api.revision(id),
                simulationRevision: api.simulationRevision(id) } : { revision: 0 });
        }
        function lastIdentity(ctx) {
            const root = bindChat(ctx);
            const id = activeIdentity(ctx.chat?.at(-1));
            return id?.chatId === root.chatId && known.get(id.chatId)?.has(id.swipeId) ? id : root;
        }
        for (const type of ['MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED']) {
            listen(type, (ctx, index) => {
                const id = Number.isSafeInteger(index) && ctx.chat?.[index] ? bindMessage(index) : lastIdentity(ctx);
                emit(type, id);
            });
        }
        listen('MESSAGE_SWIPE_DELETED', (ctx, { messageId, swipeId }) => {
            const root = bindChat(ctx);
            const record = ctx.chat?.[messageId]?.[namespace];
            if (!record || record.chatId !== root.chatId || !Number.isSafeInteger(swipeId) || swipeId < 0) return;
            record.swipes.splice(swipeId, 1);
            if (!reconcile(ctx, record.chatId)) {
                saveChat?.();
                emit('MESSAGE_DELETED');
            }
        });
        listen('MESSAGE_DELETED', ctx => {
            const root = bindChat(ctx);
            if (!reconcile(ctx, root.chatId)) emit('MESSAGE_DELETED');
        });
        listen('CHAT_CHANGED', ctx => emit('CHAT_LOADED', lastIdentity(ctx)));
        listen('CHAT_RENAMED', (ctx, data) => {
            const chat = ctx.chatMetadata?.[namespace];
            if (!chat || !data?.oldFileName || !data?.newFileName) return;
            const stripped = name => name.replace(/\.jsonl$/, '');
            const [owner, file] = JSON.parse(chat.file);
            const [newOwner, newFile] = JSON.parse(fileKey(ctx));
            if (owner === newOwner && file === stripped(data.oldFileName) && newFile === stripped(data.newFileName)) {
                chat.file = fileKey(ctx);
                saveChat?.();
            }
        });
        listen('GENERATION_STARTED', ctx => emit('GENERATION_BEFORE', lastIdentity(ctx)));
        listen('WORLDINFO_ENTRIES_LOADED', ctx => emit('LORE_RESOLVE', lastIdentity(ctx)));
        // Validate existing chat storage at startup without creating a new identity or writing a journal.
        if (initial.chatMetadata?.[namespace]?.file === fileKey(initial)) {
            host.activateChat(initial.chatMetadata[namespace].id);
        }
        bridge = Object.freeze({ ...api, bindMessage });
        target.__lpeV2Api = bridge;
    } catch (error) {
        report(error);
        dispose();
    }
    return dispose;
}
