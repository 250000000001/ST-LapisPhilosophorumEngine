import test from 'node:test';
import assert from 'node:assert/strict';
import { createHost } from '../src/v2/index.js';
import { fingerprint } from '../src/v2/generation/envelope.js';
import { WIDGET_BRIDGE_CHANNEL } from '../src/v2/widgets/bridge.js';

const root = { chatId: 'chat', messageId: 'turn-zero', swipeId: 'root', characterId: 'hero' };
const alternative = { ...root, swipeId: 'alternative' };
const manifest = {
    id: 'stage-test', version: '1.0.0', engine: '*', digest: 'sha256:' + 'a'.repeat(64),
    provides: [], requires: {}, conflicts: [], capabilities: ['state.write', 'state.read', 'state.propose'],
    scopes: ['swipe', 'chat'], overlays: [], uiMounts: [],
    schemas: [{ version: 1, paths: {
        '/world': { scope: 'swipe', type: 'object' },
        '/world/hp': { scope: 'swipe', type: 'integer', default: 10 },
        '/world/location': { scope: 'swipe', type: 'string', default: '' },
        '/world/flag': { scope: 'swipe', type: 'boolean', default: false },
        '/world/choices': { scope: 'swipe', type: 'array', default: ['first'] },
        '/world/choices/*': { scope: 'swipe', type: 'string' },
        '/world/角色~1气力': { scope: 'swipe', type: 'integer', default: 5 },
        '/world/_secret': { scope: 'swipe', type: 'string', default: 'private-origin' },
        '/campaign': { scope: 'chat', type: 'integer', default: 0 },
    } }],
};

function register(api) {
    api.registerPackage(manifest);
    for (const cap of manifest.capabilities) api.grant(manifest.id, cap);
    const generation = api.generation;
    for (const [scope, prefix, producerId, priority] of [
        ['swipe', '/world/hp', 'clerk', 10],
        ['swipe', '/world/hp', 'inline_lpe', 20],
        ['swipe', '/world/hp', 'inline_mvu', 5],
        ['swipe', '/world/location', 'clerk', 10],
        ['swipe', '/world/flag', 'inline_mvu', 10],
        ['swipe', '/world/choices', 'inline_mvu', 10],
        ['swipe', '/world/角色~1气力', 'inline_snapshot', 10],
        ['swipe', '/world/_secret', 'inline_lpe', 10],
        ['chat', '/campaign', 'clerk', 10],
    ]) generation.registerAuthority({ scope, prefix, producerId, priority });
}

function setup(options = {}) {
    const events = [];
    const host = createHost({ ...options, persist: event => events.push(event) });
    register(host.api);
    host.api.open(root);
    const { api } = host;
    const { generation } = api;
    const catalog = api.lore.registerCatalog('river', [{ id: 'sticky', key: ['river'], sticky: 2, content: 'A ford nearby.' }]);
    const compose = messages => generation.composePrompt({ identity: root, messages, lore: { catalog } });
    return { ...host, generation, events, catalog, compose };
}

const tail = (hp = 12) => 'A quiet river.<lpe_tail><lpe_receipt>delta: {"world":{"hp":' +
    hp + '}}</lpe_receipt></lpe_tail><!-- GFX_END -->';
const story = { role: 'user', content: 'Approach the river.' };
const commits = events => events.filter(event => event.type === 'commit');
const output = (api, record, text = tail()) => api.generation.processOutput({ generationId: record.generationId, text });
const worker = (api, record, textHash, observation, extra = {}) => api.generation.submitProposal({
    ...record, textHash, idempotencyKey: 'worker:1', observation, ...extra,
});

test('envelope observes LPE, Vexa, XML snapshots and MVU, but removes reasoning and incomplete markup', () => {
    const { generation } = setup();
    const text = 'Prose <think>private <lpe_tail>inner</lpe_tail></think><thinking>more</thinking>' +
        '<internal_states><state:world>位置: 山口</state:world></internal_states>' +
        '<vexa_tail><vexa_receipt>world_sim: move\ntracker_propose: caravan</vexa_receipt>' +
        '<state:vent>weather note</state:vent></vexa_tail><!-- GFX_END -->' +
        '<UpdateVariable><Analysis>draft</Analysis><JSONPatch>[{"op":"delta","path":"/角色","value":2},' +
        '{"op":"add","path":"/tag","value":"</JSONPatch>"}]</JSONPatch></UpdateVariable><update>[{"op":"remove","path":"/old"}]</update>';
    const envelope = generation.parseEnvelope(text);
    assert.equal(envelope.visibleText, 'Prose');
    assert.deepEqual(envelope.reasoning, ['private <lpe_tail>inner</lpe_tail>', 'more']);
    assert.match(envelope.inlineSnapshot.raw, /山口/);
    assert.deepEqual(envelope.lpeTail, {
        receipt: [{ name: 'world_sim', value: 'move' }, { name: 'tracker_propose', value: 'caravan' }],
        vent: 'weather note', hasGfxEnd: true, legacyAliasUsed: true,
    });
    assert.equal(envelope.updateVariable[0].analysis, 'draft');
    assert.equal(envelope.updateVariable[0].patches[0].commands[1].value, '</JSONPatch>');
    assert.equal(envelope.updateVariable[1].patches[0].commands[0].path, '/old');
    assert.equal(envelope.textHash, fingerprint(text));
    assert(Object.isFrozen(envelope.updateVariable[0].patches[0].commands));
    for (const partial of ['<lpe_ta', '<UpdateVariable', '<think> unfinished', '<lpe_tail><lpe_receipt>delta: ',
        '<!-- GFX_EN', '<!-- GFX_END --', '<internal_states>unfinished']) {
        const streamed = generation.parseEnvelope('Safe prose ' + partial);
        assert.equal(streamed.visibleText, 'Safe prose');
        assert.equal(streamed.incomplete, true);
        assert.equal(streamed.lpeTail, null);
    }
    assert.equal(generation.parseEnvelope(tail()).lpeTail.legacyAliasUsed, false);

    const mention = '<lpe_tail>keep this instruction</lpe_tail>';
    const history = [{ role: 'system', content: mention }, { role: 'user', content: mention },
        { role: 'assistant', content: 'Reply ' + mention }];
    const filtered = generation.stripHistory(history);
    assert.deepEqual(filtered.map(m => m.content), [mention, mention, 'Reply']);
    assert.equal(history[2].content, 'Reply ' + mention);
});

test('prompt composition preserves instructions, orders and budgets contributions and stays pure', () => {
    const { generation, api, catalog, events } = setup();
    const messages = [{ role: 'system', content: 'Literal <lpe_tail>instruction</lpe_tail>' },
        story, { role: 'assistant', content: 'A crossing <think>secret</think>.' }];
    const contributions = [
        { id: 'loser', source: 'memory', priority: 1, content: 'discard me', dedupeKey: 'memory' },
        { id: 'memory', source: 'st-lpe-dynamic-memory', slot: 'at_depth', depth: 1,
            priority: 10, role: 'system', content: '<lpe_dynamic_memory>A ford</lpe_dynamic_memory>', dedupeKey: 'memory' },
        { id: 'prefix', source: 'world', slot: 'before_char', order: 1, content: 'Opening note' },
        { id: 'oversize', source: 'memory', content: 'x'.repeat(600), maxChars: 8 },
        { id: 'last', source: 'world', slot: 'tail', content: 'Closing note' },
    ];
    const opts = { identity: root, messages, contributions, lore: { catalog },
        maxChars: 480, maxTokens: 160, profiles: [{ id: 'test', rules: [
            { id: 'crossing', passes: ['prompt'], pattern: 'A crossing', replace: 'A bridge' },
        ] }] };
    const prompt = generation.composePrompt(opts);
    const second = generation.composePrompt({ ...opts, contributions: [...contributions].reverse() });
    assert.deepEqual(prompt, second);
    const contents = prompt.messages.map(message => message.content);
    assert(contents.includes(messages[0].content));
    assert(contents.some(content => content.includes('A bridge')));
    assert(!contents.join('').includes('private-origin'));
    assert(contents.indexOf(contributions[1].content) < contents.findIndex(content => content.includes('A bridge')));
    assert.equal(contents.at(-1), 'Closing note');
    assert(prompt.trace.some(entry => entry.code === 'DUPLICATE_CONTRIBUTION'));
    assert(prompt.trace.some(entry => entry.id === 'oversize' && entry.code === 'BUDGET'));
    assert(prompt.budget.usedChars <= 480 && prompt.budget.usedTokens <= 160);
    assert.equal(prompt.stagedTriggerState.entries.sticky.activations, 1);
    assert.deepEqual(api.lore.resolveActivation({ identity: root, catalog, turnIndex: 1 }).entries, []);
    assert.equal(events.length, 1);
});

test('abort and quiet/preview modes leave the journal, simulation clock and lore unchanged', () => {
    const { api, generation, compose, catalog, events } = setup();
    const prompt = compose([story]);
    const attempt = generation.beginGeneration({ identity: root, generationId: 'aborted', prompt });
    const { textHash } = output(api, attempt);
    assert(generation.abortGeneration(attempt.generationId).ok);
    assert.equal(worker(api, attempt, textHash, { world: { location: 'late' } }).code, 'ABORTED');
    assert.equal(generation.acceptGeneration(attempt.generationId, { textHash }).code, 'ABORTED');
    for (const mode of ['quiet_review', 'preview']) {
        const record = generation.beginGeneration({ identity: root, generationId: mode, mode, prompt });
        const result = output(api, record, tail() + '<think>review notes</think>');
        assert.deepEqual(result.envelope.reasoning, ['review notes']);
        assert.equal(worker(api, record, result.textHash, { world: { location: 'denied' } }).code, 'MODE_EXCLUDED');
        assert.equal(generation.acceptGeneration(mode, { textHash: result.textHash }).code, 'MODE_EXCLUDED');
    }
    assert.equal(commits(events).length, 0);
    assert.equal(api.simulationRevision(root), 0);
    assert.deepEqual(api.lore.resolveActivation({ identity: root, catalog, turnIndex: 1 }).entries, []);
});

test('an aborted attempt retries under a new ID and commits exactly once', () => {
    const { api, generation, compose, catalog, events } = setup();
    const prompt = compose([story]);
    const first = generation.beginGeneration({ identity: root, generationId: 'first', prompt });
    output(api, first, tail(99));
    generation.abortGeneration(first.generationId);
    const retry = generation.retryProposal(first.generationId, { generationId: 'second', prompt });
    assert.equal(retry.retryOf, first.generationId);
    assert.equal(retry.attempt, 2);
    assert.equal(retry.mode, 'retry');
    const { textHash } = output(api, retry);
    const accepted = generation.acceptGeneration(retry.generationId, { textHash });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.simulationRevision, 1);
    assert.equal(api.read(root, 'swipe', '/world/hp'), 12);
    assert.equal(commits(events).length, 1);
    assert.equal(api.lore.resolveActivation({ identity: root, catalog, turnIndex: 1 }).trace[0].reason, 'sticky');
    assert.equal(generation.acceptGeneration(retry.generationId, { textHash }).code, 'ALREADY_ACCEPTED');
    assert.equal(commits(events).length, 1);
});

test('editing assistant text rejects stale producer correlations and acceptance', () => {
    const { api, generation, lifecycle, events } = setup();
    const record = generation.beginGeneration({ identity: root, generationId: 'edit' });
    const { textHash } = output(api, record);
    assert.equal(generation.acceptGeneration(record.generationId, { textHash, currentText: 'edited' }).code, 'STALE_TEXT');
    assert.equal(worker(api, record, fingerprint('edited'), { world: { location: 'stale' } }).code, 'STALE_TEXT');
    lifecycle('MESSAGE_EDITED', { identity: root, revision: 0 });
    assert.equal(worker(api, record, textHash, { world: { location: 'late' } }).code, 'STALE_TEXT');
    assert(generation.getTrace(record.generationId).some(entry => entry.code === 'STALE_TEXT' && entry.producerId === 'clerk'));
    assert.equal(commits(events).length, 0);
    assert.equal(api.simulationRevision(root), 0);
});

test('historic swipe selection permanently invalidates old attempts and rollback restores accepted state', () => {
    const { api, lifecycle, generation, events } = setup();
    api.open(alternative);
    const first = generation.beginGeneration({ identity: root, generationId: 'first-swipe' });
    const firstOutput = output(api, first);
    assert.equal(generation.acceptGeneration(first.generationId, firstOutput).ok, true);
    const late = generation.beginGeneration({ identity: root, generationId: 'late' });
    const { textHash } = output(api, late);
    lifecycle('MESSAGE_SWIPED', { identity: alternative, revision: 0 });
    assert.equal(worker(api, late, textHash, { world: { location: 'stale' } }).code, 'STALE_SWIPE');
    assert.equal(api.read(alternative, 'swipe', '/world/hp'), 10);
    lifecycle('MESSAGE_SWIPED', { identity: root, revision: 1 });
    assert.equal(generation.acceptGeneration(late.generationId, { textHash }).code, 'STALE_SWIPE');
    assert(api.rollback(root, { expectedRevision: 1, key: 'rewind', toRevision: 0 }).ok);
    assert.equal(api.read(root, 'swipe', '/world/hp'), 10);
    assert.equal(commits(events).length, 1);
});

test('simultaneous LPE, Clerk, MVU and XML outputs arbitrate CJK-safe paths into one commit', () => {
    const { api, generation, events } = setup();
    const record = generation.beginGeneration({ identity: root, generationId: 'parallel', enableMvu: true });
    const text = tail().replace('</lpe_receipt>', '\ndelta: {"world":{"_secret":"denied"}}</lpe_receipt>') +
        '<internal_states><state:world>{"角色/气力":7}</state:world></internal_states>' +
        '<UpdateVariable><JSONPatch>[{"op":"replace","path":"/world/hp","value":80},' +
        '{"op":"replace","path":"/world/flag","value":true},{"op":"insert","path":"/world/choices/0","value":"new"}]' +
        '</JSONPatch></UpdateVariable>';
    const { textHash } = output(api, record, text);
    const observation = { world: { hp: 60, location: '山海' } };
    assert.equal(worker(api, record, textHash, observation).ok, true);
    assert.equal(worker(api, record, textHash, observation).code, 'DUPLICATE_KEY');
    const receipt = generation.acceptGeneration(record.generationId, { textHash });
    assert.equal(receipt.ok, true);
    assert.deepEqual(api.read(root, 'swipe', '/world'), {
        _secret: 'private-origin', choices: ['new', 'first'], flag: true, hp: 12, location: '山海', '角色/气力': 7,
    });
    assert.equal(api.revision(root), 1);
    assert.equal(api.simulationRevision(root), 1);
    assert.equal(commits(events).length, 1);
    const trace = generation.getTrace(record.generationId);
    assert.equal(trace.filter(entry => entry.code === 'AUTHORITY_LOST' && entry.path === '/world/hp').length, 2);
    assert(trace.some(entry => entry.code === 'WRITE_DENIED' && entry.path === '/world/_secret'));
    assert.equal(receipt.receipts.reduce((sum, item) => sum + item.accepted, 0), 5);
    assert.equal(api.read(root, 'resolved', '/lpe-generation'), undefined);
    assert.doesNotMatch(JSON.stringify(commits(events)), /denied/);
});

test('two ready attempts on the same revision allow a single winner even without domain output', () => {
    const { api, generation, events } = setup();
    const a = generation.beginGeneration({ identity: root, generationId: 'a' });
    const b = generation.beginGeneration({ identity: root, generationId: 'b' });
    const aOutput = output(api, a, 'Visible prose only.');
    const bOutput = output(api, b, 'A competing reply.');
    assert.equal(generation.acceptGeneration(a.generationId, aOutput).ok, true);
    assert.equal(generation.acceptGeneration(b.generationId, bOutput).code, 'STALE_REVISION');
    assert.equal(api.read(root, 'swipe', '/world/hp'), 10);
    assert.equal(api.simulationRevision(root), 1);
    assert.equal(commits(events).length, 1);
});

test('shared stamps are checked at staging and acceptance and rejected batches publish nothing', () => {
    const { api, generation, events } = setup();
    api.open(alternative);
    const record = generation.beginGeneration({ identity: root, generationId: 'shared' });
    const { textHash } = output(api, record);
    const observation = [{ op: 'set', path: '/campaign', scope: 'chat', value: 3 }];
    assert.equal(worker(api, record, textHash, observation, { sharedRevisions: { chat: 8 } }).code, 'STALE_SCOPE');
    assert.equal(worker(api, record, textHash, observation).ok, true);
    assert(api.propose({ identity: alternative, owner: manifest.id, scope: 'chat', expectedRevision: 0,
        expectedScopeRevision: 0, key: 'other', commands: observation }).ok);
    assert.equal(generation.acceptGeneration(record.generationId, { textHash }).code, 'STALE_SCOPE');
    assert.equal(api.revision(root), 0);
    assert.equal(api.simulationRevision(root), 0);
    assert.equal(commits(events).length, 1);
});

test('invalid authorized changes leave no journal, lore or partial mutations and can retry', () => {
    const { api, generation, compose, catalog, events } = setup();
    const prompt = compose([story]);
    const record = generation.beginGeneration({ identity: root, generationId: 'bad', prompt });
    const { textHash } = output(api, record);
    assert.equal(worker(api, record, textHash, { world: { location: 123 } }).ok, true);
    assert.equal(generation.acceptGeneration(record.generationId, { textHash }).code, 'INVALID_PROPOSAL');
    assert.equal(api.read(root, 'swipe', '/world/hp'), 10);
    assert.equal(api.simulationRevision(root), 0);
    assert.equal(commits(events).length, 0);
    assert.deepEqual(api.lore.resolveActivation({ identity: root, catalog, turnIndex: 1 }).entries, []);
    const retry = generation.retryProposal(record.generationId, { generationId: 'corrected', prompt });
    const fixed = output(api, retry);
    assert.equal(generation.acceptGeneration(retry.generationId, fixed).ok, true);
    assert.equal(commits(events).length, 1);
});

test('checkpoint plus suffix reload preserves accepted state, trigger state and generation identity', () => {
    const records = new Map();
    const shared = [];
    const chatStorage = {
        shared,
        read: id => records.get(id),
        write(id, record, heads, expected) {
            const old = records.get(id);
            assert.equal(expected, (old?.checkpoint?.sequence ?? 0) + (old?.events.length ?? 0));
            records.set(id, structuredClone(record));
        },
    };
    const first = createHost({ chatStorage });
    register(first.api);
    const { api } = first;
    api.open(root);
    for (let i = 0; i < 64; i++) {
        const id = 'accepted-' + i;
        const context = api.generation.composePrompt({ identity: root, messages: [story], turnIndex: i });
        const record = api.generation.beginGeneration({ identity: root, generationId: id, prompt: context });
        const result = output(api, record, tail(11 + i));
        assert.equal(api.generation.acceptGeneration(id, result).ok, true);
    }
    const catalog = api.lore.registerCatalog('trigger', [{ id: 'ridge', key: ['river'], sticky: 2, content: 'ford' }]);
    const prompt = api.generation.composePrompt({ identity: root, messages: [story], turnIndex: 65, lore: { catalog } });
    const last = api.generation.beginGeneration({ identity: root, generationId: 'reload', prompt });
    const result = output(api, last, tail(90));
    assert.equal(api.generation.acceptGeneration(last.generationId, result).ok, true);
    const saved = records.get(root.chatId);
    assert(saved.checkpoint);
    assert.equal(saved.events.length, 2);
    const after = createHost({ chatStorage }).api;
    register(after);
    assert.deepEqual(after.read(root, 'swipe'), api.read(root, 'swipe'));
    assert.equal(after.simulationRevision(root), 65);
    assert.equal(after.lore.resolveActivation({ identity: root, catalog, turnIndex: 66 }).trace[0].reason, 'sticky');
    assert.throws(() => after.generation.beginGeneration({ identity: root, generationId: 'reload' }), /Duplicate generation ID/);
});

test('accepted generation pushes authorized widget state, refreshes revision and rollback blocks stale work', () => {
    const { api, generation, catalog, compose, events } = setup();
    api.widgets.registerWidget({ id: 'test-widget', packageId: manifest.id, html: '<p>Widget</p>',
        capabilities: ['state.read', 'state.propose'], readPaths: ['/world/hp'], proposePaths: ['/world/hp'] });
    const pushes = [];
    const source = {};
    const mount = api.widgets.mount({ widgetId: 'test-widget', identity: root, source, postToWidget: message => pushes.push(message) });
    const rpc = (method, payload) => api.widgets.handleRpc({
        token: mount.token, channel: WIDGET_BRIDGE_CHANNEL, method, payload, id: 'g-widget',
    }, { source });
    assert.equal(rpc('state.subscribe', { scope: 'swipe', path: '/world' }).ok, true);
    const record = generation.beginGeneration({ identity: root, generationId: 'widget', prompt: compose([story]) });
    const result = output(api, record);
    assert.equal(generation.acceptGeneration(record.generationId, result).ok, true);
    const push = pushes.find(message => message.event === 'state');
    assert.deepEqual(push.payload, { hp: 12 });
    assert.equal(push.branchRevision, 1);
    assert.equal(api.lore.resolveActivation({ identity: root, catalog, turnIndex: 1 }).trace[0].reason, 'sticky');
    assert.equal(commits(events).length, 1);
    assert.equal(api.simulationRevision(root), 1);
    const commands = { op: 'set', path: '/world/hp', value: 14 };
    assert.equal(rpc('state.propose', { branchRevision: 0, commands }).code, 'STALE_REVISION');
    assert.equal(rpc('state.propose', { branchRevision: 1, commands }).ok, true);
    const late = generation.beginGeneration({ identity: root, generationId: 'pre-rollback' });
    const lateOutput = output(api, late);
    assert(api.rollback(root, { expectedRevision: 2, key: 'rollback-widget', toRevision: 0 }).ok);
    assert.equal(api.read(root, 'swipe', '/world/hp'), 10);
    assert.equal(api.lore.resolveActivation({ identity: root, catalog, turnIndex: 1 }).entries.length, 0);
    assert.equal(rpc('state.propose', { branchRevision: 2, commands }).code, 'STALE_REVISION');
    assert.equal(worker(api, late, lateOutput.textHash, { world: { location: 'late' } }).code, 'STALE_REVISION');
});

test('custom output adapters cannot write another package namespace and MVU is opt-in', () => {
    const { api, generation, events } = setup();
    const custom = { ...manifest, id: 'sibling', capabilities: ['state.write'], schemas: [{ version: 1, paths: {
        '/extra': { scope: 'swipe', type: 'integer', default: 0 },
    } }] };
    api.registerPackage(custom);
    api.grant(custom.id, 'state.write');
    generation.registerAdapter('sibling-rule', value => [
        { op: 'set', path: '/extra', value }, { op: 'set', path: '/world/location', value: 'forbidden' },
    ], { owner: custom.id });
    generation.registerAuthority({ scope: 'swipe', prefix: '/extra', producerId: 'sibling-rule' });
    generation.registerAuthority({ scope: 'swipe', prefix: '/world/location', producerId: 'sibling-rule', priority: 20 });
    const record = generation.beginGeneration({ identity: root, generationId: 'custom' });
    const { textHash } = output(api, record, tail() +
        '<UpdateVariable><JSONPatch>[{"op":"replace","path":"/world/flag","value":true}]</JSONPatch></UpdateVariable>');
    assert.equal(generation.stageProposal({ ...record, textHash, producerId: 'sibling-rule',
        idempotencyKey: 'rule:1', observation: 22 }).ok, true);
    assert.equal(generation.acceptGeneration(record.generationId, { textHash }).ok, true);
    assert.equal(api.read(root, 'swipe', '/extra'), 22);
    assert.equal(api.read(root, 'swipe', '/world/location'), '');
    assert.equal(api.read(root, 'swipe', '/world/flag'), false);
    assert.equal(commits(events).length, 1);
    assert(generation.getTrace(record.generationId).some(entry => entry.code === 'WRITE_DENIED'));
    assert(generation.getTrace(record.generationId).some(entry => entry.code === 'MVU_DISABLED'));
    generation.clearTrace();
    assert.deepEqual(generation.getTrace(), []);
});
