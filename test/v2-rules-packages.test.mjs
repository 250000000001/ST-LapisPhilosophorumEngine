import assert from 'node:assert/strict';
import test from 'node:test';
import { createHost } from '../src/v2/index.js';
import { createDice } from '../src/v2/rules/dice.js';
import { createEventBus } from '../src/v2/rules/eventBus.js';
import { validateManifest, satisfies } from '../src/v2/packages/manifest.js';
import { resolvePackages } from '../src/v2/packages/resolver.js';
import { createLockfile } from '../src/v2/packages/lockfile.js';
import { createGrants } from '../src/v2/packages/grants.js';
import { importPackage, packageDigest } from '../src/v2/packages/importer.js';

function manifest(id, extra = {}) {
    return {
        id, version: '1.0.0', engine: '^2.0.0-beta.1', digest: 'sha256:' + '0'.repeat(64),
        provides: [], requires: {}, conflicts: [], capabilities: [], scopes: [],
        schemas: [], overlays: [], uiMounts: [], ...extra,
    };
}

test('dice reproduces stream-local rolls and audit receipts from a branch key', () => {
    const key = { chatId: 'chat', branchRevision: 3, ruleId: 'example', sequence: 1, swipeId: 'left' };
    function run(options, includeNoise = false) {
        const dice = createDice(options);
        const first = dice.roll(6, 'main');
        if (includeNoise) dice.roll(100, 'noise');
        dice.reroll(first);
        for (let i = 0; i < 6; i++) dice.roll(100, 'main');
        return dice.receipts().filter(r => r.stream === 'main');
    }
    const rolls = run(key);
    assert.equal(rolls[1].rerollOf, rolls[0].draw);
    assert.deepEqual(run(key, true), rolls);
    assert.notDeepEqual(run({ ...key, swipeId: 'right' }).map(r => r.value), rolls.map(r => r.value));
    assert.throws(() => createDice(key).reroll(rolls[0]), /Unknown/);
    assert.throws(() => createDice(key).roll(1.5), /Invalid/);
});

test('lifecycle drains nested events FIFO, freezes payloads, unsubscribes and tears down', () => {
    const bus = createEventBus();
    const traces = [];
    const off = bus.on('MESSAGE_RECEIVED', e => {
        traces.push(e.type);
        bus.emit('MESSAGE_EDITED', { revision: e.revision + 1 });
    });
    bus.on('MESSAGE_RECEIVED', e => {
        assert.throws(() => { e.body.name = 'changed'; }, TypeError);
        traces.push('second');
    });
    bus.on('MESSAGE_EDITED', e => traces.push(e.revision));
    bus.emit('MESSAGE_RECEIVED', { revision: 8, body: { name: 'first' } });
    assert.deepEqual(traces, ['MESSAGE_RECEIVED', 'second', 9]);
    off();
    off();
    bus.emit('MESSAGE_RECEIVED', { revision: 9, body: {} });
    assert.deepEqual(traces.slice(3), ['second']);
    assert.throws(() => bus.emit('MESSAGE_EDITED', { revision: -1 }), /revision/);
    bus.dispose();
    assert.throws(() => bus.emit('MESSAGE_EDITED', { revision: 1 }), /Disposed/);
});

test('bounded lifecycle drain halts self-publishing callbacks and recovers', () => {
    const bus = createEventBus({ limit: 3 });
    let calls = 0;
    const off = bus.on('CHAT_LOADED', e => { calls++; bus.emit(e.type, e); });
    assert.throws(() => bus.emit('CHAT_LOADED', { revision: 0 }),
        e => e instanceof AggregateError && e.errors[0].message.includes('budget'));
    assert.equal(calls, 3);
    off();
    bus.emit('CHAT_LOADED', { revision: 1 });
});

test('dependency resolution handles versions, single providers, cycles and incompatible engines', () => {
    const base = manifest('world-data', { provides: ['dataset.world-2d'] });
    const extension = manifest('client', { requires: { 'dataset.world-2d': '^1.0.0' } });
    const order = resolvePackages([extension, base]);
    assert.deepEqual(order.map(m => m.id), ['world-data', 'client']);
    assert.deepEqual(resolvePackages([base, extension]), order);
    assert.throws(() => resolvePackages([extension]), /Unsatisfied/);
    assert.throws(() => resolvePackages([extension, { ...base, version: '2.0.0' }]), /Unsatisfied/);
    assert.throws(() => resolvePackages([extension, { ...base, requires: { client: '*' } }]), /cycle/);
    assert.throws(() => resolvePackages([base], '1.0.0'), /engine/);
    const duplicate = manifest('second-map', { provides: base.provides });
    assert.throws(() => resolvePackages([base, duplicate]), /provider/);
});

test('one-sided conflicts exclude providers in either installation order', () => {
    const a = manifest('overlay-a', { provides: ['regex.weather'] });
    const b = manifest('overlay-b', { conflicts: ['regex.weather'] });
    for (const input of [[a,b],[b,a]]) assert.throws(() => resolvePackages(input), /conflict/);
});

test('supported ranges handle stable, prerelease and major-zero upper bounds', () => {
    assert(satisfies('2.0.0-beta.10', '^2.0.0-beta.2'));
    assert(!satisfies('2.0.0-beta.1', '^2.0.0-beta.2'));
    assert(!satisfies('2.1.0-beta.1', '^2.0.0-beta.1'));
    assert(!satisfies('0.3.0', '^0.2.9'));
    assert(!satisfies('0.0.4', '^0.0.3'));
    assert(satisfies('1.2.5+build.5', '~1.2.3'));
    assert(!satisfies('1.3.0', '~1.2.3'));
    assert.throws(() => validateManifest(manifest('demo', { version: '1.0.0-01' })), /prerelease/);
});

test('grants are declared, pinned to digests, revocable and reflected in immutable lockfiles', () => {
    const a = manifest('demo', { capabilities: ['state.write', 'events.read'] });
    const grants = createGrants();
    assert(!grants.has(a.id, 'state.write'));
    assert.throws(() => grants.grant(a, 'system'), /Undeclared/);
    grants.grant(a, 'state.write');
    const lock = createLockfile([a], grants);
    assert.deepEqual(lock.packages[0].grants, ['state.write']);
    assert.throws(() => lock.packages.pop(), TypeError);
    const update = { ...a, digest: 'sha256:' + '1'.repeat(64) };
    assert.deepEqual(createLockfile([update], grants).packages[0].grants, []);
    grants.grant(update, 'events.read');
    assert(!grants.has(a.id, 'state.write', a.digest));
    assert(grants.revoke(a.id, 'events.read'));
    assert.deepEqual(grants.snapshot(), {});
    assert.deepEqual(createLockfile([update], grants).packages[0].grants, []);
});

test('data-only import authenticates descriptor and payload bytes with canonical key ordering', async () => {
    const bundle = {
        manifest: manifest('world-weather', { scopes: ['swipe', 'chat'], provides: ['dataset.world-2d'] }),
        data: { 元素: '水', tiles: [] },
    };
    bundle.manifest.digest = await packageDigest(bundle);
    const reordered = { data: { tiles: [], 元素: '水' }, manifest: bundle.manifest };
    assert.deepEqual(await importPackage(JSON.stringify(reordered)), bundle);
    const original = await importPackage(JSON.stringify(bundle));
    assert.throws(() => original.data.tiles.push('x'), TypeError);
    assert.deepEqual(await importPackage(JSON.stringify(original)), original);
    bundle.manifest.capabilities.push('state.write');
    await assert.rejects(importPackage(JSON.stringify(bundle)), /digest mismatch/);
    bundle.manifest.capabilities.pop();
    bundle.data.tiles.push(1);
    await assert.rejects(importPackage(JSON.stringify(bundle)), /digest mismatch/);
    await assert.rejects(importPackage('{"data": {"__proto__": 1}, "manifest":' + JSON.stringify(bundle.manifest) + '}'), /JSON member/);
});

test('manifest validator rejects invalid scopes, undeclared fields and executable JS data', () => {
    for (const extra of [{ scopes: ['disk'] }, { scopes: ['chat','chat'] }, { script: 'source' },
        { schemas: [() => 1] }, { digest: 'none' }, { requires: { dep: '>=1' } }]) {
        assert.throws(() => validateManifest(manifest('demo', extra)));
    }
});

test('registration protects same-scope ancestors and wildcard collisions while allowing distinct scopes', () => {
    const { api } = createHost();
    const pkg = (id, paths) => manifest(id, {
        scopes: ['swipe', 'chat'], schemas: [{ version: 1, paths }],
    });
    const swipe = { type: 'record', scope: 'swipe' };
    const chat = { type: 'record', scope: 'chat', default: { welcome: 'hello' } };
    api.registerPackage(pkg('main', { '/profile': swipe }));
    assert.throws(() => api.registerPackage(pkg('collision', { '/profile': swipe })), /overlap/i);
    assert.throws(() => api.registerPackage(pkg('descendant', { '/profile/name': swipe })), /overlap/i);
    assert.throws(() => api.registerPackage(pkg('ambiguous', {
        '/world/*': swipe, '/world/location': swipe,
    })), /overlap/i);
    assert.equal(api.registerPackage(pkg('shared', { '/profile': chat })).id, 'shared');
    const identity = api.open({ chatId: 'chat', messageId: 'message', swipeId: 'swipe' });
    assert.deepEqual(api.read(identity, 'resolved', '/profile'), { welcome: 'hello' });
});
