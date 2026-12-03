import { createCatalog } from './lore/catalog.js';
import { getMessageStamp } from '../store.js';

const owner = 'lpe-core';
const clock = 'lpe-live-clock';
const storySections = ['world', 'inv', 'story_notes', 'tracks', 'arc', 'entity_state', 'locations',
    'onscreen', 'offscreen_agendas', 'thoughts', 'health', 'custom_trackers', 'tracker_proposals',
    'entityMem', 'dam', 'pair', 'notebook'];
const coreCapabilities = ['state.write', 'state.read', 'state.propose', 'prefs.read', 'prefs.write', 'media.resolve', 'ui.surface',
    'host.stage-input', 'host.submit-input'];
const swipe = (type, extra = {}) => ({ scope: 'swipe', type, ...extra });
const set = (path, value) => ({ op: 'set', path, value });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const branchKey = id => id && JSON.stringify([id.chatId, id.messageId, id.swipeId]);
const same = (a, b) => branchKey(a) === branchKey(b);
const sharedScopes = id => id.characterId ? ['chat', 'global', 'character'] : ['chat', 'global'];

export const LPE_CORE_MANIFEST = {
    id: owner, version: '1.0.0', digest: 'sha256:' + '0'.repeat(64), engine: '^2.0.0-beta.1',
    provides: ['core.story'], requires: {}, conflicts: [], capabilities: coreCapabilities,
    scopes: ['ephemeral', 'swipe', 'chat'],
    schemas: [{ version: 1, paths: {
        ...Object.fromEntries(storySections.map(key => ['/' + key, swipe('json')])),
        '/world': swipe('object', { default: { ct: 0 } }),
        '/world/ct': swipe('integer', { min: 0, default: 0 }),
        '/story_notes': swipe('object', { default: {} }),
        '/tracker_proposals': swipe('array', { default: [] }),
        '/tracker_proposals/*': swipe('json'),
        '/card_vars': swipe('record', { default: {} }),
        '/card_vars/*': swipe('json'),
        '/core-context': swipe('object', { hidden: true, default: {} }),
        '/core-context/migrated': swipe('boolean'),
        '/core-context/varsSeeded': swipe('boolean'),
        '/core-context/accepted': swipe('string'),
    } }],
    overlays: [], uiMounts: [],
};

let warnedLegacyEjs = false;
export function shouldRunLegacyEjs(settings = {}, warn = message => console.warn(message)) {
    if (settings.ejsEnabled === false) return false;
    if (settings.v2RuntimeEnabled === false) return true;
    if (settings.legacyEjsOptIn !== true) return false;
    if (!warnedLegacyEjs) {
        warnedLegacyEjs = true;
        warn('[LPE] Legacy EJS is deprecated. It runs card code in the SillyTavern page and should only be enabled for trusted cards.');
    }
    return true;
}

const installed = new WeakSet();
function installCore(api) {
    if (installed.has(api)) return;
    api.registerPackage(LPE_CORE_MANIFEST);
    const existing = api.lockfile().packages.find(pkg => pkg.id === owner)?.grants ?? [];
    for (const cap of coreCapabilities) if (!existing.includes(cap)) api.grant(owner, cap);
    const generation = api.generation;
    generation.registerAdapter(clock, ({ turn, branch }) =>
        [set('/world/ct', turn), set('/core-context/accepted', branch)], { owner });
    const rules = [
        ...storySections.map(key => [key === 'tracker_proposals' ? 'inline_lpe' : 'clerk', '/' + key]),
        ['inline_snapshot', '/world/era'],
        ['inline_lpe', '/story_notes/vent'],
        ['inline_lpe', '/story_notes/receipt'],
        ['inline_mvu', '/card_vars'],
        [clock, '/world/ct'],
        [clock, '/core-context/accepted'],
    ];
    for (const [producerId, prefix] of rules) generation.registerAuthority({ scope: 'swipe', prefix, producerId });
    installed.add(api);
}

function jsonData(value) {
    if (Array.isArray(value)) return value.map(jsonData);
    if (!record(value)) return value;
    return Object.fromEntries(Object.entries(value).filter(([key, child]) =>
        child !== undefined && !key.startsWith('_') && !['constructor', 'prototype'].includes(key))
        .map(([key, child]) => [key, jsonData(child)]));
}

export function storyProjection(state) {
    return Object.fromEntries(storySections.filter(key => state?.[key] !== undefined)
        .map(key => [key, jsonData(state[key])]));
}

function pointerPart(key) {
    return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

// Submit leaves for sections with more specific inline/clock authorities so that
// the coordinator can arbitrate those fields independently.
export function clerkStoryCommands(before, after) {
    const commands = [];
    function diff(path, previous, next) {
        if (JSON.stringify(previous) === JSON.stringify(next)) return;
        if (record(next) && (path === '/world' || path === '/story_notes')) {
            for (const [key, value] of Object.entries(next)) diff(path + '/' + pointerPart(key), previous?.[key], value);
        } else commands.push(set(path, next));
    }
    for (const [key, value] of Object.entries(storyProjection(after))) {
        if (key !== 'tracker_proposals') diff('/' + key, before?.[key], value);
    }
    return commands.filter(command => !['/world/ct', '/world/era', '/story_notes/vent', '/story_notes/receipt'].includes(command.path));
}

/** Adapt the live swipe projections to the v1 HUD and editor interfaces. */
export function createCutoverStoreView(options) {
    const { fallbackStore, getContext, emptyState } = options;
    const chat = () => getContext().chat ?? [];
    const active = () => options.cutover?.isActive() && options.v2Api;
    const identity = index => options.cutover.resolveIdentity(index);

    function normalize(raw) {
        const state = emptyState();
        for (const [section, value] of Object.entries(storyProjection(raw))) {
            state[section] = record(state[section]) && record(value) ? { ...state[section], ...value } : value;
        }
        return state;
    }

    function read(id) {
        return id ? options.v2Api.read(id, 'swipe', '') : {};
    }

    function entryFor(uid, seq, swipeIndex) {
        return { id: 'v2:' + uid + ':' + swipeIndex, uid, seq, swipe: swipeIndex, source: 'v2', status: 'synced', disabled: false };
    }

    const view = {
        resolveMessageStamp(msg, index) {
            const uid = msg?.lpe_v2_kernel?.messageId;
            return uid ? { uid, seq: index } : (fallbackStore.resolveMessageStamp?.(msg, index) ?? getMessageStamp(msg));
        },
        hasState() {
            const state = read(identity());
            const flags = state['core-context'];
            if (flags?.accepted || flags?.migrated || flags?.varsSeeded || Object.keys(state.card_vars ?? {}).length) return true;
            const base = emptyState();
            const projected = normalize(state);
            return storySections.some(section => JSON.stringify(projected[section]) !== JSON.stringify(base[section]));
        },
        getState() {
            return normalize(read(identity()));
        },
        getStateAt(seq, tl) {
            const step = tl?.steps.find(item => item.entry.seq === seq);
            if (step) return step.state;
            return normalize(read(identity(Number.isSafeInteger(seq) && chat()[seq] ? seq : undefined)));
        },
        timeline() {
            const base = emptyState();
            const steps = [];
            for (const [seq, msg] of chat().entries()) {
                const uid = msg?.lpe_v2_kernel?.messageId;
                if (!uid || msg.is_user || msg.is_system) continue;
                const id = identity(seq);
                if (!id) continue;
                const state = normalize(read(id));
                const prevState = steps.at(-1)?.state ?? base;
                const diff = storySections.filter(section => JSON.stringify(prevState[section]) !== JSON.stringify(state[section]));
                steps.push({ entry: entryFor(uid, seq, msg.swipe_id ?? 0),
                    prevState, state, diff, warnings: [] });
            }
            return { base, steps };
        },
        getStep(uid, tl = view.timeline()) {
            return tl.steps.find(step => step.entry.uid === uid) ?? null;
        },
        getEntryFor(uid, swipeIndex) {
            if (!uid) return null;
            const seq = chat().findIndex(msg => !msg?.is_user && !msg?.is_system && msg?.lpe_v2_kernel?.messageId === uid);
            if (seq < 0) return null;
            const selected = chat()[seq].swipe_id ?? 0;
            return swipeIndex === undefined || swipeIndex === selected ? entryFor(uid, seq, selected) : null;
        },
        getCardVars() {
            const id = identity();
            return id ? (options.v2Api.read(id, 'swipe', '/card_vars') ?? {}) : {};
        },
        addUserEdit(nextState, opts = {}) {
            const seq = opts.seq ?? opts.afterSeq;
            const id = identity(Number.isSafeInteger(seq) && chat()[seq] ? seq : undefined);
            if (!id) return null;
            const raw = storyProjection(read(id));
            const before = normalize(raw);
            const commands = [];
            for (const [section, value] of Object.entries(storyProjection(nextState))) {
                const path = '/' + section;
                if (JSON.stringify(before[section]) === JSON.stringify(value)) continue;
                if (record(value) && (section === 'world' || section === 'story_notes')) {
                    for (const [key, child] of Object.entries(value)) {
                        if (JSON.stringify(before[section]?.[key]) !== JSON.stringify(child)) {
                            commands.push(set(path + '/' + pointerPart(key), child));
                        }
                    }
                    for (const key of Object.keys(raw[section] ?? {})) {
                        if (!Object.hasOwn(value, key)) commands.push({ op: 'remove', path: path + '/' + pointerPart(key) });
                    }
                } else commands.push(set(path, value));
            }
            const api = options.v2Api;
            const expectedRevision = api.revision(id);
            const key = 'lpe:user-edit:' + expectedRevision;
            if (commands.length && !api.propose({ identity: id, owner, key, expectedRevision, scope: 'swipe', commands }).ok) {
                return null;
            }
            return { id: branchKey(id) + ':' + key };
        },
    };
    return new Proxy(view, {
        get(target, key) {
            if (active() && Object.hasOwn(target, key)) return target[key];
            const method = fallbackStore[key];
            if (key === 'resolveMessageStamp' && typeof method !== 'function') return getMessageStamp;
            return typeof method === 'function' ? method.bind(fallbackStore) : method;
        },
    });
}

export function createCutoverController({
    v2Api: api, getSettings = () => ({}), getContext = () => ({}),
    resolveIdentity = index => api?.bindMessage?.(index),
    getMemoryContribution = input => globalThis.__lpeDmApi?.buildPromptContribution?.(input),
    parseInitVars = () => null, parseSnapshot, onError = error => console.warn('[LPE] v2 cutover:', error.message),
    placeWidget = () => {},
} = {}) {
    if (api?.version === 2) installCore(api);
    let liveIdentity;
    let prompt;
    let task;
    let aborted = false;
    let generationType;
    let disposed = false;
    let loreEntries = [];
    const registered = new Map();
    const mounts = new Map();
    const failure = code => ({ ok: false, code });
    const isActive = () => !disposed && api?.version === 2 && getSettings().enabled !== false && getSettings().v2RuntimeEnabled !== false;

    function identityAt(index) {
        const context = getContext();
        if (Number.isSafeInteger(index)) return resolveIdentity(index);
        const last = (context.chat?.length ?? 0) - 1;
        return (last >= 0 ? resolveIdentity(last) : undefined) ?? context.chatMetadata?.lpe_v2_kernel?.root ?? liveIdentity;
    }

    function propose(identity, key, commands) {
        return api.propose({ identity, owner, key, expectedRevision: api.revision(identity), scope: 'swipe', commands });
    }

    function migrateLegacy(identity = identityAt()) {
        if (!isActive() || !identity || api.read(identity, 'swipe', '/core-context/migrated')) return null;
        const { chatMetadata, chat } = getContext();
        if (!chatMetadata?.lpe_state && !chatMetadata?.vexa_state) return null;
        const imported = api.importV1Journal(chatMetadata, chat);
        const existing = api.read(identity, 'swipe', '');
        const initial = storyProjection(imported.swipe);
        const commands = [set('/core-context/migrated', true)];
        for (const [key, value] of Object.entries(initial)) {
            if (existing[key] === undefined || (key === 'story_notes' && !Object.keys(existing[key]).length) || (key === 'world' && JSON.stringify(existing.world) === '{"ct":0}') ||
                (key === 'tracker_proposals' && !existing.tracker_proposals.length)) commands.push(set('/' + key, value));
        }
        if (!Object.keys(existing.card_vars ?? {}).length && Object.keys(imported.chat.card_vars ?? {}).length) {
            commands.push(set('/card_vars', jsonData(imported.chat.card_vars)), set('/core-context/varsSeeded', true));
        }
        return propose(identity, 'lpe:legacy-seed', commands);
    }

    function seedInitVars(entries, identity = identityAt()) {
        if (!isActive() || !identity || api.read(identity, 'swipe', '/core-context/varsSeeded') ||
            Object.keys(api.read(identity, 'swipe', '/card_vars') ?? {}).length) return null;
        const seed = parseInitVars(entries);
        if (!record(seed) || !Object.keys(seed).length) return null;
        return propose(identity, 'lpe:initvars', [set('/card_vars', jsonData(seed)), set('/core-context/varsSeeded', true)]);
    }

    function onWorldInfo(entries = []) {
        if (!isActive()) return null;
        const flattened = Array.isArray(entries) ? entries : [
            entries?.globalLore, entries?.characterLore, entries?.chatLore, entries?.personaLore,
        ].flatMap(bucket => Array.isArray(bucket) ? bucket : []);
        // ST supplies already-selected World Info in its prompt. Keep a detached
        // catalog for v2 overlays without modifying ST's loaded entries.
        loreEntries = flattened.filter(entry => entry && typeof entry.content === 'string')
            .map((entry, index) => ({ id: 'st-lore-' + index, key: entry.key, content: entry.content,
                constant: entry.constant === true, enabled: !entry.disable }));
        const id = identityAt();
        if (!id) return null;
        migrateLegacy(id);
        return seedInitVars(flattened, id);
    }

    function onPromptReady(data) {
        if (!isActive() || !Array.isArray(data?.chat) || ['quiet', 'impersonate'].includes(generationType)) return false;
        if (data.__lpeV2Composed) return true;
        const identity = identityAt();
        if (!identity) return false;
        migrateLegacy(identity);
        const state = api.read(identity, 'resolved', '');
        const messages = data.chat.filter(message =>
            !String(message?.content ?? '').includes('<lpe_dynamic_memory>') || message.role !== 'system');
        const contribution = getMemoryContribution({ identity, messages, lpeState: state, turn: state.world?.ct });
        const loreCatalog = createCatalog('st-world-info', loreEntries.filter(entry =>
            !messages.some(message => typeof message.content === 'string' && message.content.includes(entry.content))));
        const composed = api.generation.composePrompt({ identity, messages, contributions: contribution ? [contribution] : [],
            turnIndex: state.world?.ct ?? 0, lore: { catalog: loreCatalog } });
        data.chat.splice(0, data.chat.length, ...structuredClone(composed.messages));
        data.__lpeV2Composed = true;
        prompt = composed;
        return true;
    }

    function promptFor(identity, composed) {
        if (!composed || same(composed.identity, identity)) return composed;
        let parent = api.ancestry(identity);
        for (let depth = 0; parent && depth < 64 && !same(parent.identity, composed.identity); depth++) {
            parent = api.ancestry(parent.identity);
        }
        if (!parent || !same(parent.identity, composed.identity) || parent.revision !== composed.branchRevision ||
            api.revision(composed.identity) !== composed.branchRevision) throw new Error('STALE_PROMPT');
        const sharedRevisions = Object.fromEntries(sharedScopes(identity).map(scope => [scope, api.scopeRevision(identity, scope)]));
        if (Object.keys(sharedRevisions).some(scope => composed.sharedRevisions[scope] !== sharedRevisions[scope])) {
            throw new Error('STALE_SCOPE');
        }
        const simulationRevision = api.simulationRevision(identity);
        return { ...composed, identity, branchRevision: api.revision(identity), simulationRevision, sharedRevisions,
            stagedTriggerState: composed.stagedTriggerState && { ...composed.stagedTriggerState,
                chatId: identity.chatId, swipeId: identity.swipeId, messageId: identity.messageId, branchRevision: simulationRevision } };
    }

    function cancel(code = 'ABORTED', { clearPrompt = true } = {}) {
        if (task) {
            task.cancelled = code;
            if (task.generationId) api.generation.abortGeneration(task.generationId);
            task = undefined;
        }
        if (clearPrompt) prompt = undefined;
        aborted = true;
    }

    function onGenerationStarted(type, _params, dryRun) {
        if (dryRun) return;
        cancel('REPLACED');
        generationType = type;
        aborted = false;
    }

    async function onProcessReply({ index, swipe, replyText, runClerk, currentText, force = false } = {}) {
        if (!isActive()) return failure('V1_FALLBACK');
        if (!force && (aborted || ['quiet', 'impersonate'].includes(generationType))) return failure('ABORTED');
        if (task) return failure('BUSY');
        const identity = identityAt(index);
        if (!identity || !String(replyText ?? '').trim()) return failure('NO_REPLY');
        const liveSwipe = getContext().chat?.[index]?.swipe_id ?? 0;
        if (swipe !== undefined && liveSwipe !== swipe) return failure('STALE_SWIPE');
        const branch = branchKey(identity);
        const alreadyAccepted = api.read(identity, 'swipe', '/core-context/accepted') === branch;
        if (alreadyAccepted && !force) return failure('ALREADY_ACCEPTED');
        const job = {};
        task = job;
        const composed = force ? undefined : prompt;
        if (!force) prompt = undefined;
        const { generation } = api;
        try {
            const generationRecord = generation.beginGeneration({ identity, mode: 'story',
                prompt: promptFor(identity, composed), enableMvu: getSettings().v2EnableMvu === true });
            job.generationId = generationRecord.generationId;
            const output = generation.processOutput({ generationId: job.generationId, text: replyText });
            if (!output.ok) return output;
            const before = api.read(identity, 'swipe', '');
            const correlate = { ...generationRecord, textHash: output.textHash };
            const snapshot = parseSnapshot?.(output.envelope.inlineSnapshot?.raw ?? replyText);
            const snapshotTurn = snapshot?.world?.ct;
            const nextTurn = (before.world?.ct ?? 0) + (alreadyAccepted ? 0 : 1);
            const turn = generation.stageProposal({ ...correlate, producerId: clock, idempotencyKey: 'live-clock:' + generationRecord.generationId,
                observation: { turn: Number.isSafeInteger(snapshotTurn) && snapshotTurn > 0
                    ? Math.max(nextTurn, snapshotTurn) : nextTurn, branch } });
            if (!turn.ok) return turn;

            const observation = snapshot ? clerkStoryCommands(before, snapshot) : runClerk
                ? await runClerk({ identity, index, swipe, replyText, envelope: output.envelope, previous: before })
                : null;
            if (job.cancelled || !isActive()) return failure(job.cancelled ?? 'ABORTED');
            if (observation?.ok === false) return observation;
            if (observation && (!Array.isArray(observation) || observation.length)) {
                const clerk = generation.submitProposal({ ...correlate, idempotencyKey: 'live-clerk:' + generationRecord.generationId, observation });
                if (!clerk.ok) return clerk;
            }
            const now = currentText ? currentText() : replyText;
            if (typeof now !== 'string') return failure('STALE_TEXT');
            const receipt = generation.acceptGeneration(job.generationId, { textHash: output.textHash, currentText: now });
            if (receipt.ok) job.committed = true;
            return receipt;
        } catch (error) {
            if (job.cancelled) return failure(job.cancelled);
            onError(error);
            return failure(error.message === 'STALE_PROMPT' ? 'STALE_PROMPT' : 'CUTOVER_FAILED');
        } finally {
            if (job.generationId && !job.committed && !job.cancelled) generation.abortGeneration(job.generationId);
            if (task === job) task = undefined;
        }
    }

    function mountInlineWidget({ identity, html, target, mountId }) {
        if (!isActive() || !identity) return null;
        let widgetId = registered.get(html);
        if (!widgetId) {
            if (registered.size >= 128) return null;
            widgetId = owner + '-inline-' + registered.size;
            api.widgets.registerWidget({ id: widgetId, packageId: owner, html,
                allowedSurfaces: ['inline'], defaultSurface: 'inline',
                capabilities: ['state.read', 'state.propose', 'prefs.read', 'prefs.write', 'media.resolve', 'ui.surface',
                    'host.stageInput', 'host.submitInput'],
                readPaths: storySections.map(key => '/' + key).concat('/card_vars'), proposePaths: ['/card_vars'] });
            registered.set(html, widgetId);
        }
        placeWidget(mountId, target);
        return api.widgets.mount({ widgetId, identity, mountId, surface: 'inline', ariaLabel: 'Card interface' });
    }

    function refreshWidgets(candidates = []) {
        const keep = new Set();
        if (isActive()) {
            for (const spec of candidates.slice(-6)) {
                keep.add(spec.mountId);
                const old = mounts.get(spec.mountId);
                const revision = spec.identity ? api.revision(spec.identity) : undefined;
                if (old?.target === spec.target && old.html === spec.html && same(old.identity, spec.identity) &&
                    old.revision === revision && api.widgets.touchMount(spec.mountId)) continue;
                if (old) {
                    api.widgets.unmount(spec.mountId, 'updated');
                    mounts.delete(spec.mountId);
                }
                if (mountInlineWidget(spec)) mounts.set(spec.mountId, { ...spec, revision });
            }
        }
        for (const id of mounts.keys()) {
            if (!keep.has(id)) {
                api.widgets.unmount(id, 'cutover-refresh');
                mounts.delete(id);
            }
        }
    }

    const unsubscribe = api?.version === 2 ? [
        api.on('CHAT_LOADED', event => { liveIdentity = event.identity; }),
    ] : [];

    return Object.freeze({
        isActive, migrateLegacy, seedInitVars, onWorldInfo, onPromptReady, onProcessReply, onGenerationStarted,
        resolveIdentity: identityAt, mountInlineWidget, refreshWidgets, cancel,
        onChatChanged() { cancel('CHAT_CHANGED'); aborted = false; generationType = undefined; loreEntries = []; refreshWidgets([]); },
        dispose() {
            cancel('DISPOSED');
            disposed = true;
            refreshWidgets([]);
            for (const off of unsubscribe) off();
        },
    });
}

/** Browser-only transport, invoked from the ST entrypoint. */
export function createCutoverWidgetHost({ window: win, document, getApi, isEnabled, getSettings, stageInput, submitInput, notify }) {
    const targets = new Map();
    const frames = new Map();
    const folds = new Map();
    const confirmations = new Map();

    function closeConfirmation(id) {
        confirmations.get(id)?.remove();
        confirmations.delete(id);
    }

    function unfoldSource(id) {
        folds.get(id)?.();
        folds.delete(id);
    }

    function foldSource(id, target) {
        if (getSettings?.()?.rendererCollapseCode === 'none' || target.tagName !== 'PRE') return;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.setAttribute('data-lpe-v2-folded', '1');
        const { hidden, style } = target;
        const display = style.getPropertyValue('display');
        const priority = style.getPropertyPriority('display');
        function restoreDisplay() {
            if (display) style.setProperty('display', display, priority);
            else style.removeProperty('display');
        }
        function showSource(show) {
            target.hidden = !show;
            if (show) restoreDisplay();
            else style.setProperty('display', 'none', 'important');
            toggle.textContent = show ? 'Hide HTML source' : 'Show HTML source';
            toggle.setAttribute('aria-expanded', String(show));
        }
        showSource(false);
        toggle.addEventListener('click', () => showSource(target.hidden));
        folds.set(id, () => {
            target.hidden = hidden;
            restoreDisplay();
            toggle.remove();
        });
        target.before(toggle);
    }

    function unmountFrame(id) {
        closeConfirmation(id);
        unfoldSource(id);
        frames.get(id)?.remove();
        frames.delete(id);
        targets.delete(id);
    }

    function mountFrame(descriptor) {
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', descriptor.sandbox);
        frame.referrerPolicy = 'no-referrer';
        frame.title = descriptor.ariaLabel ?? 'LPE card interface';
        frame.style.cssText = 'width:100%;height:120px;border:0';
        frame.srcdoc = descriptor.srcdoc;
        const target = targets.get(descriptor.mountId);
        if (target?.isConnected) {
            target.after(frame);
            foldSource(descriptor.mountId, target);
        } else (document.querySelector('#chat') ?? document.body).append(frame);
        frames.set(descriptor.mountId, frame);
        targets.delete(descriptor.mountId);
        queueMicrotask(() => {
            if (!frame.isConnected || !isEnabled()) return;
            const api = getApi();
            const mount = api?.widgets.listMounts().find(item => item.mountId === descriptor.mountId);
            if (mount) {
                const source = frame.contentWindow;
                api.widgets.bindSource(mount.sessionId, source, message => source.postMessage(message, '*'));
            }
        });
    }

    function onMessage(event) {
        const message = event.data;
        if (!isEnabled() || event.origin !== 'null' || message?.type !== 'LPE_WIDGET_RPC') return;
        const entry = [...frames].find(([, frame]) => frame.contentWindow === event.source);
        if (!entry) return;
        const [id, frame] = entry;
        if (frames.get(id) !== frame || !frame.isConnected) return;
        const api = getApi();
        if (!api) return;
        const submit = message.method === 'host.submitInput' || message.method === 'submitInput';
        const text = message.payload?.text;
        const hasText = typeof text === 'string' && Boolean(text.trim());
        if (submit && hasText && getSettings?.()?.rendererAllowAutoSend !== false) {
            closeConfirmation(id);
            api.widgets.handleRpc(message, { source: event.source, userGesture: true, confirmed: true });
            return;
        }
        const result = api.widgets.handleRpc(message, { source: event.source });
        if (result?.code !== 'CONFIRMATION_REQUIRED' || !submit || !hasText) return;
        closeConfirmation(id);
        const bar = document.createElement('div');
        bar.className = 'lpe-card-confirm-bar';
        const preview = document.createElement('span');
        preview.textContent = 'Send from card: ' + text.slice(0, 180);
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Send';
        button.addEventListener('click', click => {
            if (!click.isTrusted) return;
            closeConfirmation(id);
            if (!isEnabled() || frames.get(id) !== frame || !frame.isConnected) return;
            api.widgets.handleRpc(message, { source: event.source, userGesture: true, confirmed: true });
        });
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => closeConfirmation(id));
        bar.append(preview, button, cancel);
        frame.after(bar);
        confirmations.set(id, bar);
    }

    win.addEventListener('message', onMessage);
    return {
        widgets: {
            requireBoundSource: true,
            domAdapter: { mountFrame, unmountFrame },
            onResize(session, height) {
                const frame = frames.get(session.mountId);
                if (frame) frame.style.height = height + 'px';
            },
            onStageInput: (_session, text) => stageInput?.(text),
            onToast: (_session, { message, level }) => notify?.(message, level),
            onSubmitInput: (_session, text) => submitInput(text),
        },
        placeWidget: (id, target) => targets.set(id, target),
        dispose() {
            win.removeEventListener('message', onMessage);
            for (const id of frames.keys()) unmountFrame(id);
            targets.clear();
        },
    };
}
