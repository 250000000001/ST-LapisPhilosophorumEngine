import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHost } from '../src/v2/index.js';
import { createCutoverController, createCutoverStoreView, createCutoverWidgetHost, shouldRunLegacyEjs } from '../src/v2/cutover.js';
import { isFrontendHtmlBlock } from '../src/cardRenderer.js';
import { emptyState } from '../src/schema.js';
import { RPG_PACKAGE_MANIFEST } from '../../ST-LPE-RPG/src/v2Adapter.js';
import { DM_PACKAGE_MANIFEST } from '../../ST-LPE-Dynamic-Memory/src/v2Adapter.js';
import { CUSTOM_PANEL_MANIFEST } from '../../ST-LPE-Custom-Panel/src/v2Adapter.js';
import { CREATOR_STUDIO_MANIFEST } from '../../ST-LPE-Creator-Studio/src/v2Adapter.js';

const root = { chatId: 'chat', messageId: 'root', swipeId: 'turn-zero' };
const reply = { ...root, messageId: 'assistant', swipeId: 'a' };
const other = { ...reply, swipeId: 'b' };
const text = 'A quiet ford.<lpe_tail><lpe_receipt>delta: {"story_notes":{"vent":"Quiet"}}</lpe_receipt></lpe_tail>';

function fixture(options = {}) {
    const events = [];
    const { api } = createHost({ persist: event => events.push(event) });
    api.open(root);
    const settings = {};
    const context = { chat: [], chatMetadata: { lpe_v2_kernel: { root } } };
    const identities = [reply];
    const errors = [];
    const cutover = createCutoverController({ v2Api: api, getSettings: () => settings, getContext: () => context,
        resolveIdentity: index => identities[index], onError: error => errors.push(error.message), ...options });
    return { api, cutover, context, settings, events, identities, errors };
}

test('Turn-0 and subsequent prompts use one typed Dynamic Memory block and detach ST messages', async () => {
    const { api, cutover, context } = fixture({ getMemoryContribution: ({ messages }) => {
        assert(!messages.some(message => message.content.includes('old memory')));
        return { id: 'dynamic-memory', source: 'st-lpe-dynamic-memory', slot: 'at_depth',
            depth: 0, content: '<lpe_dynamic_memory>Remember the ford.</lpe_dynamic_memory>' };
    } });
    for (const identity of [root, reply]) {
        if (identity === reply) {
            api.open(reply, root);
            context.chat.push({ mes: text, swipe_id: 0 });
            assert.equal((await cutover.onProcessReply({ index: 0, replyText: text })).ok, true);
            cutover.onGenerationStarted('normal');
        }
        const data = { chat: [{ role: 'user', content: 'Visit the ford' },
            { role: 'system', content: '<lpe_dynamic_memory>old memory</lpe_dynamic_memory>' }] };
        assert.equal(cutover.onPromptReady(data), true);
        assert.equal(data.__lpeV2Composed, true);
        assert.equal(cutover.onPromptReady(data), true);
        assert.equal(data.chat.filter(message => message.content.includes('<lpe_dynamic_memory>')).length, 1);
        assert.doesNotMatch(JSON.stringify(data.chat), /old memory/);
        assert.equal(data.chat.at(-1).content, '<lpe_dynamic_memory>Remember the ford.</lpe_dynamic_memory>');
    }
    cutover.dispose();
});

test('one accepted reply publishes inline receipt, Clerk fields, clock and carried lore in one commit', async () => {
    const { api, cutover, context, events } = fixture();
    cutover.onWorldInfo([{ key: ['ford'], sticky: 2, content: 'River crossing.' }]);
    assert.equal(cutover.onPromptReady({ chat: [{ role: 'user', content: 'ford' }] }), true);
    api.open(reply, root);
    context.chat.push({ mes: text, swipe_id: 0 });
    const before = events.length;
    const accepted = await cutover.onProcessReply({ index: 0, swipe: 0, replyText: text,
        runClerk: async ({ envelope }) => {
            assert.equal(envelope.visibleText, 'A quiet ford.');
            return { world: { loc: 'Ford' } };
        } });
    assert.equal(accepted.ok, true);
    assert.equal(api.read(reply, 'swipe', '/world/ct'), 1);
    assert.equal(api.read(reply, 'swipe', '/world/loc'), 'Ford');
    assert.equal(api.read(reply, 'swipe', '/story_notes/vent'), 'Quiet');
    assert.equal(api.simulationRevision(reply), 1);
    assert.equal(events.length, before + 1);
    assert.equal((await cutover.onProcessReply({ index: 0, replyText: text })).code, 'ALREADY_ACCEPTED');
    cutover.dispose();
});

test('the v2 store view projects each assistant swipe and saves edits without changing the legacy store', async () => {
    const { api, cutover, context, settings, events, identities } = fixture({
        parseInitVars: entries => entries[0]?.vars,
    });
    const legacy = context.chatMetadata.lpe_state = { untouched: true };
    const fallback = {
        resolveMessageStamp: () => ({ uid: 'legacy', seq: 100 }),
        getState() { return this; },
        getStateAt: (seq, timeline) => [seq, timeline],
        hasState: () => false,
        timeline: () => 'legacy timeline',
        getStep: () => 'legacy step',
        getEntryFor: () => 'legacy entry',
        getCardVars: () => 'legacy vars',
        addUserEdit: state => state,
    };
    const view = createCutoverStoreView({ cutover, v2Api: api, fallbackStore: fallback, getContext: () => context, emptyState });
    assert.equal(view.hasState(), false);
    assert.equal(cutover.seedInitVars([{ vars: { hp: 17 } }], root).ok, true);
    assert.equal(view.hasState(), true);
    const second = { ...reply, messageId: 'second-assistant', swipeId: 'second-swipe' };
    identities.push(second);
    for (const [index, id] of [reply, second].entries()) {
        api.open(id, index === 0 ? root : reply);
        context.chat.push({ mes: text, swipe_id: 0, lpe_v2_kernel: { messageId: id.messageId } });
        const receipt = await cutover.onProcessReply({ index, replyText: text,
            runClerk: async () => ({ world: { loc: index === 0 ? 'Ford' : 'Driftwood' } }) });
        assert.equal(receipt.ok, true);
    }
    const timeline = view.timeline();
    assert.deepEqual(timeline.base, emptyState());
    assert.deepEqual(timeline.steps.map(step => [step.entry.seq, step.state.world.ct]), [[0, 1], [1, 2]]);
    assert.deepEqual(view.resolveMessageStamp(context.chat[0], 0), { uid: reply.messageId, seq: 0 });
    assert.deepEqual(view.resolveMessageStamp({}, 0), { uid: 'legacy', seq: 100 });
    const first = view.getStep(reply.messageId, timeline);
    assert.deepEqual(first.warnings, []);
    assert(first.diff.includes('story_notes'));
    assert.equal(timeline.steps[1].prevState, first.state);
    assert.deepEqual(view.getEntryFor(reply.messageId, 0), first.entry);
    assert.equal(view.getEntryFor(reply.messageId, 1), null);
    assert.equal(view.getStateAt(0, timeline).world.loc, 'Ford');
    assert.equal(view.getState().world.loc, 'Driftwood');
    assert.deepEqual(view.getState().health, emptyState().health);
    assert.deepEqual(view.getCardVars(), { hp: 17 });

    const edited = view.getState();
    edited.world.loc = 'Cabin';
    edited.story_notes['Weather/風'] = 'snow';
    delete edited.story_notes.vent;
    edited.tracker_proposals = [{ id: 'guide', name: 'Guide' }];
    const count = events.length;
    assert(view.addUserEdit(edited, { kind: 'snapshot' })?.id);
    assert.equal(events.length, count + 1);
    assert.equal(api.read(second, 'swipe', '/world/loc'), 'Cabin');
    assert.equal(api.read(second, 'swipe', '/story_notes/Weather~1風'), 'snow');
    assert.equal(api.read(second, 'swipe', '/story_notes/vent'), undefined);
    assert.deepEqual(api.read(second, 'swipe', '/tracker_proposals'), edited.tracker_proposals);
    assert.equal(api.read(reply, 'swipe', '/world/loc'), 'Ford');
    assert.equal(context.chatMetadata.lpe_state, legacy);
    assert.deepEqual(legacy, { untouched: true });

    settings.v2RuntimeEnabled = false;
    assert.equal(view.resolveMessageStamp(context.chat[0], 0).uid, 'legacy');
    assert.equal(view.hasState(), false);
    assert.equal(view.getState(), fallback);
    assert.deepEqual(view.getStateAt(4, timeline), [4, timeline]);
    assert.equal(view.timeline(), 'legacy timeline');
    assert.equal(view.getStep(), 'legacy step');
    assert.equal(view.getEntryFor(), 'legacy entry');
    assert.equal(view.getCardVars(), 'legacy vars');
    assert.equal(view.addUserEdit(edited), edited);
    assert.equal(events.length, count + 1);
    cutover.dispose();
});

test('forced re-reads accept fresh Clerk proposals and preserve the accepted story turn', async () => {
    const { api, cutover, context } = fixture();
    api.open(reply, root);
    context.chat.push({ mes: text, swipe_id: 0 });
    const ask = (loc, force = false) => cutover.onProcessReply({
        index: 0, replyText: text, force, runClerk: async () => ({ world: { loc } }),
    });
    assert.equal((await ask('Ford')).ok, true);
    assert.equal((await ask('Ignored')).code, 'ALREADY_ACCEPTED');
    for (const loc of ['Ferry', 'Harbor']) {
        cutover.cancel('STALE_TEXT'); // Manual reads are explicit even after a cancellation.
        const result = await ask(loc, true);
        assert.equal(result.ok, true, result.code);
        assert.equal(api.read(reply, 'swipe', '/world/loc'), loc);
        assert.equal(api.read(reply, 'swipe', '/world/ct'), 1);
    }
    assert.equal(api.simulationRevision(reply), 3);
    cutover.dispose();
});

test('the widget host resizes, stages input, relays toasts and restores the source on unmount', async () => {
    const elements = new Map();
    function element(tag) {
        const attrs = new Map();
        const events = new Map();
        let display = '';
        return {
            tagName: tag.toUpperCase(), hidden: false, isConnected: true, contentWindow: {},
            style: { getPropertyValue: () => display, getPropertyPriority: () => '', setProperty: (_, value) => { display = value; },
                removeProperty: () => { display = ''; } },
            setAttribute: (key, value) => attrs.set(key, value), getAttribute: key => attrs.get(key),
            addEventListener: (type, listener) => events.set(type, listener), click: () => events.get('click')?.(),
            before(node) { this.previous = node; }, after(node) { this.next = node; },
            remove() { this.isConnected = false; },
        };
    }
    const doc = { createElement(tag) {
        const node = element(tag);
        elements.set(tag, node);
        return node;
    } };
    const calls = [];
    const settings = { rendererCollapseCode: 'frontend' };
    const host = createCutoverWidgetHost({
        window: { addEventListener() {}, removeEventListener() {} }, document: doc,
        getApi: () => ({ widgets: { listMounts: () => [{ mountId: 'inline', sessionId: 'session' }],
            bindSource: (id, source) => calls.push(['bind', id, source]) } }),
        isEnabled: () => true, getSettings: () => settings,
        stageInput: value => calls.push(['stage', value]),
        notify: (message, level) => calls.push(['toast', message, level]),
    });
    const target = element('pre');
    const descriptor = { sandbox: 'allow-scripts', mountId: 'inline', srcdoc: '<html></html>' };
    host.placeWidget('inline', target);
    host.widgets.domAdapter.mountFrame(descriptor);
    await Promise.resolve();
    const frame = elements.get('iframe');
    const toggle = target.previous;
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(toggle.getAttribute('data-lpe-v2-folded'), '1');
    assert.equal(target.hidden, true);
    assert.equal(toggle.textContent, 'Show HTML source');
    toggle.click();
    assert.equal(target.hidden, false);
    assert.equal(toggle.textContent, 'Hide HTML source');
    toggle.click();
    assert.equal(target.hidden, true);
    host.widgets.onResize({ mountId: 'inline' }, 246);
    host.widgets.onStageInput({}, 'Cross the ford.');
    host.widgets.onToast({}, { message: 'Ready.', level: 'success' });
    assert.equal(frame.style.height, '246px');
    assert.deepEqual(calls, [['bind', 'session', frame.contentWindow], ['stage', 'Cross the ford.'], ['toast', 'Ready.', 'success']]);
    host.widgets.domAdapter.unmountFrame('inline');
    assert.equal(target.hidden, false);
    assert.equal(target.style.getPropertyValue('display'), '');
    assert.equal(frame.isConnected, false);
    assert.equal(toggle.isConnected, false);

    settings.rendererCollapseCode = 'none';
    const unfolded = element('pre');
    host.placeWidget('unfolded', unfolded);
    host.widgets.domAdapter.mountFrame({ ...descriptor, mountId: 'unfolded' });
    assert.equal(unfolded.hidden, false);
    assert.equal(unfolded.previous, undefined);
    host.dispose();
});

test('plain JavaScript that mentions a script tag is not widget HTML', () => {
    assert.equal(isFrontendHtmlBlock("const sample = '<div><script>example()</script></div>';"), false);
    assert.equal(isFrontendHtmlBlock('<!doctype html><html><body><button>Open</button></body></html>'), true);
});

for (const code of ['STOPPED', 'STALE_TEXT', 'STALE_SWIPE', 'WORKER_REFUSAL']) {
    test(code + ' fences pending work without changing story or lore', async () => {
        const { api, cutover, context, events } = fixture();
        api.open(reply, root);
        context.chat.push({ mes: text, swipe_id: 0 });
        const before = api.checkpoint();
        const count = events.length;
        let finish;
        const promise = cutover.onProcessReply({ index: 0, swipe: 0, replyText: text,
            runClerk: () => new Promise(resolve => { finish = resolve; }) });
        if (code !== 'WORKER_REFUSAL') cutover.cancel(code);
        finish(code === 'WORKER_REFUSAL' ? { ok: false, code } : { world: { loc: 'late' } });
        assert.equal((await promise).code, code);
        assert.equal(events.length, count);
        assert.deepEqual(api.checkpoint(), before);
        cutover.dispose();
    });
}

test('legacy migration preserves original Vexa metadata and InitVar seeds isolate and roll back', () => {
    const { api, cutover, context } = fixture({ parseInitVars: entries => entries[0]?.vars });
    context.chatMetadata.vexa_state = { v: 1, snapshot: { world: { ct: 12, loc: 'Library' } } };
    const before = structuredClone(context.chatMetadata);
    assert.equal(cutover.migrateLegacy(root).ok, true);
    assert.equal(cutover.migrateLegacy(root), null);
    assert.deepEqual(context.chatMetadata, before);
    assert.equal(api.read(root, 'swipe', '/world/loc'), 'Library');
    api.open(reply, root);
    api.open(other, root);
    assert.equal(cutover.seedInitVars([{ vars: { hp: 17 } }], reply).ok, true);
    assert.equal(cutover.seedInitVars([{ vars: { hp: 1 } }], reply), null);
    assert.equal(api.read(reply, 'swipe', '/card_vars/hp'), 17);
    assert.equal(api.read(other, 'swipe', '/card_vars/hp'), undefined);
    assert.equal(api.rollback(reply, { expectedRevision: 1, toRevision: 0, key: 'rewind' }).ok, true);
    assert.deepEqual(api.read(reply, 'swipe', '/card_vars'), {});
    cutover.dispose();
});

test('legacy EJS requires opt-in with one warning and v1 fallback preserves ejsEnabled', () => {
    const warnings = [];
    const warn = warning => warnings.push(warning);
    assert.equal(shouldRunLegacyEjs({}, warn), false);
    assert.equal(shouldRunLegacyEjs({ legacyEjsOptIn: true }, warn), true);
    assert.equal(shouldRunLegacyEjs({ legacyEjsOptIn: true }, warn), true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /deprecated/);
    assert.equal(shouldRunLegacyEjs({ legacyEjsOptIn: true, ejsEnabled: false }, warn), false);
    assert.equal(shouldRunLegacyEjs({ v2RuntimeEnabled: false }, warn), true);
    assert.equal(shouldRunLegacyEjs({ v2RuntimeEnabled: false, ejsEnabled: false }, warn), false);
});

test('the runtime toggle yields the prompt and reply to v1 and core coexists with Wave 1 and Wave 2', async () => {
    const { api, cutover, settings } = fixture();
    for (const manifest of [RPG_PACKAGE_MANIFEST, DM_PACKAGE_MANIFEST, CUSTOM_PANEL_MANIFEST, CREATOR_STUDIO_MANIFEST]) {
        api.registerPackage(manifest);
    }
    await api.importPackage(await readFile(new URL('../packages/world-weather-2d/world-weather-2d.lpe-pkg.json', import.meta.url), 'utf8'));
    assert.equal(api.lockfile().packages.length, 6);
    assert(api.lockfile().packages.filter(pkg => pkg.id !== 'lpe-core').every(pkg => pkg.grants.length === 0));
    settings.v2RuntimeEnabled = false;
    const data = { chat: [{ role: 'user', content: 'unchanged' }] };
    assert.equal(cutover.onPromptReady(data), false);
    assert.equal(data.__lpeV2Composed, undefined);
    assert.equal((await cutover.onProcessReply({ index: 0, replyText: text })).code, 'V1_FALLBACK');
    settings.v2RuntimeEnabled = true;
    assert.equal(cutover.onPromptReady(data), true);
    cutover.dispose();
});
