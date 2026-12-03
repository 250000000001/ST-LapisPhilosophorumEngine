import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHost } from '../src/v2/index.js';
import { installV2 } from '../src/v2/sillyTavern.js';

const names = ['MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED',
    'MESSAGE_SWIPE_DELETED', 'CHAT_CHANGED', 'CHAT_RENAMED', 'GENERATION_STARTED', 'WORLDINFO_ENTRIES_LOADED'];

function session() {
    const target = { __lpeApi: { version: 1 } };
    const ctx = {
        extensionSettings: {}, chatMetadata: { legacy: 42 }, chatId: 'first', characterId: 0,
        characters: [{ avatar: 'hero.png' }], chat: [{ mes: 'hello' }, { swipes: ['left','right'], swipe_id: 0 }],
        eventSource: new EventEmitter(), eventTypes: Object.fromEntries(names.map(s => [s, s])),
    };
    const errors = [], saves = [];
    const options = { target, getContext: () => ctx, onHostError: e => errors.push(e),
        saveChat: () => saves.push('chat'), saveSettings: () => saves.push('settings') };
    return { target, ctx, errors, saves, options };
}

test('ST binding uses durable UUIDs across reload, sibling swipe changes and message reindex', () => {
    const { target, ctx, errors, options } = session();
    const stop = installV2(options);
    const api = target.__lpeV2Api;
    assert.equal(target.__lpeApi.version, 1);
    const base = api.bindMessage(0);
    const left = api.bindMessage(1);
    ctx.chat[1].swipe_id = 1;
    ctx.eventSource.emit('MESSAGE_SWIPED', 1);
    const right = api.bindMessage(1);
    assert.equal(base.chatId, left.chatId);
    assert.equal(right.messageId, left.messageId);
    assert.notEqual(right.swipeId, left.swipeId);
    assert.equal(right.characterId, 'hero.png');
    assert.deepEqual(api.ancestry(right), { identity: base, revision: 0 });
    assert.deepEqual(api.ancestry(right), api.ancestry(left));
    stop();
    assert.equal(target.__lpeV2Api, undefined);
    assert.equal(target.__lpeApi.version, 1);
    assert.equal(ctx.eventSource.listenerCount('MESSAGE_DELETED'), 0);
    const stopReload = installV2(options);
    const restored = target.__lpeV2Api;
    const deletions = [];
    restored.on('MESSAGE_DELETED', e => deletions.push(e));
    ctx.chat[1].swipes.splice(0, 1);
    ctx.chat[1].swipe_id = 0;
    ctx.eventSource.emit('MESSAGE_SWIPE_DELETED', { messageId: 1, swipeId: 0, newSwipeId: 0 });
    assert.deepEqual(restored.bindMessage(1), right);
    assert.throws(() => restored.read(left, 'swipe'), /TOMBSTONED/);
    ctx.chat.shift();
    ctx.eventSource.emit('MESSAGE_DELETED', ctx.chat.length);
    assert.deepEqual(restored.bindMessage(0), right);
    assert.throws(() => restored.read(base, 'swipe'), /TOMBSTONED/);
    assert.deepEqual(deletions.map(e => e.identity), [left, base]);
    assert(deletions.every(e => e.revision === 1));
    assert.equal(ctx.chatMetadata.legacy, 42);
    assert.deepEqual(errors, []);
    stopReload();
});

test('ST adapter preserves identity on rename and forks copied chats and messages', () => {
    const { target, ctx, options } = session();
    const stop = installV2(options);
    const api = target.__lpeV2Api;
    const base = api.bindMessage(0);
    ctx.chatId = 'renamed';
    ctx.eventSource.emit('CHAT_RENAMED', { oldFileName: 'first.jsonl', newFileName: 'renamed.jsonl' });
    assert.deepEqual(api.bindMessage(0), base);
    ctx.chat.splice(1, 0, structuredClone(ctx.chat[0]));
    const duplicate = api.bindMessage(1);
    assert.notEqual(duplicate.messageId, base.messageId);
    ctx.chatId = 'copy';
    const fork = api.bindMessage(0);
    assert.notEqual(fork.chatId, base.chatId);
    assert.equal(api.revision(base), 0);
    stop();
});

test('lifecycle hooks allocate and reuse the durable Turn-0 branch for an empty chat', () => {
    const { target, ctx, errors, saves, options } = session();
    const stop = installV2(options);
    const messages = ctx.chat;
    ctx.chat = [];
    const trace = [];
    for (const name of ['CHAT_LOADED', 'GENERATION_BEFORE', 'LORE_RESOLVE', 'MESSAGE_RECEIVED', 'MESSAGE_EDITED']) {
        target.__lpeV2Api.on(name, e => trace.push(e));
    }
    for (const name of ['CHAT_CHANGED', 'GENERATION_STARTED', 'WORLDINFO_ENTRIES_LOADED']) ctx.eventSource.emit(name);
    assert.deepEqual(saves, ['chat']);
    assert.equal(trace[0].identity.messageId, trace[0].branchId);
    for (const event of trace) {
        assert.deepEqual(event.identity, trace[0].identity);
        assert.equal(event.revision, 0);
        assert.equal(event.simulationRevision, 0);
    }
    ctx.chat = messages;
    ctx.eventSource.emit('MESSAGE_RECEIVED', 1);
    ctx.eventSource.emit('MESSAGE_EDITED', 1);
    assert.deepEqual(trace.map(e => e.type), ['CHAT_LOADED','GENERATION_BEFORE','LORE_RESOLVE','MESSAGE_RECEIVED','MESSAGE_EDITED']);
    assert.deepEqual(trace[3].identity, trace[4].identity);
    assert.equal(ctx.chatMetadata.lpe_v2_kernel.journal.events.length, 3);
    assert.equal(ctx.extensionSettings.lpe_v2_kernel?.events, undefined);
    assert.deepEqual(errors, []);
    stop();
});

test('an invalid persisted kernel log is preserved and does not interfere with v1', () => {
    const { target, ctx, errors, options } = session();
    ctx.extensionSettings.lpe_v2_kernel = { events: [{ identity: 'bad' }] };
    const saved = JSON.stringify(ctx.extensionSettings);
    const stop = installV2(options);
    assert.equal(target.__lpeApi.version, 1);
    assert.equal(target.__lpeV2Api, undefined);
    assert.equal(errors.length, 1);
    assert.equal(JSON.stringify(ctx.extensionSettings), saved);
    stop();
    assert.doesNotThrow(() => installV2({ target: null })());
});

test('imported transcripts bind from Turn-0 in the same order regardless of the first requested index', () => {
    function bind(order) {
        const { target, ctx, options } = session();
        ctx.chat = [{ mes: 'one' }, { mes: 'two' }, { mes: 'three' }, { mes: 'four' }];
        const stop = installV2(options);
        const api = target.__lpeV2Api;
        const ids = [];
        for (const index of order) ids[index] = api.bindMessage(index);
        const ancestry = ids.map(id => {
            const parent = api.ancestry(id);
            const offset = ids.findIndex(branch => branch.messageId === parent.identity.messageId);
            return [offset, parent.revision, offset < 0 ? parent.identity.messageId : 'message'];
        });
        stop();
        return ancestry;
    }
    const forward = bind([0, 1, 2, 3]);
    assert.deepEqual(forward, [[-1, 0, 'st-turn-zero'], [0, 0, 'message'], [1, 0, 'message'], [2, 0, 'message']]);
    assert.deepEqual(bind([3, 1, 2, 0]), forward);
});

test('chat journals compact to bounded suffixes, replay exact heads and preserve shared scope revisions', () => {
    const { target, ctx, errors, options } = session();
    const chatA = { chatId: ctx.chatId, chat: ctx.chat, chatMetadata: ctx.chatMetadata };
    const chatB = { chatId: 'second', chat: [{ mes: 'B' }], chatMetadata: {} };
    const manifest = {
        id: 'state-test', version: '1.0.0', digest: 'sha256:' + 'c'.repeat(64), engine: '*',
        provides: [], requires: {}, conflicts: [], overlays: [], uiMounts: [],
        scopes: ['swipe', 'chat', 'global'], capabilities: ['state.write', 'persist.global'],
        schemas: [{ version: 1, paths: {
            '/turn': { scope: 'swipe', type: 'integer', default: 0 },
            '/campaign': { scope: 'chat', type: 'string', default: '' },
            '/theme': { scope: 'global', type: 'string', default: 'default' },
        } }],
    };
    let stop = installV2(options);
    let api = target.__lpeV2Api;
    api.registerPackage(manifest);
    for (const cap of manifest.capabilities) api.grant(manifest.id, cap);
    const a = api.bindMessage(0);
    const write = (identity, key, commands, expectedScopeRevisions) => api.propose({
        identity, owner: manifest.id, key, expectedRevision: api.revision(identity), commands, expectedScopeRevisions,
    });
    for (let i = 1; i <= 135; i++) {
        assert.equal(write(a, 'turn-' + i, { op: 'replace', path: '/turn', value: i }).ok, true);
    }
    assert.equal(write(a, 'shared-a', [
        { op: 'set', path: '/campaign', value: 'A', scope: 'chat' },
        { op: 'set', path: '/theme', value: 'new', scope: 'global' },
    ], { chat: 0, global: 0 }).ok, true);
    const journalA = chatA.chatMetadata.lpe_v2_kernel.journal;
    assert.equal(journalA.checkpoint.version, 2);
    assert(journalA.events.length > 0 && journalA.events.length < 64);
    const aBranch = journalA.checkpoint.branches.find(branch => branch.identity.messageId === a.messageId);
    assert.equal(aBranch.history.length, 32);
    assert.equal(aBranch.keys.length, 64);
    assert.equal(write(a, 'turn-135', { op: 'set', path: '/turn', value: 0 }).code, 'DUPLICATE_KEY');

    Object.assign(ctx, chatB);
    ctx.eventSource.emit('CHAT_CHANGED');
    const b = api.bindMessage(0);
    assert.equal(api.read(b, 'global', '/theme'), 'new');
    assert.equal(api.scopeRevision(b, 'global'), 1);
    assert.equal(write(b, 'shared-b', [
        { op: 'set', path: '/campaign', value: 'B', scope: 'chat' },
        { op: 'set', path: '/theme', value: 'newest', scope: 'global' },
    ], { chat: 0, global: 1 }).ok, true);
    assert.equal(chatA.chatMetadata.lpe_v2_kernel.journal, journalA);
    assert(chatB.chatMetadata.lpe_v2_kernel.journal.events.every(e => e.identity.chatId === b.chatId));
    assert(journalA.events.every(e => e.identity.chatId === a.chatId));
    assert.equal(ctx.extensionSettings.lpe_v2_kernel.events, undefined);
    stop();

    stop = installV2(options);
    api = target.__lpeV2Api;
    api.registerPackage(manifest);
    assert.equal(api.read(api.bindMessage(0), 'chat', '/campaign'), 'B');
    Object.assign(ctx, chatA);
    ctx.eventSource.emit('CHAT_CHANGED');
    assert.deepEqual(api.bindMessage(0), a);
    assert.equal(api.read(a, 'swipe', '/turn'), 135);
    assert.equal(api.read(a, 'chat', '/campaign'), 'A');
    assert.equal(api.read(a, 'global', '/theme'), 'newest');
    assert.equal(api.scopeRevision(a, 'global'), 2);
    assert.equal(api.simulationRevision(a), 136);
    assert.equal(api.rollback(a, { expectedRevision: 136, toRevision: 134, key: 'undo' }).ok, true);
    assert.equal(api.read(a, 'swipe', '/turn'), 134);
    assert.deepEqual(errors, []);
    stop();
});

test('legacy settings journals partition lazily without reintroducing a migrated chat', () => {
    const { target, ctx, errors, options } = session();
    const events = [];
    const oldHost = createHost({ persist: event => events.push(event) });
    const a = oldHost.api.open({ chatId: 'old-a', messageId: 'st-message:a', swipeId: 'a', characterId: 'hero.png' });
    const b = oldHost.api.open({ ...a, chatId: 'old-b', messageId: 'st-message:b', swipeId: 'b' });
    oldHost.dispose();
    const oldChat = (chatId, identity) => ({
        chatId, chat: [{ lpe_v2_kernel: { ...identity, swipes: [identity.swipeId], parent: null } }],
        chatMetadata: { lpe_v2_kernel: { id: identity.chatId, file: JSON.stringify(['hero.png', chatId]) } },
    });
    const firstChat = oldChat('first', a);
    const secondChat = oldChat('second', b);
    ctx.extensionSettings.lpe_v2_kernel = { events };
    Object.assign(ctx, firstChat);
    const stop = installV2(options);
    const api = target.__lpeV2Api;
    assert.deepEqual(api.bindMessage(0), a);
    assert.equal(firstChat.chatMetadata.lpe_v2_kernel.journal.events.length, 2);
    assert.deepEqual(ctx.extensionSettings.lpe_v2_kernel.events.map(e => e.identity.chatId), [b.chatId]);
    Object.assign(ctx, secondChat);
    ctx.eventSource.emit('CHAT_CHANGED');
    assert.deepEqual(api.bindMessage(0), b);
    assert.equal(ctx.extensionSettings.lpe_v2_kernel.events, undefined);
    assert.equal(secondChat.chatMetadata.lpe_v2_kernel.journal.events.length, 2);
    assert.deepEqual(errors, []);
    stop();
});

test('ST installation forwards the DOM adapter and mandatory widget source binding', () => {
    const { options, target } = session();
    const mounted = [], unmounted = [];
    const stop = installV2({ ...options, widgets: { requireBoundSource: true, domAdapter: {
        mountFrame: descriptor => mounted.push(descriptor),
        unmountFrame: id => unmounted.push(id),
    } } });
    try {
        const api = target.__lpeV2Api;
        api.registerPackage({
            id: 'browser-widget', version: '1.0.0', engine: '*', digest: 'sha256:' + 'a'.repeat(64),
            provides: [], requires: {}, conflicts: [], capabilities: ['state.read'], scopes: [],
            schemas: [], overlays: [], uiMounts: [],
        });
        api.grant('browser-widget', 'state.read');
        api.widgets.registerWidget({ id: 'view', packageId: 'browser-widget', html: '<p>Widget</p>',
            capabilities: ['state.read'] });
        const identity = api.bindMessage(0);
        const view = api.widgets.mount({ widgetId: 'view', identity });
        assert.equal(mounted.length, 1);
        assert.equal(mounted[0].sandbox, 'allow-scripts');
        const frame = {};
        const rpc = { channel: 'lpe-widget-bridge-v2', method: 'state.read', token: view.token, payload: {} };
        assert.equal(api.widgets.handleRpc(rpc, { source: frame }).code, 'SOURCE_MISMATCH');
        api.widgets.bindSource(view.sessionId, frame);
        assert.equal(api.widgets.handleRpc(rpc, { source: frame }).ok, true);
        assert.equal(api.widgets.handleRpc(rpc, { source: {} }).code, 'SOURCE_MISMATCH');
        api.revoke('browser-widget');
        assert.deepEqual(unmounted, [view.mountId]);
    } finally { stop(); }
});

test('Turn-0 binding tolerates missing chatMetadata and transient swipe_id mismatches', () => {
    const target = {};
    const ctx = {
        extensionSettings: {},
        chatId: 'turn0-fresh',
        characterId: 0,
        characters: [{ avatar: 'dusk.png' }],
        chat: [{ mes: '```html\n<!DOCTYPE html><html><body>Start</body></html>\n```', swipe_id: 2 }],
        eventSource: new EventEmitter(),
        eventTypes: Object.fromEntries(names.map(s => [s, s])),
    };
    const stop = installV2({ target, getContext: () => ctx });
    try {
        const api = target.__lpeV2Api;
        const id = api.bindMessage(0);
        assert.equal(Boolean(ctx.chatMetadata), true);
        assert.equal(id.characterId, 'dusk.png');
        assert.equal(ctx.chat[0].lpe_v2_kernel.swipes.length, 1);
    } finally {
        stop();
    }
});
