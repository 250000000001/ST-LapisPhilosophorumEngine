import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import { createHost } from '../src/v2/index.js';
import { installV2 } from '../src/v2/sillyTavern.js';
import {
    SANDBOX_ATTR,
    FORBIDDEN_SANDBOX_TOKENS,
    validateSandboxAttribute,
    createCapabilityPolicy,
    buildWidgetCsp,
} from '../src/v2/widgets/capabilities.js';
import {
    createMediaBroker,
    validateMediaSource,
    SANITIZED_IMAGE_ATTRS,
} from '../src/v2/widgets/mediaBroker.js';
import { createWidgetPreferences } from '../src/v2/widgets/preferences.js';
import {
    WIDGET_BRIDGE_CHANNEL,
    LEGACY_CARD_CHANNELS,
    buildWidgetBridgeBootstrap,
} from '../src/v2/widgets/bridge.js';

function makePanelManifest(id = 'custom-panel', extra = {}) {
    return {
        id,
        version: '1.0.0',
        digest: 'sha256:' + 'd'.repeat(64),
        engine: '^2.0.0-beta.1',
        provides: [],
        requires: {},
        conflicts: [],
        capabilities: [
            'state.write',
            'state.read',
            'state.propose',
            'prefs.read',
            'prefs.write',
            'media.resolve',
            'ui.surface',
            'host.stage-input',
            'host.submit-input',
        ],
        scopes: ['ephemeral', 'swipe', 'chat'],
        schemas: [{
            version: 1,
            paths: {
                '/panel': { scope: 'swipe', type: 'object' },
                '/panel/hp': { scope: 'swipe', type: 'integer', default: 10 },
                '/panel/_secret': { scope: 'swipe', type: 'string', default: 'private-underscore' },
                '/panel/gmSecret': { scope: 'swipe', type: 'string', hidden: true, default: 'hidden-schema' },
                '/card_vars': { scope: 'swipe', type: 'record', default: {} },
                '/card_vars/*': { scope: 'swipe', type: 'json' },
                '/readonly': { scope: 'swipe', type: 'string', readOnly: true, default: 'locked' },
            },
        }],
        overlays: [],
        uiMounts: [],
        ...extra,
    };
}

function makeStSession() {
    const names = [
        'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED',
        'MESSAGE_SWIPE_DELETED', 'CHAT_CHANGED', 'CHAT_RENAMED', 'GENERATION_STARTED',
        'WORLDINFO_ENTRIES_LOADED',
    ];
    const target = { __lpeApi: { version: 1 } };
    const ctx = {
        extensionSettings: {},
        chatMetadata: {},
        chatId: 'chat-w1',
        characterId: 0,
        characters: [{ avatar: 'hero.png' }],
        chat: [{ mes: 'intro' }, { swipes: ['left', 'right'], swipe_id: 0 }],
        eventSource: new EventEmitter(),
        eventTypes: Object.fromEntries(names.map(s => [s, s])),
    };
    return { target, ctx, options: { target, getContext: () => ctx, saveChat() {}, saveSettings() {} } };
}

test('sandbox attributes, strict CSP, and bootstrap isolation invariants hold', () => {
    assert.equal(validateSandboxAttribute(SANDBOX_ATTR), 'allow-scripts');
    for (const token of FORBIDDEN_SANDBOX_TOKENS) {
        assert.throws(() => validateSandboxAttribute(`allow-scripts ${token}`));
    }
    assert.throws(() => createCapabilityPolicy({
        packageId: 'p', mountId: 'm', chatId: 'c', mediaOrigins: ['http://cdn.example.com'],
    }), /HTTPS/);
    assert.throws(() => createCapabilityPolicy({
        packageId: 'p', mountId: 'm', chatId: 'c', mediaOrigins: ['https://127.0.0.1'],
    }), /Private/);

    const policy = createCapabilityPolicy({
        packageId: 'pkg',
        mountId: 'm1',
        chatId: 'c1',
        capabilities: ['state.read', 'media.resolve'],
        mediaOrigins: ['https://cdn.example.com'],
        fontOrigins: ['https://fonts.example.com'],
    });
    const deniedCsp = buildWidgetCsp(policy, { hasHostGrant: () => false });
    assert.ok(deniedCsp.includes("img-src 'none'"));
    assert.ok(deniedCsp.includes("font-src 'none'"));
    assert.ok(deniedCsp.includes("connect-src 'none'"));
    assert.ok(deniedCsp.includes("script-src 'unsafe-inline' blob:"));

    const grantedCsp = buildWidgetCsp(policy, { hasHostGrant: () => true });
    assert.ok(grantedCsp.includes('img-src data:;'));
    assert.ok(grantedCsp.includes("font-src 'none'"));
    assert.doesNotMatch(grantedCsp, /https:\/\//);
    assert.equal(grantedCsp.includes('script-src https:'), false);

    const boot = buildWidgetBridgeBootstrap({
        sessionId: 's1', token: 't1', packageId: 'pkg', mountId: 'm1', chatId: 'c1', swipeId: 'sw1',
        initialState: { trap: '</script><script>alert(1)</script>' },
    });
    assert.ok(boot.includes('window,"LPECard"'));
    assert.ok(boot.includes('window,"VexaCard"'));
    assert.ok(boot.includes('\\u003c/script\\u003e'));
    assert.equal(boot.includes('Math.random'), false);
    assert.equal(boot.includes('localStorage'), false);
    assert.equal(boot.includes('sessionStorage'), false);
});

test('bridge enforces token/source binding, revocation, payload limits, and deterministic rate limits', () => {
    let nowMs = 10000;
    const host = createHost({
        widgets: {
            now: () => nowMs,
            rateLimits: { maxRpcsPerSec: 3, maxResizesPerSec: 2, toastCooldownMs: 1500, submitCooldownMs: 300 },
        },
    });
    const { api } = host;
    const manifest = makePanelManifest();
    api.registerPackage(manifest);
    for (const cap of manifest.capabilities) api.grant(manifest.id, cap);

    const id = { chatId: 'c-sec', messageId: 'm1', swipeId: 's1' };
    api.open(id);
    api.widgets.registerWidget({
        id: 'sec-widget',
        packageId: manifest.id,
        html: '<div>Security Check</div>',
        capabilities: ['state.read', 'state.propose', 'ui.surface'],
        readPaths: ['/panel'],
        proposePaths: ['/panel'],
    });

    const frameSrc = { id: 'iframe-a' };
    const evilSrc = { id: 'evil' };
    const mount = api.widgets.mount({ widgetId: 'sec-widget', identity: id, source: frameSrc });

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: 'bad-token', method: 'state.read', payload: { path: '/panel/hp' },
    }, { source: frameSrc }).code, 'SESSION_REVOKED');

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'state.read', payload: { path: '/panel/hp' },
    }, { source: evilSrc }).code, 'SOURCE_MISMATCH');

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'state.read', payload: JSON.parse('{"__proto__":{"poll":1}}'),
    }, { source: frameSrc }).code, 'FORBIDDEN_KEY');
    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'state.read', payload: { __proto__: { poll: 1 } },
    }, { source: frameSrc }).code, 'INVALID_PAYLOAD');

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'state.read',
        payload: { path: '/panel', junk: 'x'.repeat(70000) },
    }, { source: frameSrc }).code, 'PAYLOAD_TOO_LARGE');

    for (let i = 0; i < 3; i++) {
        assert.equal(api.widgets.handleRpc({
            channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'state.read', payload: { path: '/panel/hp' },
        }, { source: frameSrc }).ok, true);
    }
    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'state.read', payload: { path: '/panel/hp' },
    }, { source: frameSrc }).code, 'RATE_LIMITED');

    nowMs += 1100;
    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'ui.toast', payload: { message: 'one' },
    }, { source: frameSrc }).ok, true);
    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'ui.toast', payload: { message: 'two' },
    }, { source: frameSrc }).code, 'RATE_LIMITED');

    api.revoke(manifest.id, 'state.read');
    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'state.read', payload: { path: '/panel/hp' },
    }, { source: frameSrc }).code, 'CAPABILITY_DENIED');

    api.widgets.unmount(mount.mountId);
    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mount.token, method: 'state.propose',
        payload: { commands: { op: 'replace', path: '/panel/hp', value: 5 } },
    }, { source: frameSrc }).code, 'SESSION_REVOKED');
});

test('widgets reject stale swipes/revisions, strip hidden fields, push live updates, and gate submitInput', () => {
    const staged = [];
    const submitted = [];
    const pushed = [];
    const { api } = createHost({
        widgets: {
            onStageInput: (_s, text) => staged.push(text),
            onSubmitInput: (_s, text) => submitted.push(text),
        },
    });
    const manifest = makePanelManifest();
    api.registerPackage(manifest);
    for (const cap of manifest.capabilities) api.grant(manifest.id, cap);

    const idA = { chatId: 'c-rev', messageId: 'm1', swipeId: 'swipe-a' };
    const idB = { chatId: 'c-rev', messageId: 'm1', swipeId: 'swipe-b' };
    api.open(idA);
    api.open(idB);

    api.widgets.registerWidget({
        id: 'hud',
        packageId: manifest.id,
        html: '<p>HUD</p>',
        capabilities: ['state.read', 'state.propose', 'host.stageInput', 'host.submitInput'],
        readPaths: ['/panel'],
        proposePaths: ['/panel'],
        requireSubmitConfirmation: true,
    });

    const mountA = api.widgets.mount({
        widgetId: 'hud',
        identity: idA,
        postToWidget: msg => pushed.push(msg),
    });

    assert.equal(mountA.iframeDescriptor.sandbox, 'allow-scripts');
    const readRoot = api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, id: 'r1', method: 'state.read', payload: { path: '/panel' },
    });
    assert.deepEqual(readRoot.result, { hp: 10 });

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, method: 'state.subscribe', payload: { scope: 'swipe', path: '/panel' },
    }).ok, true);

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, method: 'state.propose',
        payload: { commands: { op: 'replace', path: '/readonly', value: 'hack' } },
    }).code, 'PATH_DENIED');

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, method: 'state.propose',
        payload: { swipeId: 'swipe-b', commands: { op: 'replace', path: '/panel/hp', value: 4 } },
    }).code, 'STALE_SWIPE');

    const commitRes = api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, id: 'p1', method: 'state.propose',
        payload: { commands: { op: 'replace', path: '/panel/hp', value: 8 } },
    });
    assert.equal(commitRes.ok, true);
    assert.equal(api.read(idA, 'swipe', '/panel/hp'), 8);
    assert.equal(api.read(idB, 'swipe', '/panel/hp'), 10);

    const subEvent = pushed.find(m => m.event === 'state');
    assert.deepEqual(subEvent.payload, { hp: 8 });
    assert.equal(subEvent.revision, 1);

    const hist = api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, method: 'state.history', payload: {},
    });
    assert.equal(hist.ok, true);
    assert.equal(JSON.stringify(hist.result).includes('_secret'), false);
    assert.equal(JSON.stringify(hist.result).includes('hidden-schema'), false);

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, method: 'state.propose',
        payload: { branchRevision: 0, commands: { op: 'replace', path: '/panel/hp', value: 3 } },
    }).code, 'STALE_REVISION');

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, method: 'host.stageInput', payload: { text: 'Cast fireball' },
    }).ok, true);
    assert.deepEqual(staged, ['Cast fireball']);

    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, method: 'host.submitInput', payload: { text: 'Attack' },
    }).code, 'CONFIRMATION_REQUIRED');
    assert.equal(api.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL, token: mountA.token, method: 'host.submitInput', payload: { text: 'Attack' },
    }, { userGesture: true, confirmed: true }).ok, true);
    assert.deepEqual(submitted, ['Attack']);
});

test('media broker blocks unsafe schemes/SSRF/traversal, pins digests, and walks deterministic fallbacks', async () => {
    const blocked = [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'blob:https://cdn.example.com/123',
        'http://cdn.example.com/map.png',
        'data:text/html,<script>alert(1)</script>',
        'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        'https://user:pass@cdn.example.com/a.png',
        '//cdn.example.com/a.png',
        '../secret.png',
        'assets\\map.png',
        'https://localhost/a.png',
        'https://127.0.0.1/a.png',
        'https://10.0.0.5/a.png',
        'https://192.168.1.2/a.png',
        'https://169.254.169.254/latest',
        'https://[::1]/a.png',
        'https://[::ffff:127.0.0.1]/a.png',
        'https://2130706433/a.png',
    ];
    for (const bad of blocked) {
        const res = validateMediaSource(bad, { allowedOrigins: ['https://cdn.example.com'] });
        assert.equal(res.ok, false, 'Expected rejection for: ' + bad);
    }

    const tinyPngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const tinyPngData = 'data:image/png;base64,' + Buffer.from(tinyPngBytes).toString('base64');
    const hashBuf = await globalThis.crypto.subtle.digest('SHA-256', tinyPngBytes);
    const pngDigest = 'sha256:' + Array.from(new Uint8Array(hashBuf), b => b.toString(16).padStart(2, '0')).join('');

    const broker = createMediaBroker({
        allowedOriginsByPackage: { world: ['https://cdn.example.com'] },
        packageRoots: { world: 'packages/world-2d' },
        assetDigests: { 'world:packages/world-2d/assets/fallback.png': pngDigest },
    });

    const resolved = broker.resolve({
        packageId: 'world',
        runtimeOverride: 'https://evil.example.net/x.png',
        configuredSrc: 'https://127.0.0.1/local.png',
        packageLocalFallback: './assets/fallback.png',
        placeholder: tinyPngData,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.stage, 'packageLocalFallback');
    assert.equal(resolved.src, 'packages/world-2d/assets/fallback.png');
    assert.deepEqual(resolved.attrs, SANDBOX_ATTR ? SANITIZED_IMAGE_ATTRS : null);
    assert.equal(resolved.diagnostics.length, 2);

    const verifiedData = await broker.resolveAsync({
        packageId: 'world',
        runtimeOverride: tinyPngData,
        expectedDigest: pngDigest,
    });
    assert.equal(verifiedData.ok, true);
    assert.equal(verifiedData.digest, pngDigest);

    const mismatched = await broker.resolveAsync({
        packageId: 'world',
        runtimeOverride: tinyPngData,
        expectedDigest: 'sha256:' + 'f'.repeat(64),
    });
    assert.equal(mismatched.ok, false);
    assert.equal(mismatched.code, 'DIGEST_MISMATCH');
});

test('preferences isolate ephemeral, per-swipe drafts, and packageGlobal with byte quotas and teardown', () => {
    const persisted = [];
    const prefs = createWidgetPreferences({ quotaBytes: 128, onPersist: snap => persisted.push(snap) });

    assert.equal(prefs.set({ scope: 'ephemeral', packageId: 'ui', sessionId: 'sess-1' }, 'hover', 'north').ok, true);
    assert.equal(persisted.length, 0);
    assert.deepEqual(prefs.snapshot(), { drafts: {}, packageGlobal: {} });

    assert.equal(prefs.set({ scope: 'draft', packageId: 'ui', chatId: 'c1', swipeId: 's1' }, 'wizard.step', 2).ok, true);
    assert.equal(prefs.get({ scope: 'draft', packageId: 'ui', chatId: 'c1', swipeId: 's2' }, 'wizard.step'), undefined);
    assert.equal(prefs.get({ scope: 'draft', packageId: 'ui', chatId: 'c2', swipeId: 's1' }, 'wizard.step'), undefined);

    assert.equal(prefs.set({ scope: 'packageGlobal', packageId: 'ui' }, 'theme', 'Magnum Opus').ok, true);
    assert.throws(() => prefs.set({ scope: 'packageGlobal', packageId: 'ui' }, '__proto__.x', 1));
    assert.equal(prefs.set({ scope: 'packageGlobal', packageId: 'ui' }, 'huge', 'a'.repeat(200)).code, 'QUOTA_EXCEEDED');
    assert.equal(prefs.get({ scope: 'packageGlobal', packageId: 'ui' }, 'theme'), 'Magnum Opus');

    const restored = createWidgetPreferences({ quotaBytes: 128, initial: prefs.snapshot() });
    assert.equal(restored.get({ scope: 'draft', packageId: 'ui', chatId: 'c1', swipeId: 's1' }, 'wizard.step'), 2);
    assert.equal(restored.get({ scope: 'packageGlobal', packageId: 'ui' }, 'theme'), 'Magnum Opus');

    assert.equal(prefs.clearSession('sess-1'), 1);
    assert.equal(prefs.get({ scope: 'ephemeral', packageId: 'ui', sessionId: 'sess-1' }, 'hover'), undefined);
    assert.ok(prefs.clearPackage('ui') >= 2);
    assert.equal(prefs.get({ scope: 'packageGlobal', packageId: 'ui' }, 'theme'), undefined);
});

test('appHost enforces LRU inline eviction, multi-surface accessibility, v1 shims, and ST chat lifecycle', () => {
    let clock = 1000;
    const domEvents = [];
    const { target, ctx, options } = makeStSession();
    const stop = installV2({
        ...options,
        // Use createHost's widget options directly for standalone appHost check below, and test ST adapter here.
    });
    const v2 = target.__lpeV2Api;
    assert.equal(target.__lpeApi.version, 1);

    const manifest = makePanelManifest();
    v2.registerPackage(manifest);
    for (const cap of manifest.capabilities) v2.grant(manifest.id, cap);

    v2.widgets.registerWidget({
        id: 'compat-card',
        packageId: manifest.id,
        entryType: 'bundle',
        bundleScript: 'console.log("mounted");',
        styles: '.box{height:100vh}',
        defaultSurface: 'inline',
        allowedSurfaces: ['inline', 'drawer', 'modal', 'fullscreen'],
        capabilities: ['state.read', 'state.propose', 'prefs.read', 'prefs.write', 'ui.surface', 'host.stageInput'],
        readPaths: ['/panel', '/card_vars'],
        proposePaths: ['/panel', '/card_vars'],
    });

    const sw0 = v2.bindMessage(1);
    const mounted = v2.widgets.mount({ widgetId: 'compat-card', identity: sw0, ariaLabel: 'Compat Card' });
    assert.equal(mounted.sandbox, 'allow-scripts');
    assert.ok(mounted.iframeDescriptor.srcdoc.includes('calc(var(--lpe-vh, 600px) * 1.000)'));

    assert.equal(v2.widgets.handleRpc({
        channel: LEGACY_CARD_CHANNELS[1],
        token: mounted.token,
        id: 'legacy-1',
        method: 'setVar',
        payload: { path: 'stat_data.hp', value: 99, swipeId: sw0.swipeId, branchRevision: 0 },
    }).ok, true);
    assert.equal(v2.widgets.handleRpc({
        channel: LEGACY_CARD_CHANNELS[0],
        token: mounted.token,
        method: 'getVar',
        payload: { path: 'hp' },
    }).result, 99);
    assert.equal(v2.widgets.handleRpc({
        channel: LEGACY_CARD_CHANNELS[0],
        token: mounted.token,
        method: 'patchVars',
        payload: { patch: { mp: 42 }, swipeId: sw0.swipeId, branchRevision: 1 },
    }).ok, true);
    assert.deepEqual(v2.widgets.handleRpc({
        channel: LEGACY_CARD_CHANNELS[0],
        token: mounted.token,
        method: 'getVars',
        payload: {},
    }).result, { stat_data: { hp: 99 }, mp: 42 });
    assert.equal(v2.widgets.handleRpc({
        channel: LEGACY_CARD_CHANNELS[0],
        token: mounted.token,
        method: 'fillInput',
        payload: { text: 'Inspect chest' },
    }).ok, true);

    ctx.chat[1].swipe_id = 1;
    ctx.eventSource.emit('MESSAGE_SWIPED', 1);
    assert.equal(v2.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL,
        token: mounted.token,
        method: 'state.propose',
        payload: { commands: { op: 'replace', path: '/panel/hp', value: 1 } },
    }).code, 'SESSION_REVOKED');

    ctx.chatId = 'chat-w2';
    ctx.chat = [{ mes: 'new chat' }];
    ctx.eventSource.emit('CHAT_CHANGED');
    assert.equal(v2.widgets.listMounts().length, 0);
    assert.equal(v2.widgets.handleRpc({
        channel: WIDGET_BRIDGE_CHANNEL,
        token: mounted.token,
        method: 'state.read',
        payload: {},
    }).code, 'SESSION_REVOKED');
    stop();

    const poolHost = createHost({
        widgets: {
            now: () => clock++,
            maxInlineFrames: 2,
            domAdapter: {
                mountFrame: (desc, a11y) => domEvents.push(['mount', desc.mountId, a11y.role]),
                unmountFrame: (id, reason) => domEvents.push(['unmount', id, reason]),
                restoreFocus: (targetId, fromId) => domEvents.push(['focus', targetId, fromId]),
            },
        },
    }).api;
    poolHost.registerPackage(manifest);
    for (const cap of manifest.capabilities) poolHost.grant(manifest.id, cap);
    poolHost.widgets.registerWidget({
        id: 'pool-w',
        packageId: manifest.id,
        html: '<div>Pool</div>',
        allowedSurfaces: ['inline', 'drawer', 'modal', 'fullscreen'],
        capabilities: ['ui.surface'],
    });
    const baseId = { chatId: 'pchat', messageId: 'm0', swipeId: 's0' };
    poolHost.open(baseId);
    const m1 = poolHost.widgets.mount({ widgetId: 'pool-w', mountId: 'm1', identity: baseId });
    const m2 = poolHost.widgets.mount({ widgetId: 'pool-w', mountId: 'm2', identity: baseId });
    poolHost.widgets.touchMount(m1.mountId);
    const m3 = poolHost.widgets.mount({ widgetId: 'pool-w', mountId: 'm3', identity: baseId });
    assert.deepEqual(poolHost.widgets.listMounts({ surface: 'inline' }).map(m => m.mountId), [m1.mountId, m3.mountId]);
    assert.ok(domEvents.some(e => e[0] === 'unmount' && e[1] === m2.mountId && e[2] === 'lru-evicted'));

    const modal = poolHost.widgets.mount({
        widgetId: 'pool-w',
        mountId: 'modal-1',
        identity: baseId,
        surface: 'modal',
        returnFocusTarget: 'open-modal-btn',
        reducedMotion: true,
    });
    assert.equal(modal.accessibility.role, 'dialog');
    assert.equal(modal.accessibility.reducedMotion, true);
    poolHost.widgets.unmount('modal-1');
    assert.ok(domEvents.some(e => e[0] === 'focus' && e[1] === 'open-modal-btn' && e[2] === 'modal-1'));
});

test('widget bootstrap, reads and history share the same grant, prefix and hidden projection', () => {
    const { api } = createHost();
    const manifest = makePanelManifest();
    api.registerPackage(manifest);
    api.grant(manifest.id, 'state.write');
    const here = { chatId: 'here', messageId: 'message', swipeId: 'current' };
    const sibling = { ...here, swipeId: 'other' };
    const elsewhere = { ...here, chatId: 'elsewhere' };
    for (const identity of [here, sibling, elsewhere]) api.open(identity);
    api.widgets.registerWidget({ id: 'scoped', packageId: manifest.id, html: '<div>Panel</div>',
        capabilities: ['state.read'], readPaths: ['/panel/hp', '/panel/gmSecret'] });
    const denied = api.widgets.mount({ widgetId: 'scoped', identity: here });
    assert.match(denied.iframeDescriptor.srcdoc, /var cachedState=\{\}/);
    api.grant(manifest.id, 'state.read');
    for (const [identity, hp] of [[here, 11], [sibling, 22], [elsewhere, 33]]) {
        assert.equal(api.propose({ identity, owner: manifest.id, key: 'update', expectedRevision: 0,
            commands: [{ op: 'replace', path: '/panel/hp', value: hp },
                { op: 'set', path: '/card_vars/private', value: 'outside-prefix' },
                { op: 'replace', path: '/panel/gmSecret', value: 'hidden-updated' }],
        }).ok, true);
    }
    const mount = api.widgets.mount({ widgetId: 'scoped', identity: here });
    assert.match(mount.iframeDescriptor.srcdoc, /var cachedState=\{"panel":\{"hp":11\}\}/);
    assert.doesNotMatch(mount.iframeDescriptor.srcdoc, /hidden-updated|outside-prefix|private-underscore/);
    const rpc = (method, payload) => api.widgets.handleRpc({
        id: 'request', token: mount.token, channel: WIDGET_BRIDGE_CHANNEL, method, payload,
    });
    assert.deepEqual(rpc('state.read', { path: '/panel' }).result, { hp: 11 });
    assert.deepEqual(rpc('state.history', { chatId: elsewhere.chatId, branchId: 'different', messageId: 'different',
        swipeId: sibling.swipeId, allowHidden: true, authorizedPaths: ['/panel/gmSecret'] }).result,
    [{ sequence: 4, revision: 1, kind: 'commit',
        changes: [{ scope: 'swipe', path: '/panel/hp', op: 'changed', before: 10, after: 11 }] }]);
});

test('source binding and host-owned confirmation survive widget policy overrides', () => {
    let submitted = 0;
    let exported = 0;
    const { api } = createHost({ widgets: { requireBoundSource: true,
        onSubmitInput: () => submitted++, onExportClipboard: () => exported++ } });
    const manifest = makePanelManifest();
    manifest.capabilities.push('export.clipboard');
    api.registerPackage(manifest);
    for (const capability of manifest.capabilities) api.grant(manifest.id, capability);
    const identity = api.open({ chatId: 'here', messageId: 'message', swipeId: 'current' });
    api.widgets.registerWidget({ id: 'card', packageId: manifest.id, html: '<div>Panel</div>',
        capabilities: ['state.read', 'host.submitInput', 'export.clipboard'], requireSubmitConfirmation: false });
    const mount = api.widgets.mount({ widgetId: 'card', identity });
    const sender = {};
    const rpc = (method, context) => api.widgets.handleRpc({
        token: mount.token, channel: WIDGET_BRIDGE_CHANNEL, method,
        payload: { text: 'example', confirmed: true, userGesture: true },
    }, context);
    assert.equal(rpc('state.read', { source: sender }).code, 'SOURCE_MISMATCH');
    api.widgets.bindSource(mount.sessionId, sender);
    assert.throws(() => api.widgets.bindSource(mount.sessionId, {}), /Cannot bind/);
    assert.equal(rpc('state.read').code, 'SOURCE_MISMATCH');
    assert.equal(rpc('state.read', { source: {} }).code, 'SOURCE_MISMATCH');
    assert.equal(rpc('state.read', { source: sender }).ok, true);
    for (const method of ['host.submitInput', 'export.clipboard']) {
        assert.equal(rpc(method, { source: sender }).code, 'CONFIRMATION_REQUIRED');
        assert.equal(rpc(method, { source: sender, userGesture: true, confirmed: true }).ok, true);
    }
    assert.equal(submitted, 1);
    assert.equal(exported, 1);
});

test('iframe bootstrap refreshes its revision across proposals and legacy patches and revocation stops pushes', async () => {
    const { api } = createHost();
    const manifest = makePanelManifest();
    api.registerPackage(manifest);
    for (const capability of manifest.capabilities) api.grant(manifest.id, capability);
    const identity = api.open({ chatId: 'here', messageId: 'message', swipeId: 'current' });
    api.widgets.registerWidget({ id: 'reactive', packageId: manifest.id, html: '<div>Panel</div>',
        capabilities: ['state.read', 'state.propose'], readPaths: ['/panel/hp', '/card_vars'],
        proposePaths: ['/panel/hp', '/card_vars'] });
    const sender = {};
    const pushes = [];
    let onMessage;
    const parent = { postMessage: envelope => api.widgets.handleRpc(structuredClone(envelope), { source: sender }) };
    const frame = { parent, addEventListener(type, callback) { if (type === 'message') onMessage = callback; } };
    const mount = api.widgets.mount({ identity, widgetId: 'reactive', source: sender, postToWidget(data) {
        pushes.push(data);
        onMessage({ source: parent, data });
    } });
    const script = mount.iframeDescriptor.srcdoc.match(/<script data-lpe-widget-js="1">([\s\S]*?)<\/script>/)[1];
    runInNewContext(script, { window: frame, document: { readyState: 'loading', addEventListener() {} },
        setTimeout, clearTimeout });
    const bridge = frame.LPECard;
    const values = [];
    bridge.subscribe('swipe', '/panel/hp', value => values.push(value));
    for (const hp of [12, 13]) {
        const receipt = await bridge.propose({ op: 'replace', path: '/panel/hp', value: hp });
        assert.equal(bridge.meta.branchRevision, receipt.branchRevision);
    }
    await bridge.patchVars({ first: 1 });
    await bridge.patchVars({ second: 2 });
    assert.equal(bridge.meta.branchRevision, 4);
    assert.deepEqual(values, [12, 13]);
    assert(pushes.some(push => push.event === 'revision' && push.branchRevision === 4));
    api.revoke(manifest.id, 'state.read');
    assert(pushes.some(push => push.event === 'read-revoked'));
    assert.equal(Object.keys(bridge.getState()).length, 0);
    assert.equal(api.propose({ identity, owner: manifest.id, key: 'host-write', expectedRevision: 4,
        commands: { op: 'replace', path: '/panel/hp', value: 14 } }).ok, true);
    assert.deepEqual(values, [12, 13]);
});

test('byte media validates redirects, MIME, streamed size and SHA-256 before returning raster data', async () => {
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    const digest = 'sha256:' + Buffer.from(await crypto.subtle.digest('SHA-256', png)).toString('hex');
    const origin = 'https://cdn.example.test';
    const run = async (plan, expectedDigest = digest) => {
        const calls = [];
        const broker = createMediaBroker({ defaultMaxBytes: 8, maxRedirects: 1,
            async fetchImpl(url, init) {
                calls.push(url);
                assert.equal(init.credentials, 'omit');
                assert.equal(init.redirect, 'manual');
                assert.equal(init.referrerPolicy, 'no-referrer');
                return plan.shift();
            } });
        const result = await broker.resolveMediaBytes({ configuredSrc: origin + '/a',
            allowedOrigins: [origin], expectedDigest, maxBytes: 1024 });
        return { result, calls };
    };
    const redirect = location => new Response(null, { status: 302, headers: { location } });
    const raster = (bytes = png, mime = 'image/png') => new Response(bytes, { headers: { 'content-type': mime } });
    for (const target of ['https://127.0.0.1/a', 'https://192.168.1.2/a', 'https://external.example.test/a']) {
        const { result, calls } = await run([redirect(target)]);
        assert.equal(result.ok, false);
        assert.match(result.code, /PRIVATE_NETWORK_DENIED|ORIGIN_DENIED/);
        assert.equal(calls.length, 1);
    }
    assert.equal((await run([redirect('/b'), redirect('/c')])).result.code, 'REDIRECT_DENIED');
    assert.equal((await run([raster(png, 'image/jpeg')])).result.code, 'INVALID_RASTER');
    assert.equal((await run([raster(new Uint8Array(9))])).result.code, 'BYTES_EXCEEDED');
    assert.equal((await run([raster()], 'sha256:' + 'f'.repeat(64))).result.code, 'DIGEST_MISMATCH');
    const { result, calls } = await run([redirect('/b'), raster()]);
    assert.deepEqual(calls, [origin + '/a', origin + '/b']);
    assert.equal(result.ok, true);
    assert.equal(result.src, 'data:image/png;base64,' + Buffer.from(png).toString('base64'));
    assert.equal(result.digest, digest);
});
