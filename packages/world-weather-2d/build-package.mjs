import { readFile, writeFile } from 'node:fs/promises';
import { packageDigest, importPackage } from '../../src/v2/packages/importer.js';
import { canonicalJSON } from '../../src/v2/packages/manifest.js';

const manifest = {
    id: 'world-weather-2d',
    version: '1.0.0',
    digest: 'sha256:' + '0'.repeat(64),
    engine: '^2.0.0-beta.1',
    provides: ['dataset.world-2d', 'weather.engine'],
    requires: {},
    conflicts: [],
    capabilities: ['state.write'],
    scopes: ['ephemeral', 'swipe', 'chat'],
    schemas: [{
        version: 1,
        paths: {
            '/world2d': { scope: 'swipe', type: 'object' },
            '/world2d/day': { scope: 'swipe', type: 'integer', min: 1, default: 1 },
            '/world2d/hour': { scope: 'swipe', type: 'integer', min: 0, max: 23, default: 8 },
            '/world2d/minute': { scope: 'swipe', type: 'integer', min: 0, max: 59, default: 0 },
            '/world2d/x': { scope: 'swipe', type: 'integer', default: 0 },
            '/world2d/y': { scope: 'swipe', type: 'integer', default: 0 },
            '/world2d/weather': { scope: 'swipe', type: 'string', enum: ['Clear', 'Rain', 'Storm', 'Fog', 'Snow'], default: 'Clear' },
            '/world2d/intensity': { scope: 'swipe', type: 'number', min: 0, max: 1, default: 0 },
            '/world2d/seasonMinutes': { scope: 'swipe', type: 'integer' },
            '/world2d/map': { scope: 'chat', type: 'object' },
            '/world2d/map/datasetId': { scope: 'chat', type: 'string', readOnly: true, default: 'world-weather-2d' },
            '/world2d/map/discovered': { scope: 'swipe', type: 'array', default: [] },
            '/world2d/map/discovered/*': { scope: 'swipe', type: 'string' },
            '/world2d/viewport': { scope: 'ephemeral', type: 'object' },
            '/world2d/viewport/zoom': { scope: 'ephemeral', type: 'number', min: 0.25, max: 4, default: 1 },
        },
    }],
    overlays: [{
        id: 'world2d-weather-context', target: 'lore',
        when: { scope: 'swipe', path: '/world2d/weather', op: 'eq', value: 'Storm' },
        operations: [{ op: 'addEntry', entry: {
            id: 'world2d-storm-advisory', comment: 'Storm advisory', constant: true,
            content: 'Heavy rain and lightning reduce visibility. Use sheltered routes and avoid exposed ridges.',
        } }],
    }],
    uiMounts: [{ id: 'world2d-minimap', slot: 'hud-atlas', scope: 'resolved', path: '/world2d' }],
};

const data = {
    regions: [
        { id: 'river-valley', label: 'River Valley', biome: 'grassland', nodes: ['ford', 'orchard'] },
        { id: 'pine-ridge', label: 'Pine Ridge', biome: 'upland', nodes: ['ridge', 'shelter'] },
    ],
    nodes: [
        { id: 'ford', x: 0, y: 0, links: ['orchard', 'ridge'] },
        { id: 'orchard', x: 2, y: 1, links: ['ford'] },
        { id: 'ridge', x: -1, y: 3, links: ['ford', 'shelter'] },
        { id: 'shelter', x: -2, y: 4, links: ['ridge'] },
    ],
    biomes: {
        grassland: { label: 'River grassland', elevation: 'low' },
        upland: { label: 'Pine upland', elevation: 'high' },
    },
    weather: {
        transitions: {
            Clear: { Clear: 55, Rain: 20, Storm: 5, Fog: 15, Snow: 5 },
            Rain: { Clear: 25, Rain: 45, Storm: 20, Fog: 5, Snow: 5 },
            Storm: { Clear: 10, Rain: 50, Storm: 35, Fog: 5 },
            Fog: { Clear: 40, Rain: 15, Fog: 40, Snow: 5 },
            Snow: { Clear: 20, Rain: 10, Fog: 15, Snow: 55 },
        },
        intensity: { Clear: 0, Rain: 0.4, Storm: 0.9, Fog: 0.3, Snow: 0.5 },
    },
    calendar: { minutesPerDay: 1440, daysPerSeason: 30, seasons: ['Spring', 'Summer', 'Autumn', 'Winter'] },
};

const bundle = { manifest, data };
manifest.digest = await packageDigest(bundle);
const output = canonicalJSON(bundle) + '\n';
await importPackage(output);

const target = new URL('world-weather-2d.lpe-pkg.json', import.meta.url);
const existing = await readFile(target, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
});
if (process.argv.includes('--check') && existing !== output) {
    throw new Error('Checked-in package differs from canonical build');
}
if (existing !== output) await writeFile(target, output);
console.log((existing === output ? 'Canonical package matches ' : 'Built canonical package ') + manifest.digest);
