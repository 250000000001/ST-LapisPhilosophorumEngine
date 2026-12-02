import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHost } from '../src/v2/index.js';
import { advanceWorldWeather } from '../packages/world-weather-2d/forecast.js';
import { createRpgV2Bridge } from '../../ST-LPE-RPG/src/v2Adapter.js';
import { createDynamicMemoryV2Bridge } from '../../ST-LPE-Dynamic-Memory/src/v2Adapter.js';
import { DynamicMemoryController } from '../../ST-LPE-Dynamic-Memory/src/controller.js';
import { createCustomPanelV2Bridge } from '../../ST-LPE-Custom-Panel/src/v2Adapter.js';
import { createCreatorStudioV2Bridge } from '../../ST-LPE-Creator-Studio/src/v2Adapter.js';

const worldPackage = new URL('../packages/world-weather-2d/world-weather-2d.lpe-pkg.json', import.meta.url);
const panelId = 'st-lpe-custom-panel';
const studioId = 'st-lpe-creator-studio';
const chart = '/ui/custom-panel';
const seed = { chatId: 'stage3', messageId: 'seed', swipeId: 'swipe', characterId: 'scout' };
const turnZero = { ...seed, messageId: 'turn-zero' };

test('five Stage 3 packages coexist through Turn-0, accepted story, authoring and forecast rollback', async () => {
    const events = [], errors = [];
    const host = createHost({ persist: event => events.push(event), onHostError: error => errors.push(error.message) });
    const { api } = host;
    const rpg = createRpgV2Bridge({ v2Api: api });
    const controller = new DynamicMemoryController({
        settings: { enabled: true, injectionEnabled: true, injectionDepth: 1, maxChars: 500 },
        idFactory: () => 'ridge',
    });
    const dm = createDynamicMemoryV2Bridge({ v2Api: api, controller });
    const panel = createCustomPanelV2Bridge({ v2Api: api });
    const studio = createCreatorStudioV2Bridge({ v2Api: api });
    try {
        const world = await api.importPackage(await readFile(worldPackage, 'utf8'));
        const expectedPackages = ['st-lpe-creator-studio', 'st-lpe-custom-panel', 'st-lpe-dynamic-memory', 'st-lpe-rpg', 'world-weather-2d'];
        assert.deepEqual(api.lockfile().packages.map(pkg => pkg.id), expectedPackages);
        for (const id of expectedPackages) api.grant(id, 'state.write');
        for (const grant of ['state.read', 'state.propose', 'ui.surface']) api.grant(panelId, grant);
        api.open(seed);
        const { entry } = controller.addEntry({ title: 'Pine ridge', summary: 'The north trail is sheltered.', keywords: ['ridge'] });
        assert.equal(dm.commitSnapshot(seed, { entries: [entry], lastTurn: 0, branchCursor: '' }, { key: 'memory-seed' }).ok, true);
        assert.equal(panel.saveChatLayout(seed, { title: 'Ridge expedition' }).ok, true);
        api.open(turnZero, seed);
        assert.equal(api.revision(turnZero), 0);
        assert.equal(api.simulationRevision(turnZero), 0);

        const messages = Object.freeze([
            Object.freeze({ role: 'user', content: 'Scout the ridge.' }),
            Object.freeze({ role: 'assistant', content: 'I see the trail.<think>private draft</think>' }),
        ]);
        api.lore.registerCatalog('ridge', [{ id: 'guide', constant: true, content: 'A ridge guide knows the route.' }]);
        const memory = dm.composeContribution({ identity: turnZero, messages });
        assert.equal(memory.slot, 'at_depth');
        const prompt = api.generation.composePrompt({
            identity: turnZero, messages, contributions: [memory], lore: { catalogId: 'ridge' },
        });
        assert(prompt.blocks.some(block => block.id === 'guide'));
        assert(prompt.blocks.some(block => block.kind === 'state' && block.content.includes('world2d')));
        assert.equal(prompt.messages.at(-2).content, memory.content);
        assert.equal(prompt.messages.at(-1).content, 'I see the trail.');
        assert.match(messages[1].content, /private draft/);

        const projected = [];
        const source = {};
        const read = api.read(turnZero, 'resolved', '');
        const frame = panel.mountWidget(turnZero, { source, initialState: {
            ...read, rpg: { ...read.rpg, _secret: 'private-fixture' },
        }, postToWidget: message => { if (message.event === 'state') projected.push(message); } });
        assert.equal(frame.sandbox, 'allow-scripts');
        assert.doesNotMatch(frame.iframeDescriptor.srcdoc, /private-fixture/);
        const rpc = (method, payload) => api.widgets.handleRpc({
            token: frame.token, channel: 'lpe-widget-bridge-v2', id: method, method, payload,
        }, { source });
        assert.equal(rpc('state.subscribe', { scope: 'resolved', path: '' }).ok, true);

        api.generation.registerAuthority({ scope: 'swipe', prefix: '/rpg', producerId: 'rpg' });
        const attempt = api.generation.beginGeneration({ identity: turnZero, generationId: 'ridge-turn', prompt });
        const { textHash } = api.generation.processOutput({ generationId: attempt.generationId, text: 'The scout reaches the ridge.' });
        assert.equal(api.generation.stageProposal({ ...attempt, textHash, producerId: 'rpg', idempotencyKey: 'trail-hp',
            observation: { hp: 75, maxHp: 100 } }).ok, true);
        const before = events.length;
        const accepted = api.generation.acceptGeneration(attempt.generationId, { textHash });
        assert.equal(accepted.ok, true);
        assert.equal(api.simulationRevision(turnZero), 1);
        assert.equal(events.length, before + 1);
        assert.equal(rpg.syncFromV2(turnZero).state.resources.hp.cur, 75);
        assert.equal(projected.at(-1).branchRevision, accepted.revision);
        assert.equal(projected.at(-1).payload.rpg.hp, 75);
        assert.equal(projected.at(-1).payload.ui['custom-panel'].layout.title, 'Ridge expedition');
        assert.doesNotMatch(JSON.stringify(projected), /private-fixture|lpe-generation|lastTurn/);
        assert.equal(rpc('state.propose', { branchRevision: accepted.revision,
            commands: { op: 'set', path: '/rpg/hp', value: 0 } }).code, 'PATH_DENIED');
        assert.equal(api.read(turnZero, 'swipe', '/rpg/hp'), 75);

        const quiet = studio.runQuietReview({ identity: turnZero, rawReviewText: '<think>notes</think>Looks good.' });
        assert.equal(quiet.visibleText, 'Looks good.');
        assert.equal(api.simulationRevision(turnZero), 1);
        assert.equal(events.length, before + 1);

        await assert.rejects(studio.exportDataPackage(world), { code: 'CAPABILITY_DENIED' });
        assert.equal(api.read(turnZero, 'swipe', '/memory/lastTurn'), 1);
        assert.equal(studio.requestGrant(studioId, 'package.export', { confirmed: true }).ok, true);
        const exportText = await studio.exportDataPackage(world);
        const exported = JSON.parse(exportText);
        assert.equal(exported.manifest.digest, await api.packageDigest(exported));
        assert.deepEqual(api.lockfile().packages.map(pkg => pkg.id), expectedPackages);

        const weather = api.read(turnZero, 'swipe', '/world2d');
        const rewind = api.revision(turnZero);
        const sibling = api.open({ ...turnZero, swipeId: 'sibling' }, turnZero);
        const sequence = 5;
        const dice = api.createDice({ chatId: turnZero.chatId, branchRevision: api.simulationRevision(turnZero),
            ruleId: 'world-weather-2d.forecast', sequence, swipeId: turnZero.swipeId });
        dice.roll(100, 'weather');
        const forecast = advanceWorldWeather(api, turnZero, { minutesDelta: 90, discoverRegion: 'pine-ridge', sequence });
        assert.equal(forecast.ok, true);
        assert.deepEqual(forecast.rolls, dice.receipts());
        assert.deepEqual(api.read(turnZero, 'swipe', '/world2d/map/discovered'), ['pine-ridge']);
        assert.deepEqual(api.read(sibling, 'swipe', '/world2d'), weather);
        assert.equal(api.rollback(turnZero, { expectedRevision: api.revision(turnZero), toRevision: rewind, key: 'weather-rewind' }).ok, true);
        assert.deepEqual(api.read(turnZero, 'swipe', '/world2d'), weather);
        assert.equal(api.read(turnZero, 'resolved', chart + '/layout/title'), 'Ridge expedition');
        assert.deepEqual(errors, []);
    } finally {
        studio.dispose();
        panel.dispose();
        dm.dispose();
        rpg.dispose();
        host.dispose();
    }
});
