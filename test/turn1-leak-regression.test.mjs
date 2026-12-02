import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createLpeAppPopup } from '../src/appPopup.js';
import { parseInternalStates } from '../src/parser.js';
import { hideLpeTailInMessageEl } from '../src/hud.js';
import { stripStateAndTailFromMessage } from '../src/promptInjector.js';
import { createCutoverController, createCutoverWidgetHost } from '../src/v2/cutover.js';
import { parseEnvelope, stripInternalBlocksFromHistory } from '../src/v2/generation/envelope.js';
import { createHost } from '../src/v2/index.js';
import { applyDisplayPipeline, applyPromptPipeline } from '../src/v2/lore/displayPipeline.js';
import { WIDGET_BRIDGE_CHANNEL } from '../src/v2/widgets/bridge.js';

const story = 'Lilith waited by the hearth. Marta set a steaming cup on the table.';
const heading = 'POEM OF DESTINY Â· LILITH CORE CONSOLE';
const world = `ct: 1
time: 08:00
**Day**: Monday
date: Frostfall 3
loc: ∅
weather: Rain`;
const entities = `LilithHex Color:#B39DDB / Look: Silver coat / Voice: Soft / Persona: Guarded / Private: Worried
LilithMarta
Name: Marta / Hex Color: #80CBC4 / Look: Red scarf`;
const locations = `active_map_id: oakhaven_inn
active_level: 0
map_index: oakhaven_inn(0)
loc_rend:
  id: taproom
  name: Taproom
  features: Stone hearth, long table
  occupants: Lilith / Marta
  exits: E:entry_hall`;
const leak = `${story}\n\n${heading}\n${world}\n${entities}\n${locations}`;
const bareStates = `<state:world>${world}</state:world>\n<state:entity_state>${entities}</state:entity_state>\n<state:locations>${locations}</state:locations>`;
const taggedReplies = [
    ['bare state sections', `${story}\n${bareStates}`],
    ['unclosed snapshot', `${story}\n<internal_states>${bareStates}`],
    ['closed snapshot', `${story}\n<internal_states>${bareStates}</internal_states>`],
];
const replies = [
    ['untagged console dump', leak],
    ['unframed state cluster', `${story}\n\n${world}\n${entities}\n${locations}`],
    ...taggedReplies,
];

function assertTurnOne(state) {
    assert.equal(state.world.ct, 1);
    assert.equal(state.world.time, '08:00');
    assert.equal(state.world.loc, 'Taproom');
    assert.equal(state.world.day, 'Monday');
    assert.equal(state.world.date, 'Frostfall 3');
    assert.equal(state.world.weather, 'Rain');
    assert.equal(state.locations.map_index.active_map_id, 'oakhaven_inn');
    assert.equal(state.locations.map_index.active_level, '0');
    assert.equal(state.locations.map_index.maps[0]?.id, 'oakhaven_inn');
    assert.equal(state.locations.map_index.maps[0]?.levels[0]?.z, '0');
    const { id, name, features, occupants, exits } = state.locations.rooms[0];
    assert.deepEqual({ id, name, features, occupants, exits }, {
        id: 'taproom', name: 'Taproom', features: 'Stone hearth, long table', occupants: 'Lilith / Marta', exits: 'E:entry_hall',
    });
    const lilith = state.entity_state.find(entity => entity.name === 'Lilith');
    assert.match(lilith.fontColor, /#B39DDB/i);
    assert.deepEqual({ look: lilith.look, voice: lilith.voice, persona: lilith.persona, private: lilith.private }, {
        look: 'Silver coat', voice: 'Soft', persona: 'Guarded', private: 'Worried',
    });
    assert.match(state.entity_state.find(entity => entity.name === 'Marta').fontColor, /#80CBC4/i);
}

test('recovers Turn 1 from console text, bare sections and snapshots with or without their closer', () => {
    for (const [label, raw] of replies) {
        const state = parseInternalStates(raw);
        assert.ok(state, label);
        assertTurnOne(state);
    }
    const compact = parseInternalStates('**ACTIVE_MAP_ID**: oakhaven_inn\nMAP_INDEX: oakhaven_inn(-1)');
    assert.equal(compact.world.loc, 'Oakhaven Inn');
    assert.equal(compact.locations.map_index.active_level, '-1');
    assert.equal(compact.locations.map_index.maps[0].levels[0].z, '-1');
    const roster = parseInternalStates('<state:entity_state>Lilith / Marta</state:entity_state>');
    assert.deepEqual(roster.entity_state.map(entity => entity.name), ['Lilith', 'Marta']);
    const namedLocation = parseInternalStates('<state:world>CT: 2\n**Location**: The Old Road</state:world>');
    assert.equal(namedLocation.world.loc, 'The Old Road');
    const compactRoom = parseInternalStates('active_map_id: oakhaven_inn\nloc_rend:\n  taproom (Taproom)\n  features: Hearth');
    assert.equal(compactRoom.locations.rooms[0].features, 'Hearth');
    assert.equal(compactRoom.world.loc, 'Taproom');
    assert.equal(parseInternalStates('She opened her notebook.\nct: 1\n“Those are my initials,” she said.'), null);
    assert.equal(parseInternalStates('<think><internal_states><state:world>ct: 9</state:world></internal_states></think>Story.'), null);
});

test('envelope and assistant history filter the same leaked Turn-1 state while keeping story text', () => {
    for (const [label, raw] of replies) {
        assert.equal(parseEnvelope(raw).visibleText, story, label);
        assert.equal(stripStateAndTailFromMessage(raw), story, label);
        const [system, user, assistant] = stripInternalBlocksFromHistory([
            { role: 'system', content: raw }, { role: 'user', content: raw }, { role: 'assistant', content: raw },
        ]);
        assert.equal(system.content, raw);
        assert.equal(user.content, raw);
        assert.equal(assistant.content, story);
    }
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
    const split = leak.indexOf('Hex Color');
    assert.deepEqual(stripInternalBlocksFromHistory([{ role: 'assistant', content: [
        { type: 'text', text: leak.slice(0, split) }, image, { type: 'text', text: leak.slice(split) },
    ] }])[0].content, [{ type: 'text', text: story }, image]);

    const after = 'Outside, the rain finally eased.';
    const tagged = `${story}<state:locations>${locations}</state:locations><state_bar>card state</state_bar>` +
        `<action_info>action state</action_info>${after}`;
    assert.equal(parseEnvelope(tagged).visibleText, story + after);
    const prose = 'Time: 08:00\nArc: The Long Road\nLilith wondered what the initials ct: 1 meant.';
    assert.equal(parseEnvelope(prose).visibleText, prose);
    assert.equal(stripStateAndTailFromMessage(prose), prose);
    const biggerReply = 'a'.repeat(262145) + '\n' + leak;
    assert.equal(parseEnvelope(biggerReply).visibleText, 'a'.repeat(262145) + '\n' + story);
});

test('lore pipelines and Magnum Opus hide state markup in new assistant history', () => {
    const tagged = `${story}<internal_states>${bareStates}</internal_states><state:entity_state>${entities}</state:entity_state>` +
        '<lpe_receipt>quiet</lpe_receipt><vexa_receipt>quiet</vexa_receipt><lpe_choices>choose</lpe_choices><vexa_choices>choose</vexa_choices>';
    assert.equal(applyDisplayPipeline(tagged).text, story);
    assert.equal(applyPromptPipeline(tagged).text, story);

    const preset = JSON.parse(readFileSync(new URL('../Presets/Magnum Opus.json', import.meta.url), 'utf8'));
    const scripts = preset.extensions.regex_scripts;
    for (const mode of ['markdownOnly', 'promptOnly']) {
        function filter(text) {
            for (const script of scripts) {
                if (script.disabled || !script.placement.includes(2) || !script[mode] || script.minDepth > 0) continue;
                const end = script.findRegex.lastIndexOf('/');
                text = text.replace(new RegExp(script.findRegex.slice(1, end), script.findRegex.slice(end + 1)), script.replaceString);
            }
            return text;
        }
        for (const [label, raw] of taggedReplies) assert.equal(filter(raw).trim(), story, `${mode}: ${label}`);
        assert.equal(filter(`${story}<state:world>${world}</state:world>Rain stopped.`), story + 'Rain stopped.', mode);
    }
});

const root = { chatId: 'turn-1', messageId: 'greeting', swipeId: 'turn-0' };
const reply = { ...root, messageId: 'reply', swipeId: 'turn-1' };

test('cutover accepts the recovered Turn-1 state in a single commit', async () => {
    for (const [label, raw] of replies) {
        const events = [];
        const { api } = createHost({ persist: event => events.push(event) });
        api.open(root);
        const context = { chat: [{ mes: raw, swipe_id: 0 }], chatMetadata: { lpe_v2_kernel: { root } } };
        const cutover = createCutoverController({ v2Api: api, getContext: () => context, resolveIdentity: () => reply,
            parseSnapshot: text => parseInternalStates(text, { partial: true })
                || parseInternalStates(`<internal_states>${text}</internal_states>`, { partial: true }),
            onError: error => { throw error; } });
        api.open(reply, root);
        const before = events.length;
        const accepted = await cutover.onProcessReply({ index: 0, swipe: 0, replyText: raw,
            runClerk: () => { throw new Error('Recovered snapshot should supply the Clerk proposal'); } });
        assert.equal(accepted.ok, true, `${label}: ${accepted.code}`);
        assert.equal(events.length, before + 1, label);
        assert.equal(api.simulationRevision(reply), 1, label);
        assertTurnOne(api.read(reply, 'swipe', ''));
        assert.equal(context.chat[0].mes, raw);
        const reread = await cutover.onProcessReply({ index: 0, swipe: 0, replyText: raw, force: true });
        assert.equal(reread.ok, true, label);
        assert.equal(api.read(reply, 'swipe', '/world/ct'), 1);
        const later = await cutover.onProcessReply({ index: 0, swipe: 0, replyText: raw.replace('ct: 1', 'ct: 3'), force: true });
        assert.equal(later.ok, true, label);
        assert.equal(api.read(reply, 'swipe', '/world/ct'), 3);
        cutover.dispose();
    }
});

function createTestDocument() {
    class Node {
        constructor() { this.ownerDocument = doc; }
        get parentElement() { return this.parentNode; }
        get isConnected() { return this === doc.body || Boolean(this.parentNode?.isConnected); }
        get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
        remove() {
            if (!this.parentNode) return;
            const siblings = this.parentNode.childNodes;
            siblings.splice(siblings.indexOf(this), 1);
            this.parentNode = null;
        }
        after(node) { this.parentNode.insertBefore(node, this.nextSibling); }
    }

    class Text extends Node {
        nodeType = 3;
        constructor(value) { super(); this.nodeValue = value; }
        get textContent() { return this.nodeValue; }
        splitText(offset) {
            const remainder = new Text(this.nodeValue.slice(offset));
            this.nodeValue = this.nodeValue.slice(0, offset);
            this.after(remainder);
            return remainder;
        }
    }

    class Element extends Node {
        nodeType = 1;
        childNodes = [];
        classList = { values: new Set(), add(name) { this.values.add(name); }, contains(name) { return this.values.has(name); } };
        attributes = new Map();
        events = new Map();
        style = {};
        constructor(tag) {
            super();
            this.localName = tag;
            this.tagName = tag.toUpperCase();
            if (tag === 'iframe') {
                this.messages = [];
                this.contentWindow = { postMessage: message => this.messages.push(message) };
            }
        }
        get textContent() { return this.childNodes.map(child => child.textContent).join(''); }
        set textContent(value) { this.append(new Text(value)); }
        insertBefore(node, sibling) {
            node.remove();
            const index = sibling ? this.childNodes.indexOf(sibling) : this.childNodes.length;
            assert.ok(index >= 0);
            this.childNodes.splice(index, 0, node);
            node.parentNode = this;
        }
        append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
        setAttribute(key, value) { this.attributes.set(key, value); }
        addEventListener(type, listener) { this.events.set(type, listener); }
        click(isTrusted) { this.events.get('click')?.({ isTrusted }); }
    }

    const doc = { createElement: tag => new Element(tag), createTextNode: text => new Text(text) };
    doc.body = doc.createElement('body');
    return doc;
}

function visibleText(node) {
    if (node.classList?.contains('lpe-hidden-tail')) return '';
    if (node.localName === 'br') return '\n';
    if (node.nodeType === 3) return node.nodeValue;
    return node.childNodes.map(visibleText).join('');
}

test('HUD hides leaked paragraphs, breaks and control elements without replacing live DOM nodes', () => {
    const doc = createTestDocument();
    const el = (tag, ...children) => {
        const node = doc.createElement(tag);
        node.append(...children.map(child => typeof child === 'string' ? doc.createTextNode(child) : child));
        return node;
    };
    const emphasis = el('em', 'Lilith waited by the hearth.');
    const close = 'Outside, the rain finally eased.';
    const inline = el('p', emphasis, el('br'), heading, el('br'), `${world}\n${entities}`);
    const atlas = el('p', locations);
    const controls = ['internal_states', 'lpe_tail', 'lpe_receipt', 'vexa_tail', 'vexa_receipt', 'updatevariable',
        'lpe_choices', 'vexa_choices', 'state:world', 'state:locations', 'state:vent', 'state:entity_state']
        .map(tag => el(tag, 'private content'));
    const codedState = el('state:world', world);
    const pre = el('pre', el('code', codedState));
    const code = el('code', heading + '\n' + locations);
    const iframe = el('iframe', 'frame content');
    const final = el('p', close);
    const storyInitials = el('p', 'Marta read a notation in her journal.', el('br'), 'ct: 1', el('br'), 'She smiled at the initials.');
    const message = el('div', inline, atlas, ...controls, final, pre, code, iframe, storyInitials);
    const raw = { mes: leak };
    doc.body.append(message);
    hideLpeTailInMessageEl({ 0: message });
    hideLpeTailInMessageEl({ 0: message });
    assert.equal(visibleText(inline).trim(), emphasis.textContent);
    assert.equal(visibleText(atlas).trim(), '');
    assert.equal(visibleText(final), close);
    assert.equal(inline.childNodes[0], emphasis);
    for (const control of controls) assert.equal(control.classList.contains('lpe-hidden-tail'), true, control.localName);
    assert.equal(visibleText(pre), world);
    assert.equal(visibleText(code), heading + '\n' + locations);
    assert.equal(visibleText(iframe), 'frame content');
    assert.match(visibleText(storyInitials), /ct: 1/);
    assert.equal(iframe.isConnected, true);
    assert.equal(raw.mes, leak);
});

function widgetFixture(t, rendererAllowAutoSend) {
    const doc = createTestDocument();
    const win = new EventTarget();
    const submissions = [];
    const staged = [];
    const transport = createCutoverWidgetHost({ window: win, document: doc, getApi: () => api,
        isEnabled: () => true, getSettings: () => ({ rendererAllowAutoSend }),
        submitInput: text => submissions.push(text), stageInput: text => staged.push(text) });
    const { api } = createHost({ widgets: { ...transport.widgets, rateLimits: { submitCooldownMs: 0 } } });
    api.open(root);
    const cutover = createCutoverController({ v2Api: api, parseInitVars: entries => entries[0]?.vars,
        placeWidget: transport.placeWidget, getContext: () => ({ chatMetadata: { lpe_v2_kernel: { root } } }) });
    const target = doc.createElement('div');
    doc.body.append(target);
    let id = 0;
    const refresh = () => {
        cutover.refreshWidgets([{ identity: root, html: '<button>Cross the ford</button>', target, mountId: 'inline-card' }]);
        return target.nextSibling;
    };
    function rpc(frame, method, payload, options = {}) {
        const token = JSON.parse(frame.srcdoc.match(/var TOKEN=(.*);/)[1]);
        const data = { type: 'LPE_WIDGET_RPC', channel: WIDGET_BRIDGE_CHANNEL, id: String(++id), token, method, payload };
        win.dispatchEvent(Object.assign(new Event('message'), { data, source: frame.contentWindow, origin: 'null', ...options }));
        return frame.messages.find(message => message.replyTo === data.id);
    }
    t.after(() => { cutover.dispose(); transport.dispose(); });
    return { api, cutover, submissions, staged, refresh, rpc };
}

test('connected and bound inline widgets submit immediately when auto-send is enabled', async t => {
    const { submissions, staged, refresh, rpc } = widgetFixture(t, true);
    const frame = refresh();
    const payload = { text: 'Cross the ford.' };
    rpc(frame, 'host.submitInput', payload);
    assert.deepEqual(submissions, []);
    await Promise.resolve();
    assert.equal(rpc(frame, 'host.stageInput', payload).ok, true);
    assert.deepEqual(staged, [payload.text]);
    rpc(frame, 'host.submitInput', payload, { origin: 'https://other.invalid' });
    rpc(frame, 'host.submitInput', payload, { source: {} });
    rpc(frame, 'host.submitInput', { text: '  ' });
    assert.deepEqual(submissions, []);
    assert.equal(rpc(frame, 'host.submitInput', payload).ok, true);
    assert.deepEqual(submissions, [payload.text]);
    assert.equal(frame.nextSibling, null);
    assert.equal(rpc(frame, 'submitInput', { text: 'Climb the stairs.' }).ok, true);
    frame.remove();
    rpc(frame, 'host.submitInput', payload);
    assert.deepEqual(submissions, [payload.text, 'Climb the stairs.']);
});

test('disabling auto-send keeps the trusted-click confirmation for the legacy submit alias', async t => {
    const { submissions, refresh, rpc } = widgetFixture(t, false);
    const frame = refresh();
    await Promise.resolve();
    const payload = { text: 'Take the stairs.', confirmed: true, userGesture: true };
    assert.equal(rpc(frame, 'submitInput', payload).code, 'CONFIRMATION_REQUIRED');
    assert.deepEqual(submissions, []);
    const bar = frame.nextSibling;
    const [preview, send, cancel] = bar.childNodes;
    assert.match(preview.textContent, /Take the stairs/);
    send.click(false);
    assert.deepEqual(submissions, []);
    assert.equal(bar.isConnected, true);
    cancel.click(true);
    assert.equal(bar.isConnected, false);
    assert.equal(rpc(frame, 'host.submitInput', payload).code, 'CONFIRMATION_REQUIRED');
    frame.nextSibling.childNodes[1].click(true);
    assert.deepEqual(submissions, [payload.text]);
    assert.equal(frame.nextSibling, null);
});

test('Turn-0 initvars refresh replaces the frame and permits the first patch at the new revision', async t => {
    const { api, cutover, refresh, rpc } = widgetFixture(t, true);
    const before = refresh();
    await Promise.resolve();
    assert.equal(refresh(), before);
    assert.equal(api.revision(root), 0);
    assert.equal(cutover.seedInitVars([{ vars: { hp: 17 } }], root).ok, true);
    const after = refresh();
    assert.notEqual(after, before);
    assert.equal(before.isConnected, false);
    await Promise.resolve();
    const meta = JSON.parse(after.srcdoc.match(/var META=(.*);/)[1]);
    assert.equal(meta.branchRevision, 1);
    const patch = rpc(after, 'patchVars', { patch: { hp: 18 }, branchRevision: meta.branchRevision, swipeId: meta.swipeId });
    assert.equal(patch.ok, true, patch.code);
    assert.equal(api.read(root, 'swipe', '/card_vars/hp'), 18);
});

test('companion actions mount in order, sync active state, and dispatch from the rail and drawer', t => {
    const selectors = new Map();
    const mounts = [];
    function selection(length = 1) {
        const node = {};
        const element = {
            0: node, length, markup: '', handlers: new Map(),
            html(markup) {
                this.markup = markup;
                for (const [, id] of markup.matchAll(/\bid="([^"]+)"/g)) {
                    const selector = '#' + id;
                    if (!selectors.has(selector)) selectors.set(selector, selection());
                }
                return this;
            },
            append(markup) { mounts.push(markup); return this.html(markup); },
            prop(key, value) { node[key] = value; return this; },
            on(_event, selector, callback) {
                if (callback) this.handlers.set(selector, callback);
                return this;
            },
            find: () => empty,
            hasClass: () => false,
            width: () => win.innerWidth,
            height: () => win.innerHeight,
            outerHeight: () => 44,
        };
        for (const method of ['attr', 'text', 'off', 'css', 'toggleClass', 'addClass', 'removeClass',
            'toggle', 'each', 'hide', 'show', 'empty', 'val']) element[method] = () => element;
        return element;
    }
    const empty = selection(0);
    const win = Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 900 });
    const doc = {};
    const select = selector => selectors.get(selector) ?? empty;
    for (const selector of ['body', doc, win]) selectors.set(selector, selection());
    for (const [key, value] of Object.entries({ $: select, window: win, document: doc })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, key, previous);
            else delete globalThis[key];
        });
    }

    const slot = () => select('#lpe_rail_ext_slot');
    const ready = [];
    win.addEventListener('lpe:rail-ready', () => ready.push(slot().markup));
    const popup = createLpeAppPopup({ getSettings: () => ({ enabled: true }) });
    assert.equal(popup.registerRailAction({ id: 'last', title: 'Last', onClick() {} }), true);
    popup.mount();
    assert.match(ready[0], /data-rail-ext-id="last"/);
    const rail = select('#lpe_rail');
    const divider = select('#lpe_rail_ext_divider');
    const drawer = select('#lpe_drawer');
    const bar = select('#lpe_drawer_ext_bar');
    assert.match(rail.markup, /<\/nav>\s*<div id="lpe_rail_ext_divider"[^>]*>.*<div id="lpe_rail_ext_slot"[^>]*><\/div>\s*<div class="lpe-rail-spacer">/);
    assert.match(mounts.find(markup => markup.includes('id="lpe_drawer"')), /id="lpe_drawer_ext_bar"/);

    let clicks = 0;
    popup.registerRailAction({ id: 'first', title: 'Map & Notes', glyph: '<', order: 10,
        onClick: () => { clicks++; }, isActive: () => clicks > 0 });
    assert.equal(divider[0].hidden, false);
    assert.equal(bar[0].hidden, false);
    assert.equal(bar.markup, slot().markup);
    assert.match(slot().markup, /data-rail-ext-id="first"[\s\S]*data-rail-ext-id="last"/);
    assert.match(slot().markup, /aria-label="Map &amp; Notes" aria-pressed="false"/);
    assert.match(slot().markup, /&lt;<\/span>/);

    const click = { currentTarget: { getAttribute: key => key === 'data-rail-ext-id' ? 'first' : null } };
    rail.handlers.get('[data-rail-ext-id]')(click);
    drawer.handlers.get('[data-rail-ext-id]')(click);
    assert.equal(clicks, 2);
    popup.syncRailExtensions();
    assert.match(slot().markup, /lpe-rail-ext-item active" data-rail-ext-id="first"[^>]*aria-pressed="true"/);
    popup.mount();
    assert.equal(ready[1], slot().markup);
    assert.equal(bar.markup, slot().markup);

    assert.equal(popup.unregisterRailAction('first'), true);
    assert.equal(popup.unregisterRailAction('last'), true);
    assert.equal(slot().markup, '');
    assert.equal(bar.markup, '');
    assert.equal(bar[0].hidden, true);
    assert.equal(divider[0].hidden, true);
});
