import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHost } from '../src/v2/index.js';
import { advanceWorldWeather, setWorldWeatherViewport } from '../packages/world-weather-2d/forecast.js';

const text = await readFile(new URL('../packages/world-weather-2d/world-weather-2d.lpe-pkg.json', import.meta.url), 'utf8');
const owner = 'world-weather-2d';
const first = { chatId: 'map', messageId: 'turn', swipeId: 'left' };
const second = { ...first, swipeId: 'right' };
const candidate = (id, extra) => ({
    id, version: '1.0.0', digest: 'sha256:' + 'f'.repeat(64), engine: '*',
    provides: [], requires: {}, conflicts: [], capabilities: [], scopes: [], schemas: [], overlays: [], uiMounts: [],
    ...extra,
});

async function setup() {
    const { api } = createHost();
    await api.importPackage(text);
    api.grant(owner, 'state.write');
    api.open(first);
    api.open(second, first);
    return api;
}

test('canonical World & Weather bundle verifies its digest, schema and lockfile', async () => {
    const { api } = createHost();
    const bundle = await api.importPackage(text);
    assert.equal(await api.packageDigest(bundle), bundle.manifest.digest);
    assert.deepEqual(api.lockfile().packages.map(({ id, digest }) => [id, digest]), [[owner, bundle.manifest.digest]]);
    assert.equal(bundle.data.nodes.find(node => node.id === 'ford').x, 0);
    const contract = await readFile(new URL('../docs/v2-beta-contracts.md', import.meta.url), 'utf8');
    const example = [...contract.matchAll(/\x60{3}json\s+([\s\S]*?)\x60{3}/g)]
        .map(match => JSON.parse(match[1])).find(manifest => manifest.id === owner);
    assert.deepEqual(bundle.manifest.schemas, example.schemas);
    assert.deepEqual(bundle.manifest.uiMounts, example.uiMounts);
    const changed = text.replace('River Valley', 'River valley');
    assert.equal(changed.length, text.length);
    assert.notEqual(changed, text);
    await assert.rejects(api.importPackage(changed), /digest/i);
});

test('the map provider is exclusive and weather conflicts are symmetric', async () => {
    const otherMap = candidate('another-map', { provides: ['dataset.world-2d'] });
    const addon = candidate('incompatible-weather', { conflicts: ['weather.engine'] });
    const api = await setup();
    assert.throws(() => api.registerPackage(otherMap), /Conflicting provider: dataset.world-2d/);
    assert.throws(() => api.registerPackage(addon), /conflict/i);
    const reverse = createHost().api;
    reverse.registerPackage(addon);
    await assert.rejects(reverse.importPackage(text), /conflict/i);
});

test('forecast uses deterministic seeded weather and swipe-local calendar, position and discoveries', async () => {
    const api = await setup();
    const initial = api.read(first, 'swipe', '/world2d');
    const result = advanceWorldWeather(api, first, {
        minutesDelta: 1000, moveTo: { x: -1, y: 3 }, discoverRegion: 'pine-ridge', sequence: 9,
    });
    assert.equal(result.ok, true);
    const state = api.read(first, 'swipe', '/world2d');
    assert.deepEqual([state.day, state.hour, state.minute, state.x, state.y], [2, 0, 40, -1, 3]);
    assert.equal(state.weather, result.weather);
    assert.deepEqual(state.map.discovered, ['pine-ridge']);
    assert.deepEqual(api.read(second, 'swipe', '/world2d'), initial);
    const replay = await setup();
    const again = advanceWorldWeather(replay, first, { minutesDelta: 1000, sequence: 9 });
    assert.deepEqual(again.rolls, result.rolls);
    assert.equal(again.weather, result.weather);
    assert.equal(api.rollback(first, { expectedRevision: 1, toRevision: 0, key: 'undo' }).ok, true);
    assert.deepEqual(api.read(first, 'swipe', '/world2d'), initial);
});

test('chat dataset is protected, viewport is ephemeral, and Storm projects lore', async () => {
    const api = await setup();
    const denied = api.propose({ identity: first, owner, key: 'dataset', expectedRevision: 0,
        scope: 'chat', expectedScopeRevision: 0,
        commands: { op: 'set', path: '/world2d/map/datasetId', value: 'another-map' } });
    assert.equal(denied.ok, false);
    assert.equal(api.read(first, 'chat', '/world2d/map/datasetId'), owner);
    assert.equal(setWorldWeatherViewport(api, first, 2.75, { key: 'zoom' }).ok, true);
    assert.equal(api.read(first, 'ephemeral', '/world2d/viewport/zoom'), 2.75);
    assert.equal(api.simulationRevision(first), 0);
    assert.doesNotMatch(JSON.stringify(api.checkpoint()), /viewport/);
    api.lore.registerCatalog('map', [{ id: 'base', content: 'A mapped trail.' }]);
    assert.deepEqual(api.lore.projectCatalog('map', { identity: first }).entries.map(entry => entry.id), ['base']);
    assert.equal(api.propose({ identity: first, owner, key: 'storm', expectedRevision: api.revision(first),
        scope: 'swipe', commands: { op: 'set', path: '/world2d/weather', value: 'Storm' } }).ok, true);
    assert.deepEqual(api.lore.projectCatalog('map', { identity: first }).entries.map(entry => entry.id),
        ['base', 'world2d-storm-advisory']);
    assert.equal(api.read(second, 'swipe', '/world2d/weather'), 'Clear');
    assert.deepEqual(api.lore.projectCatalog('map', { identity: second }).entries.map(entry => entry.id), ['base']);
});
