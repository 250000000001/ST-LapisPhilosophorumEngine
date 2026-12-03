import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../src/schema.js';
import { createLpeStateStore } from '../src/store.js';
import { importV1Journal } from '../src/v2/compat/v1Journal.js';

function fixture(count, context = {}, journalDepth = 200) {
    const messages = Array.from({ length: count }, () => ({ mes: 'turn', swipe_id: 0 }));
    const metadata = {};
    const store = createLpeStateStore({ journalDepth, adapter: {
        getChat: () => messages, getMeta: () => metadata, saveMeta() {}, applyContext: () => context,
    } });
    return { messages, metadata, store };
}

test('v1 store projections match for both swipe selections with an interleaved manual edit', () => {
    const context = { isTurnAdvance: false };
    const { store, messages, metadata } = fixture(2, context);
    const base = emptyState();
    base.world.loc = '港';
    store.recordSnapshot(0, base);
    const left = store.recordDelta(1, { world: { room: 'left' }, inv: { inv: 'coin' } });
    const edit = store.addUserEdit({ story_notes: { seeds: 'manual' } }, { targetSeq: left.seq });
    const right = store.recordDelta(1, { world: { room: 'right' } }, { swipe: 1 });
    const disabled = store.addUserEdit({ inv: { inv: 'disabled' } });
    store.setDisabled(disabled.id, true);
    store.patchCardVars({ 人物: { 運: 5 } });

    for (const swipe of [0, 1]) {
        messages[1].swipe_id = swipe;
        const expected = store.getState();
        const before = structuredClone({ metadata, messages });
        const result = importV1Journal(metadata, messages, context);
        assert.deepEqual(result.swipe, expected);
        assert.deepEqual(result.chat.card_vars, store.getCardVars());
        assert.deepEqual(result.warnings, []);
        assert.ok(result.swipes.every(step => step.entryId !== disabled.id));
        const alt = result.swipes.find(step => step.entryId === right.id);
        assert.equal(result.swipes[alt.parent].entryId, edit.id);
        assert.equal(alt.state.story_notes.seeds, 'manual');
        assert.equal(alt.state.inv.inv, '');
        result.swipe.world.loc = 'detached';
        result.chat.card_vars.人物.運 = -1;
        assert.deepEqual({ metadata, messages }, before);
    }
});

test('reconciled v1 orphans remain active after their source messages disappear', () => {
    const { store, messages, metadata } = fixture(3);
    const orphan = store.recordDelta(0, { world: { room: 'orphan room' } });
    store.recordDelta(1, { inv: { titles: 'scholar' } });
    store.recordDelta(2, { world: { loc: 'archive' } });
    messages.shift();
    assert.equal(store.reconcile().orphaned[0].id, orphan.id);
    const result = importV1Journal(metadata, messages);
    assert.deepEqual(result.swipe, store.getState());
    assert.equal(result.swipe.world.room, 'orphan room');
    assert.equal(result.swipes[0].entryId, orphan.id);
});

test('compacted journal imports the rollback checkpoint and canonical or Vexa message stamps', () => {
    const { store, messages, metadata } = fixture(3, {}, 1);
    for (let i = 0; i < 3; i++) store.recordDelta(i, { world: { loc: String(i) } });
    store.patchCardVars({ legacy: 9 });
    const legacy = { vexa_state: structuredClone(metadata.lpe_state) };
    const legacyMessages = messages.map(m => ({ swipe_id: m.swipe_id,
        extra: { vexa_seq: m.extra.lpe_seq, vexa_uid: m.extra.lpe_uid } }));
    const before = structuredClone(legacy);
    const result = importV1Journal(legacy, legacyMessages);
    assert.deepEqual(result.swipe, store.getState());
    assert.deepEqual(result.checkpoint, metadata.lpe_state.checkpoint);
    assert.equal(result.swipes[0].parent, null);
    assert.deepEqual(result.warnings, [{ code: 'vexa-state-alias' }]);
    assert.deepEqual(result.chat.card_vars, { legacy: 9 });
    assert.deepEqual(legacy, before);
    assert.deepEqual(importV1Journal(metadata.lpe_state).swipe, result.swipe);
});

test('raw and wrapped v1 snapshots import directly with detached rollback and chat projections', () => {
    const state = emptyState();
    state.world.loc = '海辺';
    const raw = { ...state, card_vars: { 運: 4 } };
    const direct = importV1Journal(raw);
    const wrapped = importV1Journal({ snapshot: state, cardVars: { 運: 4 } });
    assert.deepEqual(direct, wrapped);
    assert.deepEqual(direct.swipe, state);
    assert.equal(direct.active, null);
    assert.deepEqual(direct.swipes, []);
    assert.equal(direct.checkpoint.seq, 0);
    assert.equal(direct.chat.card_vars.運, 4);
    direct.checkpoint.state.world.loc = 'changed';
    assert.equal(raw.world.loc, '海辺');
});

test('invalid v1 envelopes and malformed entries yield diagnostics without mutating metadata', () => {
    for (const [input, code] of [
        [null, 'invalid-root'],
        [{ lpe_state: { v: 7 } }, 'invalid-root'],
        [{ journal: 'invalid' }, 'invalid-journal'],
        [{ card_vars: [] }, 'invalid-card-vars'],
        [{ journal: [null] }, 'invalid-entry'],
        [{ journal: [{ seq: 1, uid: 'u', kind: 'snapshot' }] }, 'invalid-payload'],
    ]) {
        const before = structuredClone(input);
        const result = importV1Journal(input);
        assert.ok(result.warnings.some(w => w.code === code));
        assert.deepEqual(input, before);
    }
});
