import { canonical } from './journal.js';
import { createRuntime } from './transaction.js';

export const CHAT_SUFFIX_LIMIT = 64;
const head = record => (record.checkpoint?.sequence ?? 0) + record.events.length;

// Chat sequences are local. Character and global heads live separately so opening
// an old chat cannot replay an older shared value over a newer one.
export function createChatRuntime({ storage, onStorageError, ...options }) {
    const sharedBuckets = new Map(storage.shared ?? []);
    const chats = new Map();
    let activeChat;

    function load(chatId) {
        if (chats.has(chatId)) return chats.get(chatId);
        let record = canonical(storage.read(chatId) ?? { events: [] });
        if (!Array.isArray(record.events) || record.events.some(event => event.identity?.chatId !== chatId) ||
            record.checkpoint?.branches.some(branch => branch.identity?.chatId !== chatId)) {
            throw new Error('Invalid per-chat journal');
        }
        const runtime = createRuntime({
            ...options, sharedBuckets,
            persist(event, shared) {
                const result = options.persist?.(event);
                if (result?.then) throw new Error('Chat journal storage must be synchronous');
                const next = canonical({ ...record, events: [...record.events, event] });
                write(next, shared, head(record));
                record = next;
            },
        });
        runtime.replay(record.events, record.checkpoint);

        function write(next, shared, expectedSequence) {
            const result = storage.write(chatId, next, canonical([...shared]), expectedSequence);
            if (result?.then) throw new Error('Chat journal storage must be synchronous');
        }

        const chat = {
            runtime,
            compact() {
                if (record.events.length < CHAT_SUFFIX_LIMIT) return;
                try {
                    const checkpoint = runtime.checkpoint();
                    const next = canonical({ checkpoint, events: [] });
                    write(next, sharedBuckets, head(record));
                    record = next;
                    runtime.compact(checkpoint);
                } catch (error) {
                    try { onStorageError?.(error); } catch { /* The committed suffix is still recoverable. */ }
                }
            },
        };
        chats.set(chatId, chat);
        return chat;
    }

    function activateChat(chatId) {
        load(chatId);
        activeChat = chatId;
    }

    function read(method) {
        return (identity, ...args) => load(identity.chatId).runtime[method](identity, ...args);
    }

    function write(method) {
        return (...args) => {
            const identity = method === 'propose' ? args[0].identity : args[0];
            const chat = load(identity.chatId);
            const result = chat.runtime[method](...args);
            if (method === 'open' || result.ok) chat.compact();
            return result;
        };
    }

    return Object.freeze({
        activateChat,
        open: write('open'), propose: write('propose'), rollback: write('rollback'),
        tombstone: write('tombstone'), commitTriggerState: write('commitTriggerState'),
        read: read('read'), revision: read('revision'), scopeRevision: read('scopeRevision'),
        simulationRevision: read('simulationRevision'), ancestry: read('ancestry'),
        triggerState: read('triggerState'),
        checkpoint: (chatId = activeChat) => load(chatId).runtime.checkpoint(),
        exportJournal: (chatId = activeChat) => chatId === undefined ? [] : load(chatId).runtime.exportJournal(),
    });
}
