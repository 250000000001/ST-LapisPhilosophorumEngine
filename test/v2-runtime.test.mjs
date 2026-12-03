import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../src/v2/runtime/transaction.js';
import { createRegistry } from '../src/v2/schema/registry.js';

const first = { chatId: 'chat', messageId: 'message', swipeId: 'first', characterId: 'char' };
const second = { ...first, swipeId: 'second' };
const third = { ...first, messageId: 'third' };

function fixture(options = {}) {
    const registry = createRegistry();
    registry.register('demo', { version: 1, paths: {
        '/値': { scope: 'swipe', type: 'number', default: 1 },
        '/items': { scope: 'swipe', type: 'array', default: [] },
        '/items/*': { scope: 'swipe', type: 'string' },
        '/shared': { scope: 'chat', type: 'integer', default: 0 },
        '/profile': { scope: 'character', type: 'string', default: '' },
        '/setting': { scope: 'global', type: 'string', default: '' },
        '/draft': { scope: 'ephemeral', type: 'string' },
    } });
    return { registry, runtime: createRuntime({ registry, ...options }) };
}
function write(runtime, identity, key, value, extra = {}) {
    return runtime.propose({ identity, owner: 'demo', key, expectedRevision: runtime.revision(identity),
        commands: { op: 'replace', path: '/値', value }, ...extra });
}

test('forks inherit a precise ancestry revision and isolate sibling swipe projections', () => {
    const { runtime } = fixture();
    runtime.open(first);
    assert.equal(write(runtime, first, 'a', 4).ok, true);
    runtime.open(second, first);
    assert.deepEqual(runtime.ancestry(second), { identity: first, revision: 1 });
    assert.equal(write(runtime, first, 'b', 7).ok, true);
    assert.equal(runtime.read(second, 'swipe', '/値'), 4);
    runtime.open(third, { identity: first, revision: 0 });
    assert.equal(runtime.read(third, 'swipe', '/値'), 1);
    assert.equal(write(runtime, second, 'a', 12).ok, true);
    assert.equal(runtime.read(first, 'swipe', '/値'), 7);
    assert.throws(() => runtime.open({ ...first, characterId: 'different' }), /Immutable/);
});

test('retired swipe IDs stay tombstoned across array reindexing and replay', () => {
    const { runtime } = fixture();
    const swipes = [first, second];
    swipes.forEach(id => runtime.open(id));
    assert.equal(runtime.tombstone(swipes[0], { expectedRevision: 0, key: 'remove' }).ok, true);
    swipes.shift();
    assert.equal(write(runtime, swipes[0], 'edit', 10).ok, true);
    const restored = fixture().runtime;
    restored.replay(runtime.exportJournal());
    assert.equal(write(restored, first, 'resurrect', 10).code, 'TOMBSTONED');
    assert.throws(() => restored.read(first, 'swipe'), /TOMBSTONED/);
    assert.equal(restored.read(second, 'swipe', '/値'), 10);
});

test('partial multi-scope failure discards drafts, revision changes and idempotency keys', () => {
    const { runtime } = fixture();
    runtime.open(first);
    const proposal = { identity: first, owner: 'demo', expectedRevision: 0, key: 'k', expectedScopeRevision: 0,
        commands: [{ op: 'replace', path: '/shared', value: 2, scope: 'chat' },
            { op: 'replace', path: '/値', value: 'oops' }] };
    assert.equal(runtime.propose(proposal).ok, false);
    assert.equal(runtime.scopeRevision(first, 'chat'), 0);
    assert.equal(runtime.read(first, 'chat', '/shared'), 0);
    assert.equal(runtime.revision(first), 0);
    assert.equal(runtime.exportJournal().length, 1);
    proposal.commands[1].value = '5';
    const success = runtime.propose(proposal);
    assert.equal(success.ok, true);
    assert.equal(success.warnings.length, 1);
    assert.equal(runtime.propose(proposal).code, 'DUPLICATE_KEY');
    assert.equal(runtime.propose({ ...proposal, key: 'stale' }).code, 'STALE_REVISION');
});

test('shared revisions reject stale writes across sibling branches and wide scopes require policy', () => {
    const { runtime } = fixture({ allowPersistence: ({ scope }) => scope === 'character' });
    runtime.open(first);
    runtime.open(second);
    const update = { scope: 'chat', expectedScopeRevision: 0, commands: { op: 'delta', path: '/shared', value: 1 } };
    assert.equal(write(runtime, first, 'c1', 0, update).ok, true);
    assert.equal(write(runtime, second, 'c2', 0, update).code, 'STALE_SCOPE');
    assert.equal(runtime.read(second, 'resolved', '/shared'), 1);
    const character = { scope: 'character', expectedScopeRevision: 0, commands: { set: { profile: 'saved' } } };
    assert.equal(write(runtime, first, 'cc', 0, character).ok, true);
    assert.equal(runtime.read(second, 'character', '/profile'), 'saved');
    assert.equal(write(runtime, first, 'denied', 0, { scope: 'global', expectedScopeRevision: 0,
        commands: { set: { setting: 'x' } } }).code, 'PERSISTENCE_DENIED');
});

test('checkpoints reconstruct exact state, immutable ancestry and duplicate history with a journal suffix', () => {
    const { runtime } = fixture();
    runtime.open(first);
    write(runtime, first, 'first', 9);
    const point = runtime.checkpoint();
    runtime.open(second, first);
    write(runtime, second, 'child', 14);
    write(runtime, first, 'second', 4);
    const replay = fixture().runtime;
    replay.replay(JSON.parse(JSON.stringify(runtime.exportJournal().slice(point.sequence))), JSON.parse(JSON.stringify(point)));
    assert.deepEqual(replay.checkpoint(), runtime.checkpoint());
    assert.equal(write(replay, first, 'first', 8).code, 'DUPLICATE_KEY');
    assert.equal(replay.rollback(first, { expectedRevision: 2, toRevision: 1, key: 'undo' }).ok, true);
    assert.equal(replay.read(first, 'swipe', '/値'), 9);
    assert.equal(replay.read(second, 'swipe', '/値'), 14);
    assert.throws(() => { replay.read(first, 'swipe')['値'] = 0; }, TypeError);
});

test('out-of-order replay rejects the entire sequence and permits retry', () => {
    const { runtime } = fixture();
    runtime.open(first);
    write(runtime, first, 'a', 2);
    write(runtime, first, 'b', 3);
    const [a, b, c] = runtime.exportJournal();
    const fresh = fixture().runtime;
    assert.throws(() => fresh.replay([a, c, b]), /Out-of-order/);
    assert.equal(fresh.exportJournal().length, 0);
    assert.equal(fresh.replay([a, b, c]), 3);
});

test('ephemeral values never reach persisted events or checkpoints', () => {
    const events = [];
    const { runtime } = fixture({ persist: event => events.push(event) });
    runtime.open(first);
    assert.equal(write(runtime, first, 'local', 0, { scope: 'ephemeral',
        commands: { op: 'add', path: '/draft', value: 'transient-value' } }).ok, true);
    assert.equal(runtime.read(first, 'ephemeral', '/draft'), 'transient-value');
    const snapshot = runtime.checkpoint();
    assert.ok(!JSON.stringify([events, snapshot]).includes('transient-value'));
    const restored = fixture().runtime;
    restored.replay([], snapshot);
    assert.equal(restored.read(first, 'ephemeral', '/draft'), undefined);
    assert.equal(restored.revision(first), 1);
});

test('failed persistence is atomic and observers cannot veto committed events', () => {
    let blocked = true;
    const { runtime } = fixture({
        persist(event) { if (event.type === 'commit' && blocked) throw new Error('disk full'); },
        onCommit() { throw new Error('subscriber failed'); },
    });
    runtime.open(first);
    assert.equal(write(runtime, first, 'try', 11).message, 'disk full');
    assert.equal(runtime.revision(first), 0);
    blocked = false;
    assert.equal(write(runtime, first, 'try', 11).ok, true);
    assert.equal(runtime.read(first, 'swipe', '/値'), 11);
});

test('registering a schema after opening a branch seeds only newly declared defaults', () => {
    const { runtime, registry } = fixture();
    runtime.open(first);
    write(runtime, first, 'remove', 0, { commands: { op: 'remove', path: '/値' } });
    registry.register('late', { version: 1, paths: { '/late/count': { type: 'integer', scope: 'swipe', default: 5 } } });
    assert.equal(runtime.read(first, 'swipe', '/late/count'), 5);
    assert.equal(runtime.read(first, 'swipe', '/値'), undefined);
    runtime.open(second, first);
    assert.equal(runtime.read(second, 'swipe', '/late/count'), 5);
});

test('resolved root merges scopes while separate reads preserve their boundaries', () => {
    const { runtime } = fixture();
    runtime.open(first);
    assert.deepEqual(runtime.read(first, 'resolved'), { '値': 1, items: [], profile: '', setting: '', shared: 0 });
    assert.deepEqual(runtime.read(first, 'swipe'), { '値': 1, items: [] });
    assert.deepEqual(runtime.read({ ...runtime.open({ ...third, characterId: undefined }) }, 'resolved'),
        { '値': 1, items: [], setting: '', shared: 0 });
});

test('corrupt checkpoint data cannot leak a temporary draft or publish a partial restore', () => {
    const { runtime } = fixture();
    runtime.open(first);
    write(runtime, first, 'entry', 5);
    runtime.open(second, first);
    for (const corrupt of [
        snap => { snap.branches[0].keys = []; },
        snap => { snap.branches[0].parent = snap.branches[1].parent; },
        snap => { snap.buckets[0][1].state['値'] = 99; },
        snap => { snap.buckets[0][0] = JSON.stringify(['ephemeral', 'orphan']); },
        snap => { snap.sequence++; },
    ]) {
        const snapshot = structuredClone(runtime.checkpoint());
        corrupt(snapshot);
        const fresh = fixture().runtime;
        assert.throws(() => fresh.replay([], snapshot), /checkpoint/i);
        assert.equal(fresh.exportJournal().length, 0);
        assert.doesNotThrow(() => fresh.replay([], runtime.checkpoint()));
    }
});

test('retained checkpoints are bounded and read-only', () => {
    const { runtime } = fixture();
    runtime.open(first);
    for (let i = 0; i < 10; i++) {
        write(runtime, first, String(i), i);
        runtime.checkpoint();
    }
    const retained = runtime.checkpoints();
    assert.equal(retained.length, 8);
    assert.equal(retained[0].sequence, 4);
    assert.throws(() => retained.pop(), TypeError);
    assert.throws(() => { retained[0].branches[0].revision = 0; }, TypeError);
});

test('simulation revision survives ephemeral transactions and checkpoint replay', () => {
    const { runtime } = fixture();
    runtime.open(first);
    write(runtime, first, 'durable', 2);
    const simulationRevision = runtime.simulationRevision(first);
    write(runtime, first, 'ephemeral', null, { scope: 'ephemeral',
        commands: { op: 'set', path: '/draft', value: 'draft' } });
    assert.equal(runtime.revision(first), 2);
    assert.equal(runtime.simulationRevision(first), simulationRevision);
    const restored = fixture().runtime;
    restored.replay([], runtime.checkpoint());
    assert.equal(restored.simulationRevision(first), simulationRevision);
    assert.equal(restored.revision(first), 2);
    assert.equal(restored.read(first, 'ephemeral', '/draft'), undefined);
});
