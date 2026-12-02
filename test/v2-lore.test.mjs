import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHost } from '../src/v2/index.js';
import { installV2 } from '../src/v2/sillyTavern.js';
import {
    POSITION,
    SELECTIVE_LOGIC,
    createCatalog,
    evaluatePredicate,
    applyOverlays,
} from '../src/v2/lore/catalog.js';
import { resolveActivation } from '../src/v2/lore/activation.js';
import {
    validateRuleProfile,
    resolveRuleProfiles,
    applyDisplayPipeline,
    applyPromptPipeline,
} from '../src/v2/lore/displayPipeline.js';
import {
    getScopeVar,
    filterVisibleState,
    summarizeJournalDiffs,
    formatJournalDiffs,
    formatVisibleState,
    projectPrompt,
} from '../src/v2/lore/promptProjection.js';

function stSession() {
    const names = [
        'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED',
        'MESSAGE_SWIPE_DELETED', 'CHAT_CHANGED', 'CHAT_RENAMED', 'GENERATION_STARTED',
        'WORLDINFO_ENTRIES_LOADED',
    ];
    const target = { __lpeApi: { version: 1 } };
    const ctx = {
        extensionSettings: {},
        chatMetadata: {},
        chatId: 'lore-chat',
        characterId: 0,
        characters: [{ avatar: 'alice.png' }],
        chat: [{ mes: 'opening' }, { swipes: ['branch A', 'branch B'], swipe_id: 0 }],
        eventSource: new EventEmitter(),
        eventTypes: Object.fromEntries(names.map(s => [s, s])),
    };
    return { target, ctx, options: { target, getContext: () => ctx, saveChat() {}, saveSettings() {} } };
}

test('catalog preserves ST metadata immutably while DLC and state-gated overlays project cleanly', () => {
    const rawBook = {
        entries: {
            0: {
                uid: 101,
                comment: 'Base Harbor',
                content: 'Mist clings to Harbor Nine.',
                disable: false,
                constant: true,
                position: 0,
                order: 50,
                key: ['harbor'],
                tags: ['core'],
            },
            1: {
                uid: 102,
                comment: 'DLC Blood Moon',
                content: 'The Blood Moon awakens the drowned watch.',
                disable: true,
                position: 4,
                depth: 2,
                role: 0,
                order: 80,
                key: ['moon'],
                keysecondary: ['night', 'tide'],
                selectiveLogic: 3,
                sticky: 4,
                cooldown: 10,
                probability: 50,
                vectorized: true,
                preventRecursion: true,
                excludeRecursion: false,
                group: 'weather-moon',
                tags: ['dlc-horror'],
            },
        },
    };
    const snapshot = structuredClone(rawBook);
    const catalog = createCatalog('world-main', rawBook);
    assert.equal(catalog.count, 2);
    assert.equal(catalog.byId['102'].enabled, false);
    assert.equal(catalog.byId['102'].position, POSITION.AT_DEPTH);
    assert.equal(catalog.byId['102'].selectiveLogic, SELECTIVE_LOGIC.AND_ALL);
    assert.throws(() => { catalog.byId['101'].content = 'mutated'; }, TypeError);

    const state = { 地区: { 阶段: 'blood-moon' }, tension: 7 };
    assert.equal(evaluatePredicate({
        all: [
            { path: '/地区/阶段', op: 'eq', value: 'blood-moon' },
            { path: '/tension', op: 'gte', value: 5 },
        ],
    }, state), true);

    const overlays = [
        {
            id: 'dlc-horror-pack',
            owner: 'horror-pkg',
            profile: 'horror',
            conflictGroup: 'season-theme',
            priority: 10,
            when: { path: '/tension', op: 'gte', value: 5 },
            enableTags: ['dlc-horror'],
            operations: [
                { target: { id: '102' }, set: { order: 120, probability: 100 } },
                {
                    op: 'addEntry',
                    entry: { id: 'extra-omen', content: 'Red gulls circle above.', constant: true, order: 40 },
                },
            ],
        },
        {
            id: 'cozy-pack',
            owner: 'cozy-pkg',
            profile: 'cozy',
            conflictGroup: 'season-theme',
            disableIds: ['101'],
        },
    ];
    const overlaySnap = structuredClone(overlays);

    assert.throws(() => applyOverlays(catalog, overlays), /conflict group/i);
    assert.throws(() => applyOverlays(catalog, [
        { id: 'a', requires: ['missing-dep'] },
    ]), /dependency/i);
    assert.throws(() => applyOverlays(catalog, [
        { id: 'a', conflicts: ['b'] },
        { id: 'b' },
    ]), /conflict/i);

    const projected = applyOverlays(catalog, overlays, {
        readState: (_scope, path) => state[path.split('/')[1]]?.[path.split('/')[2]] ?? state[path.slice(1)],
        activeProfiles: ['horror'],
    });
    assert.deepEqual(rawBook, snapshot);
    assert.deepEqual(overlays, overlaySnap);
    assert.equal(catalog.byId['102'].enabled, false);
    assert.equal(projected.byId['102'].enabled, true);
    assert.equal(projected.byId['102'].order, 120);
    assert.equal(projected.byId['extra-omen'].constant, true);
    assert.deepEqual(projected.appliedOverlays, ['dlc-horror-pack']);
    assert.deepEqual(projected.skippedOverlays, [{ id: 'cozy-pack', reason: 'inactive-profile' }]);
});

test('activation handles selectiveLogic 0..3, whole-word/CJK, recursion caps, groups, vectors and budget', () => {
    const catalog = createCatalog('logic-test', [
        { id: 's0', key: ['gate'], keysecondary: ['alpha', 'beta'], selectiveLogic: 0, order: 10, content: 'S0' },
        { id: 's1', key: ['gate'], keysecondary: ['alpha', 'beta'], selectiveLogic: 1, order: 20, content: 'S1' },
        { id: 's2', key: ['gate'], keysecondary: ['alpha', 'omega'], selectiveLogic: 2, order: 30, content: 'S2' },
        { id: 's3', key: ['gate'], keysecondary: ['alpha', 'gamma'], selectiveLogic: 3, order: 40, content: 'S3' },
        { id: 'word', key: ['cat', '炎龙'], matchWholeWords: true, order: 45, content: 'WORD' },
        { id: 'rx', key: ['/^Turn:\\s*\\d+/im'], order: 46, content: 'RX' },
        { id: 'vec', key: ['never-matched'], vectorized: true, order: 47, content: 'VEC' },
        { id: 'rec1', key: ['S3'], order: 50, content: 'STEP1' },
        { id: 'rec2', key: ['STEP1'], order: 51, content: 'STEP2', preventRecursion: true },
        { id: 'rec3', key: ['STEP2'], order: 52, content: 'BLOCKED_PREVENT' },
        { id: 'recEx', key: ['S3'], order: 53, excludeRecursion: true, content: 'EXCLUDED_REC' },
        { id: 'recDeep', key: ['STEP1'], order: 54, content: 'DEEP_CHAIN' },
        { id: 'recCap', key: ['DEEP_CHAIN'], order: 55, content: 'BEYOND_CAP' },
        { id: 'gA', constant: true, group: 'tone', groupOverride: false, order: 60, priority: 10, content: 'GA' },
        { id: 'gB', constant: true, group: 'tone', groupOverride: true, order: 61, priority: 20, content: 'GB' },
        { id: 'budgetDrop', constant: true, priority: 1, order: 1, content: 'X'.repeat(80) },
    ]);

    const res = resolveActivation({
        entries: catalog.entries,
        chatId: 'c1',
        branchRevision: 0,
        turnIndex: 1,
        messages: ['Turn: 7\ncategory 上古炎龙出现 gate alpha gamma'],
        vectorHits: [{ entryId: 'vec', score: 0.92 }],
        maxRecursionDepth: 2,
        maxTokens: 25,
    });

    const activeIds = new Set(res.entries.map(e => e.id));
    assert.ok(activeIds.has('s0'));
    assert.ok(activeIds.has('s1'));
    assert.ok(!activeIds.has('s2'));
    assert.ok(activeIds.has('s3'));
    assert.ok(activeIds.has('word'));
    assert.ok(activeIds.has('rx'));
    assert.ok(activeIds.has('vec'));
    assert.ok(activeIds.has('rec1'));
    assert.ok(activeIds.has('rec2'));
    assert.ok(!activeIds.has('rec3'));
    assert.ok(!activeIds.has('recEx'));
    assert.ok(activeIds.has('recDeep'));
    assert.ok(!activeIds.has('recCap'));
    assert.ok(activeIds.has('gB'));
    assert.ok(!activeIds.has('gA'));
    assert.ok(!activeIds.has('budgetDrop'));

    const traceById = Object.fromEntries(res.trace.map(t => [t.id, t]));
    assert.equal(traceById.gA.reason, 'group-excluded');
    assert.equal(traceById.budgetDrop.status, 'budgeted');
    assert.equal(traceById.budgetDrop.reason, 'budget-exceeded');
    assert.equal(traceById.recCap.reason, 'unmatched');
    assert.equal(res.budget.truncatedCount, 1);
});

test('sticky and cooldown stay isolated across sibling swipes and 5% probability + 120-turn cooldown replays identically', () => {
    const swipeEntries = createCatalog('swipes', [
        { id: 'ember', key: ['spark'], sticky: 4, cooldown: 3, order: 10, content: 'Ember burns.' },
    ]).entries;

    const turn0 = resolveActivation({
        entries: swipeEntries, chatId: 'chat-iso', branchRevision: 1, swipeId: 'base',
        turnIndex: 0, messages: ['a spark flies'],
    });
    assert.equal(turn0.entries.length, 1);

    const swipeA1 = resolveActivation({
        entries: swipeEntries, chatId: 'chat-iso', branchRevision: 2, swipeId: 'swipe-a',
        turnIndex: 1, messages: ['quiet'], branchTriggerState: turn0.branchTriggerState,
    });
    const swipeA2 = resolveActivation({
        entries: swipeEntries, chatId: 'chat-iso', branchRevision: 2, swipeId: 'swipe-a',
        turnIndex: 5, messages: ['a spark flies'], branchTriggerState: swipeA1.branchTriggerState,
    });
    assert.equal(swipeA1.trace[0].reason, 'sticky');
    assert.equal(swipeA2.trace[0].reason, 'cooldown');

    const swipeBEntries = createCatalog('swipes-b', [
        { id: 'ember', key: ['spark'], sticky: 4, cooldown: 3, order: 10, content: 'Ember burns.' },
        { id: 'frost', key: ['chill'], sticky: 2, cooldown: 5, order: 20, content: 'Frost.' },
    ]).entries;
    const swipeB = resolveActivation({
        entries: swipeBEntries, chatId: 'chat-iso', branchRevision: 2, swipeId: 'swipe-b',
        turnIndex: 1, messages: ['chill winds'], branchTriggerState: turn0.branchTriggerState,
    });
    assert.deepEqual(swipeB.entries.map(e => e.id), ['ember', 'frost']);
    assert.equal(swipeA1.branchTriggerState.entries.frost, undefined);

    const rareCatalog = createCatalog('rare', [
        { id: 'meteor', key: ['sky'], probability: 5, cooldown: 120, order: 10, content: 'A rare meteor.' },
    ]);

    function simulate240() {
        let state = null;
        const firedTurns = [];
        const cooldownTurns = [];
        const receipts = [];
        for (let t = 0; t <= 240; t++) {
            const res = resolveActivation({
                entries: rareCatalog.entries,
                chatId: 'chat-replay',
                branchRevision: 4,
                swipeId: 'main',
                turnIndex: t,
                messages: ['look at the sky'],
                branchTriggerState: state,
            });
            state = res.branchTriggerState;
            const entryTrace = res.trace[0];
            if (entryTrace.rollReceipt) receipts.push(entryTrace.rollReceipt);
            if (entryTrace.status === 'active') firedTurns.push(t);
            if (entryTrace.reason === 'cooldown') cooldownTurns.push(t);
        }
        return { firedTurns, cooldownTurns, receipts, state };
    }

    const run1 = simulate240();
    const run2 = simulate240();
    assert.deepEqual(run1, run2);
    assert.ok(run1.firedTurns.length >= 1, 'Expected 5% trigger to fire across 241 eligible/post-cooldown turns');
    const firstFire = run1.firedTurns[0];
    for (let offset = 1; offset <= 120; offset++) {
        assert.ok(run1.cooldownTurns.includes(firstFire + offset), `Expected turn ${firstFire + offset} to be in cooldown`);
    }
    assert.ok(!run1.cooldownTurns.includes(firstFire + 121), `Expected turn ${firstFire + 121} to exit cooldown`);
});

test('ordered display vs prompt pipelines handle depth suppression, streaming folding, widgets, and profile conflicts', () => {
    const skinner = validateRuleProfile({
        id: 'dialogue-skin-a',
        conflictGroup: 'dialogue-skinner',
        priority: 10,
        rules: [
            { id: 'quote-display', passes: ['display'], roles: ['assistant'], minDepth: 0, maxDepth: 2, runOnEdit: true, pattern: '"([^"]+)"', replace: '[$1]' },
            { id: 'prompt-clean', passes: ['prompt'], roles: ['assistant', 'user'], pattern: '\\[OOC:[^\\]]*\\]', replace: '' },
        ],
    });
    const autoRegex = validateRuleProfile({
        id: 'dialogue-skin-b',
        conflictGroup: 'dialogue-skinner',
        priority: 20,
        rules: [{ id: 'other', passes: ['display'], pattern: 'x', replace: 'y' }],
    });
    assert.throws(() => resolveRuleProfiles([skinner, autoRegex]), /Conflicting rule profile group/);
    assert.throws(() => resolveRuleProfiles([
        validateRuleProfile({ id: 'p1', conflicts: ['p2'], rules: [] }),
        validateRuleProfile({ id: 'p2', rules: [] }),
    ]), /Rule profile conflict/);

    const rawStreaming = 'Value 3 < 5 and "Hi" <lpe-widget id="map-1" placement="atlas">{"x":4}</lpe-widget>\n<UpdateVariable>{"hp": 10}\n<lpe_tail>{"unclosed":';
    const dispRecent = applyDisplayPipeline(rawStreaming, {
        profiles: [skinner], role: 'assistant', depth: 2, streaming: true, foldMarker: '',
    });
    assert.equal(dispRecent.text.includes('3 < 5'), true);
    assert.equal(dispRecent.text.includes('[Hi]'), true);
    assert.equal(dispRecent.text.includes('<UpdateVariable>'), false);
    assert.equal(dispRecent.text.includes('<lpe_tail>'), false);
    assert.equal(dispRecent.mounts.length, 1);
    assert.deepEqual(dispRecent.mounts[0], {
        mountId: 'map-1', tag: 'lpe-widget', depth: 2, placement: 'atlas', payload: { x: 4 },
    });
    assert.ok(dispRecent.text.includes('<!--lpe-mount:map-1-->'));

    const partialTagStream = applyDisplayPipeline('Streaming text <UpdateVar', {
        profiles: [skinner], role: 'assistant', depth: 0, streaming: true,
    });
    assert.equal(partialTagStream.text, 'Streaming text ');
    assert.equal(partialTagStream.trace.foldedBlocks[0].incomplete, true);

    const dispOld = applyDisplayPipeline(
        'Old "Hi" <lpe-widget id="old-w">{"ok":true}</lpe-widget><vexa_tail>old</vexa_tail>',
        { profiles: [skinner], role: 'assistant', depth: 3 },
    );
    assert.equal(dispOld.mounts.length, 0);
    assert.equal(dispOld.text.includes('lpe-mount'), false);
    assert.equal(dispOld.text.includes('vexa_tail'), false);
    assert.equal(dispOld.text.includes('[Hi]'), false);
    assert.equal(dispOld.trace.suppressedMounts[0].reason, 'depth-exceeded');

    const promptPass = applyPromptPipeline(
        'Hello [OOC: ignore] <lpe-widget id="map">{"x":1}</lpe-widget><update>{"a":1}</update><vexa_tail>legacy</vexa_tail>',
        { profiles: [skinner], role: 'user', depth: 0 },
    );
    assert.equal(promptPass.text.trim(), 'Hello');
    assert.equal(promptPass.mounts.length, 0);
    assert.equal(promptPass.trace.strippedBlocks.length, 2);
});

test('read-only projections filter hidden fields, read CJK paths, summarize journal diffs, and format prompts', () => {
    const host = createHost();
    const { api } = host;
    const identity = { chatId: 'c-proj', messageId: 'm1', swipeId: 's1' };
    api.registerPackage({
        id: 'rpg', version: '1.0.0', digest: 'sha256:' + 'b'.repeat(64),
        engine: '^2.0.0-beta.1', provides: [], requires: {}, conflicts: [],
        capabilities: ['state.write'], scopes: ['swipe', 'chat'],
        schemas: [{
            version: 1,
            paths: {
                '/角色': { scope: 'swipe', type: 'object' },
                '/角色/生命': { scope: 'swipe', type: 'integer', default: 10 },
                '/角色/_秘密': { scope: 'swipe', type: 'string', default: 'hidden-underscore' },
                '/gmNote': { scope: 'swipe', type: 'string', hidden: true, default: 'secret-gm' },
                '/world/weather': { scope: 'chat', type: 'string', default: 'Clear' },
            },
        }],
        overlays: [], uiMounts: [],
    });
    api.grant('rpg', 'state.write');
    api.open(identity);

    const r1 = api.propose({
        identity, owner: 'rpg', key: 'k1', expectedRevision: 0, expectedScopeRevision: 0,
        commands: [
            { op: 'replace', path: '/角色/生命', value: 7 },
            { op: 'replace', path: '/world/weather', scope: 'chat', value: 'Rain' },
        ],
    });
    assert.equal(r1.ok, true);
    const r2 = api.propose({
        identity, owner: 'rpg', key: 'k2', expectedRevision: 1, expectedScopeRevision: 1,
        commands: { op: 'replace', path: '/world/weather', scope: 'chat', value: 'Storm' },
    });
    assert.equal(r2.ok, true);

    assert.equal(api.lore.getScopeVar(identity, 'swipe', '/角色/生命'), 7);
    assert.equal(api.lore.getScopeVar(identity, 'swipe', '/角色/_秘密', 'REDACTED'), 'REDACTED');
    assert.equal(api.lore.getScopeVar(identity, 'swipe', '/角色/_秘密', 'REDACTED', { authorizedPaths: ['/角色/_秘密'] }), 'hidden-underscore');
    assert.equal(api.lore.getScopeVar(identity, 'swipe', '/gmNote', 'NONE'), 'NONE');

    const visibleYaml = api.lore.formatState(identity, 'resolved', { format: 'yaml' });
    assert.ok(visibleYaml.includes('生命: 7'));
    assert.ok(visibleYaml.includes('weather: Storm'));
    assert.equal(visibleYaml.includes('_秘密'), false);
    assert.equal(visibleYaml.includes('secret-gm'), false);

    const diffs = api.lore.summarizeDiffs({ chatId: 'c-proj', swipeId: 's1' });
    assert.equal(diffs.length, 2);
    const diffText = formatJournalDiffs(diffs);
    assert.ok(diffText.includes('/角色/生命: 10 -> 7'));
    assert.ok(diffText.includes('/world/weather: + "Rain"'));
    assert.ok(diffText.includes('/world/weather: "Rain" -> "Storm"'));
    assert.equal(diffText.includes('_秘密'), false);

    const scopeMapFallback = getScopeVar({ swipe: { 'a/b': { _priv: 1, val: 2 } } }, 'swipe', ['a/b']);
    assert.deepEqual(scopeMapFallback, { val: 2 });
    assert.deepEqual(filterVisibleState({ a: 1, _b: 2 }), { a: 1 });
    assert.ok(formatVisibleState({ 角色: { 生命: 7 } }, { format: 'json' }).includes('"生命": 7'));

    const catalog = createCatalog('order-test', [
        { id: 'late', position: 4, depth: 1, order: 10, content: 'Depth 1' },
        { id: 'early', position: 0, order: 5, content: 'Before Char' },
        { id: 'deep', position: 4, depth: 5, order: 10, content: 'Depth 5' },
    ]);
    const prompt = api.lore.projectPrompt({
        identity, entries: catalog.entries, includeDiffs: true, stateFormat: 'yaml',
    });
    assert.deepEqual(prompt.blocks.slice(0, 3).map(b => b.id), ['early', 'deep', 'late']);
    assert.ok(prompt.text.includes('[STATE]'));
    assert.ok(prompt.text.includes('[RECENT CHANGES]'));
});

test('window.__lpeV2Api.lore integrates ST branches, package overlays, and preserves v1 __lpeApi', () => {
    const { target, ctx, options } = stSession();
    const stop = installV2(options);
    const v2 = target.__lpeV2Api;
    assert.equal(target.__lpeApi.version, 1);

    v2.registerPackage({
        id: 'world-pack',
        version: '1.0.0',
        digest: 'sha256:' + 'c'.repeat(64),
        engine: '^2.0.0-beta.1',
        provides: ['dataset.world-2d'],
        requires: {},
        conflicts: [],
        capabilities: ['state.write'],
        scopes: ['swipe'],
        schemas: [{
            version: 1,
            paths: { '/weather': { scope: 'swipe', type: 'string', default: 'Storm' } },
        }],
        overlays: [{
            id: 'storm-lore',
            target: 'lore',
            when: { path: '/weather', op: 'eq', value: 'Storm' },
            enableIds: ['storm-entry'],
        }],
        uiMounts: [],
    });
    v2.grant('world-pack', 'state.write');

    v2.lore.registerCatalog('main', [
        { id: 'storm-entry', enabled: false, constant: true, sticky: 3, content: 'Thunder rattles the harbor.' },
        { id: 'clear-entry', enabled: true, key: ['sun'], content: 'Clear skies.' },
    ]);

    const branch0 = v2.bindMessage(1);
    const act0 = v2.lore.resolveActivation({
        catalogId: 'main',
        identity: branch0,
        turnIndex: 0,
        messages: ['harbor'],
    });
    assert.deepEqual(act0.entries.map(e => e.id), ['storm-entry']);
    assert.deepEqual(act0.overlays.appliedOverlays, ['storm-lore']);

    ctx.chat[1].swipe_id = 1;
    ctx.eventSource.emit('MESSAGE_SWIPED', 1);
    const branch1 = v2.bindMessage(1);
    v2.propose({
        identity: branch1, owner: 'world-pack', key: 'clear-weather', expectedRevision: 0,
        commands: { op: 'replace', path: '/weather', value: 'Clear' },
    });
    const act1 = v2.lore.resolveActivation({
        catalogId: 'main',
        identity: branch1,
        turnIndex: 1,
        messages: ['warm sun'],
    });
    assert.deepEqual(act1.entries.map(e => e.id), ['clear-entry']);
    assert.equal(act1.overlays.skippedOverlays[0].reason, 'predicate-false');

    const disp = v2.lore.applyDisplayPipeline('Reply <lpe_tail>{"weather":"Clear"}</lpe_tail>', { depth: 0 });
    assert.equal(disp.text, 'Reply ');
    assert.equal(target.__lpeApi.version, 1);
    stop();
});

test('same-revision previews are pure until explicitly accepted, and replay preserves trigger state', () => {
    const events = [];
    const { api } = createHost({ persist: event => events.push(event) });
    const identity = api.open({ chatId: 'chat', messageId: 'message', swipeId: 'swipe' });
    const catalog = api.lore.registerCatalog('preview', [
        { id: 'river', content: 'Water', key: ['river'], sticky: 2 },
    ]);
    const options = { identity, catalog, turnIndex: 0 };
    const first = api.lore.resolveActivation({ ...options, messages: ['river'] });
    assert.equal(first.trace[0].reason, 'keyword');
    assert.deepEqual(api.lore.resolveActivation({ ...options, messages: ['hill'] }).entries, []);
    assert.equal(events.length, 1);
    assert.equal(api.lore.commitTriggerState(identity, 0, first.nextTriggerState).ok, true);
    const next = { ...options, turnIndex: 1, messages: ['hill'] };
    assert.equal(api.lore.resolveActivation(next).trace[0].reason, 'sticky');
    const replay = createHost({ events }).api;
    assert.equal(replay.lore.resolveActivation(next).trace[0].reason, 'sticky');
    assert.equal(api.rollback(identity, { expectedRevision: 1, toRevision: 0, key: 'undo' }).ok, true);
    assert.deepEqual(api.lore.resolveActivation(next).entries, []);
});

test('ephemeral-only proposals leave lore probability draws and named dice receipts identical', () => {
    const { api } = createHost();
    api.registerPackage({ id: 'preview-test', version: '1.0.0', digest: 'sha256:' + '0'.repeat(64),
        engine: '*', provides: [], requires: {}, conflicts: [], capabilities: ['state.write'], scopes: ['ephemeral'],
        schemas: [{ version: 1, paths: { '/draft': { scope: 'ephemeral', type: 'boolean', default: false } } }],
        overlays: [], uiMounts: [] });
    api.grant('preview-test', 'state.write');
    const identity = api.open({ chatId: 'chat', messageId: 'message', swipeId: 'swipe' });
    const catalog = api.lore.registerCatalog('rng', [
        { id: 'chance', content: 'Fog', constant: true, useProbability: true, probability: 50 },
    ]);
    const outcomes = () => [api.lore.resolveActivation({ identity, catalog, turnIndex: 7 }).trace,
        api.createDice({ chatId: identity.chatId, swipeId: identity.swipeId,
            branchRevision: api.simulationRevision(identity), ruleId: 'weather', sequence: 7 }).roll(20)];
    const before = outcomes();
    assert.equal(api.propose({ identity, owner: 'preview-test', expectedRevision: 0, key: 'draft',
        scope: 'ephemeral', commands: { op: 'set', path: '/draft', value: true } }).ok, true);
    assert.deepEqual(outcomes(), before);
});

test('regex profiles reject nested repetition and skip evaluation over the input budget', () => {
    for (const pattern of ['(a+)+', '(.*a){20}', '(x|xx)+']) {
        assert.throws(() => validateRuleProfile({ id: 'bad', rules: [{ id: 'nested', pattern }] }), /unsafe lore regex/i);
    }
    const profiles = [{ id: 'ok', rules: [{ id: 'replacement', pattern: 'x', replace: 'y' }] }];
    const text = 'x'.repeat(8193);
    const result = applyDisplayPipeline(text, { profiles });
    assert.equal(result.text, text);
    assert.equal(result.trace.skippedRules[0].reason, 'regex-budget');
    const catalog = createCatalog('unsafe-key', [{ id: 'bad', key: ['/(a+)+$/'], content: 'x' }]);
    const lore = resolveActivation({ entries: catalog.entries, chatId: 'chat',
        branchRevision: 0, turnIndex: 0, messages: ['abc'] });
    assert.equal(lore.warnings[0].code, 'invalid-regex');
});
