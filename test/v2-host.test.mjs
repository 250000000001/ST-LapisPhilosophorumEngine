import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHost } from '../src/v2/index.js';

const id = { chatId: 'c', messageId: 'm', swipeId: 'a', characterId: 'person' };
const sibling = { ...id, swipeId: 'b' };
const manifest = {
    id: 'studio', version: '1.0.0', engine: '^2.0.0-beta.1', digest: 'sha256:' + 'a'.repeat(64),
    scopes: ['chat', 'character'], capabilities: ['state.write','persist.character','package.export'],
    requires: {}, provides: [], conflicts: [], overlays: [], uiMounts: [],
    schemas: [{version: 1, paths: {
        '/draft': {type:'string',scope:'chat',default:''},
        '/portrait': {type:'string',scope:'character',default:''},
    }}],
};
test('host enforces grants, shared revisions, scoped observers and digest-pinned restoration', () => {
    const events = [], observed = [];
    let grants;
    const {api, dispose} = createHost({persist: e => events.push(e),saveGrants: g => { grants = g; }});
    api.open(id);
    api.registerPackage(manifest);
    api.open(sibling);
    const off = api.subscribe(sibling,'chat','/draft',(value, event) => observed.push([value,event.identity.swipeId]));
    const request = {identity:id,owner:'studio',scope:'chat',expectedRevision:0,expectedScopeRevision:0,
        key:'edit',commands:{op:'set',path:'/draft',value:'Lore'}};
    assert.equal(api.propose(request).code,'CAPABILITY_DENIED');
    api.grant('studio','state.write');
    assert.equal(api.propose(request).ok,true);
    assert.deepEqual(observed,[['Lore','a']]);
    off();
    const portrait = {...request,scope:'character',key:'portrait',expectedRevision:1,commands:{op:'set',path:'/portrait',value:'img'}};
    assert.equal(api.propose(portrait).code,'PERSISTENCE_DENIED');
    api.grant('studio','persist.character');
    assert.equal(api.propose(portrait).ok,true);
    api.revoke('studio','persist.character');
    dispose();
    const second = createHost({events,grants}).api;
    second.registerPackage(manifest);
    assert.equal(second.read(sibling,'chat','/draft'),'Lore');
    assert.deepEqual(second.lockfile().packages[0].grants,['state.write']);
});
test('authoring exports verified data, and invalid packages leave the host unchanged', async () => {
    const { api } = createHost();
    api.registerPackage(manifest);
    const bundle = { manifest:{...manifest,id:'weather',scopes:['swipe'],schemas:[],capabilities:[]}, data:{region:'山'} };
    await assert.rejects(api.exportPackage('studio',bundle),/grant/);
    api.grant('studio','package.export');
    const text = await api.exportPackage('studio',bundle);
    await assert.rejects(api.importPackage(text.replace('山','海')),/digest/);
    assert.deepEqual(api.lockfile().packages.map(p=>p.id),['studio']);
    const imported = await api.importPackage(text);
    assert.equal(imported.data.region,'山');
    assert.equal(await api.packageDigest(imported),imported.manifest.digest);
    assert.throws(()=>api.registerPackage({...manifest,id:'other',scopes:[]}),/scope/);
    assert.equal(api.lockfile().packages.length,2);
});
test('host rejects conflicting world datasets and enforces persist.global and state.write revocation', async () => {
    const { api } = createHost();
    api.open(id);
    const panel = {
        ...manifest, id: 'custom-panel', scopes: ['global'],
        capabilities: ['state.write', 'persist.global'],
        schemas: [{ version: 1, paths: { '/theme': { type: 'string', scope: 'global', default: 'dark' } } }],
    };
    const worldA = { ...manifest, id: 'world-a', provides: ['dataset.world-2d'], scopes: [], schemas: [], capabilities: [] };
    const worldB = { ...worldA, id: 'world-b' };
    api.registerPackage(panel);
    api.registerPackage(worldA);
    assert.throws(() => api.registerPackage(worldB), /Conflicting provider: dataset\.world-2d/);
    const bundleB = { manifest: worldB, data: { tiles: [] } };
    bundleB.manifest.digest = await api.packageDigest(bundleB);
    await assert.rejects(api.importPackage(JSON.stringify(bundleB)), /Conflicting provider: dataset\.world-2d/);
    assert.deepEqual(api.lockfile().packages.map(p => p.id), ['custom-panel', 'world-a']);

    const req = {
        identity: id, owner: 'custom-panel', scope: 'global',
        expectedRevision: 0, expectedScopeRevision: 0, key: 'theme-1',
        commands: { op: 'set', path: '/theme', value: 'light' },
    };
    api.grant('custom-panel', 'state.write');
    assert.equal(api.propose(req).code, 'PERSISTENCE_DENIED');
    api.grant('custom-panel', 'persist.global');
    assert.equal(api.propose(req).ok, true);
    assert.equal(api.read(id, 'global', '/theme'), 'light');

    api.revoke('custom-panel', 'persist.global');
    assert.equal(api.propose({ ...req, expectedRevision: 1, expectedScopeRevision: 1, key: 'theme-2' }).code, 'PERSISTENCE_DENIED');
    api.revoke('custom-panel', 'state.write');
    assert.equal(api.propose({ ...req, expectedRevision: 1, expectedScopeRevision: 1, key: 'theme-3' }).code, 'CAPABILITY_DENIED');
});

test('the exact RPG and World & Weather manifests in the contract register together', () => {
    const doc = readFileSync(new URL('../docs/v2-beta-contracts.md', import.meta.url), 'utf8');
    const ids = ['st-lpe-rpg', 'world-weather-2d'];
    const manifests = [...doc.matchAll(/\x60{3}json\s+([\s\S]*?)\x60{3}/g)]
        .map(match => JSON.parse(match[1])).filter(example => ids.includes(example.id));
    assert.deepEqual(manifests.map(example => example.id), ids);
    const { api } = createHost();
    for (const example of manifests) assert.equal(api.registerPackage(example).id, example.id);
    const identity = api.open(id);
    assert.equal(api.read(identity, 'resolved', '/rpg/hpRatio'), 1);
    assert.deepEqual(api.read(identity, 'resolved', '/world2d/map'),
        { datasetId: 'world-weather-2d', discovered: [] });
    assert.equal(api.read(identity, 'chat', '/world2d/map/discovered'), undefined);
    api.grant('world-weather-2d', 'state.write');
    assert.equal(api.propose({ identity, owner: 'world-weather-2d', key: 'discover', expectedRevision: 0,
        commands: { op: 'add', path: '/world2d/map/discovered/-', value: 'ridge' } }).ok, true);
    assert.deepEqual(api.read(identity, 'swipe', '/world2d/map/discovered'), ['ridge']);
    assert.equal(api.rollback(identity, { key: 'rewind', expectedRevision: 1, toRevision: 0 }).ok, true);
    assert.deepEqual(api.read(identity, 'swipe', '/world2d/map/discovered'), []);
});
