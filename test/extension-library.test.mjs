import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createLpeStateStore } from '../src/store.js';
import { createModelLibraryManager } from '../src/modelLibrary.js';
import {
    BUNDLED_EXTENSION_CATALOG,
    DEFAULT_EXTENSION_BASE_URL,
    DEFAULT_EXTENSION_CATALOG_PATH,
    DEFAULT_EXTENSION_MANIFEST_URL,
    DEFAULT_EXTENSION_REPO_URL,
    createExtensionLibraryManager,
    ensureExtensionLibrarySettings,
    extensionEndpointError,
    formatExtensionAttributionMarkdown,
    getBundledExtensionManifest,
    isSafeExtensionUrl,
    listExtensionEntries,
    normalizeExtensionBranch,
    normalizeExtensionCategory,
    parseExtensionManifest,
    resolveExtensionManifestUrl,
    sanitizeExtensionUrl,
} from '../src/extensionLibrary.js';
import { createLpeAppPopup } from '../src/appPopup.js';

const SAMPLE_CATALOG = {
    version: 1,
    name: 'LPE Companion Extensions',
    updatedAt: '2026-11-28',
    extensions: [
        {
            id: 'temp-npcs',
            name: 'Temporary NPCs',
            version: '1.4.2',
            summary: 'Spawns lightweight temporary background NPCs and promotes them into the cast.',
            description: 'Adds a temporary filler NPC roster with promotion hooks.',
            category: 'characters',
            tags: ['npc', 'fills'],
            repoUrl: 'https://github.com/example/ST-LPE-Temporary-NPCs',
            manifestUrl: 'https://raw.githubusercontent.com/example/ST-LPE-Temporary-NPCs/main/manifest.json',
            entryUrl: 'https://raw.githubusercontent.com/example/ST-LPE-Temporary-NPCs/main/index.js',
            sizeBytes: 2_621_440,
            license: 'CC BY 4.0',
            author: 'Example Author',
            requiredHooks: ['promoteEntity'],
            compatibility: '>=1.0.0',
            branch: 'release',
        },
        {
            id: 'dice-oracle',
            name: 'Dice Oracle',
            version: '0.3.0',
            summary: 'Deterministic dice rolls for checks.',
            category: 'systems',
            tags: 'dice, rng',
            sizeBytes: 1024,
            license: 'cc0',
            author: 'DiceSmith',
            requiredHooks: [],
        },
        {
            id: 'evil-scheme',
            name: 'Unsafe Entry',
            entryUrl: 'javascript:alert(1)',
            license: 'CC0',
            author: 'Mallory',
        },
        {
            id: 'evil-data',
            name: 'Data URI Entry',
            entryUrl: 'data:text/javascript,alert(1)',
            license: 'CC0',
            author: 'Mallory',
        },
        {
            id: 'evil-traversal',
            name: 'Traversal Entry',
            entryUrl: '../../etc/passwd',
            license: 'CC0',
            author: 'Mallory',
        },
        {
            id: 'evil-repo',
            name: 'Unsafe Repo',
            repoUrl: 'javascript:alert(1)',
            license: 'CC0',
            author: 'Mallory',
        },
        { id: 'temp-npcs', name: 'Duplicate', author: 'Dup', license: 'CC0' },
        { id: 'bad id!', name: 'Bad ID', author: 'Nobody', license: 'CC0' },
    ],
};

test('extension catalog parsing keeps attribution metadata, normalizes schema, and rejects unsafe URLs', () => {
    assert.equal(resolveExtensionManifestUrl('').manifestUrl, DEFAULT_EXTENSION_MANIFEST_URL);
    assert.equal(resolveExtensionManifestUrl('').baseUrl, DEFAULT_EXTENSION_BASE_URL);
    assert.equal(resolveExtensionManifestUrl('').repoUrl, DEFAULT_EXTENSION_REPO_URL);
    assert.throws(() => resolveExtensionManifestUrl('../manifest.json'), /path traversal/i);
    assert.throws(() => resolveExtensionManifestUrl('javascript:alert(1)'), /unsafe/i);

    assert.equal(isSafeExtensionUrl('https://example.com/x.js'), true);
    assert.equal(isSafeExtensionUrl('fixtures/ext.json'), true);
    assert.equal(isSafeExtensionUrl('../fixtures/ext.json'), false);
    assert.equal(isSafeExtensionUrl('javascript:alert(1)'), false);
    assert.equal(isSafeExtensionUrl('data:text/javascript,1'), false);
    assert.equal(sanitizeExtensionUrl('data:text/javascript,1'), '');
    assert.equal(normalizeExtensionCategory('Ai Tools / NPCs'), 'ai-tools-npcs');

    const parsed = parseExtensionManifest(SAMPLE_CATALOG, { manifestUrl: DEFAULT_EXTENSION_MANIFEST_URL });
    assert.equal(parsed.extensions.length, 2);
    assert.equal(parsed.extensions[0].id, 'temp-npcs');
    assert.equal(parsed.extensions[0].version, '1.4.2');
    assert.equal(parsed.extensions[0].author, 'Example Author');
    assert.equal(parsed.extensions[0].license, 'CC BY 4.0');
    assert.equal(parsed.extensions[0].repoUrl, 'https://github.com/example/ST-LPE-Temporary-NPCs');
    assert.deepEqual(parsed.extensions[0].requiredHooks, ['promoteEntity']);
    assert.equal(parsed.extensions[0].compatibility, '>=1.0.0');
    // Main-only catalog: declared ("release") and omitted branches normalize to main.
    assert.equal(normalizeExtensionBranch('release'), 'main');
    assert.equal(normalizeExtensionBranch(''), 'main');
    assert.equal(parsed.extensions[0].branch, 'main');
    assert.equal(parsed.extensions[1].branch, 'main');
    assert.equal(parsed.extensions[1].license, 'CC0 1.0');
    assert.deepEqual(parsed.extensions[1].tags, ['dice', 'rng']);
    assert.ok(parsed.warnings.length >= 5);
    assert.ok(parsed.warnings.some((w) => /unsafe or invalid "entryUrl"/.test(w)));
    assert.ok(parsed.warnings.some((w) => /duplicate extension id/.test(w)));

    const fromString = parseExtensionManifest(JSON.stringify(SAMPLE_CATALOG), { manifestUrl: DEFAULT_EXTENSION_MANIFEST_URL });
    assert.equal(fromString.extensions.length, 2);
    assert.throws(() => parseExtensionManifest('{"extensions": {}}'), /array/);
    assert.throws(() => parseExtensionManifest('not json'), /Invalid extension manifest JSON/);
});

test('default extension catalog URL points at the bundled repo manifest path', () => {
    assert.equal(DEFAULT_EXTENSION_CATALOG_PATH, 'assets/extensions/manifest.json');
    assert.equal(DEFAULT_EXTENSION_MANIFEST_URL, `${DEFAULT_EXTENSION_BASE_URL}manifest.json`);
    assert.match(DEFAULT_EXTENSION_MANIFEST_URL, /\/ST-LapisPhilosophorumEngine\/main\/assets\/extensions\/manifest\.json$/);
    assert.equal(DEFAULT_EXTENSION_REPO_URL, 'https://github.com/250000000001/ST-LapisPhilosophorumEngine');
});

test('repo manifest JSON validates and matches the bundled fallback catalog', async () => {
    const manifestPath = new URL(`../${DEFAULT_EXTENSION_CATALOG_PATH}`, import.meta.url);
    const raw = await readFile(manifestPath, 'utf8');
    const parsed = parseExtensionManifest(raw, { manifestUrl: DEFAULT_EXTENSION_MANIFEST_URL });
    assert.equal(parsed.extensions.length, 7);
    assert.deepEqual(parsed.warnings, []);

    const temp = parsed.extensions.find((x) => x.id === 'st-lpe-temporary-npcs');
    assert.ok(temp);
    assert.equal(temp.version, '1.0.0');
    assert.equal(temp.repoUrl, 'https://github.com/250000000001/ST-LPE-Temporary-NPCs');
    assert.match(temp.summary, /3-turn decay/);
    assert.match(temp.summary, /same-name refresh/);
    assert.match(temp.summary, /despawn on move-on/);
    assert.match(temp.summary, /Promote to Named Cast/);

    const memory = parsed.extensions.find((x) => x.id === 'st-lpe-dynamic-memory');
    assert.ok(memory);
    assert.equal(memory.repoUrl, 'https://github.com/250000000001/ST-LPE-Dynamic-Memory');
    assert.equal(memory.version, '1.0.0');
    assert.ok(memory.tags.includes('fading'));
    assert.match(memory.summary, /lorebook/i);
    assert.match(memory.summary, /fading memory/i);

    const creator = parsed.extensions.find((x) => x.id === 'st-lpe-creator-studio');
    assert.ok(creator);
    assert.equal(creator.name, 'LPE Creator Studio');
    assert.equal(creator.version, '1.0.0');
    assert.equal(creator.author, '250000000001');
    assert.equal(creator.repoUrl, 'https://github.com/250000000001/ST-LPE-Creator-Studio');
    assert.equal(creator.category, 'authoring');
    assert.ok(creator.tags.includes('card-making'));
    assert.match(creator.summary, /Card Making/);
    assert.match(creator.summary, /AI Review & Improvement/);
    assert.equal(creator.license, 'CC BY-NC 4.0');

    const customPanel = parsed.extensions.find((x) => x.id === 'st-lpe-custom-panel');
    assert.ok(customPanel);
    assert.equal(customPanel.name, 'LPE Custom Panel');
    assert.equal(customPanel.version, '0.1.0');
    assert.equal(customPanel.author, '250000000001');
    assert.equal(customPanel.repoUrl, 'https://github.com/250000000001/ST-LPE-Custom-Panel');
    assert.equal(customPanel.homepage, 'https://github.com/250000000001/ST-LPE-Custom-Panel');
    assert.equal(customPanel.category, 'interface');
    assert.ok(customPanel.tags.includes('trackers'));
    assert.match(customPanel.summary, /panel/i);

    const rpg = parsed.extensions.find((x) => x.id === 'st-lpe-rpg');
    assert.ok(rpg);
    assert.equal(rpg.name, 'ST-LPE-RPG');
    assert.equal(rpg.version, '0.2.0');
    assert.equal(rpg.author, '250000000001');
    assert.equal(rpg.repoUrl, 'https://github.com/250000000001/ST-LPE-RPG');
    assert.equal(rpg.homepage, 'https://github.com/250000000001/ST-LPE-RPG');
    assert.equal(rpg.category, 'systems');
    assert.ok(rpg.tags.includes('progression'));
    assert.match(rpg.summary, /inventory/i);

    const bundled = getBundledExtensionManifest({ manifestUrl: DEFAULT_EXTENSION_MANIFEST_URL });
    for (const [id, name, version, repo, feature] of [
        ['st-lpe-music-player', 'LPE Music Player', '0.1.0', 'ST-LPE-Music-Player', /Open-on-YouTube/],
        ['st-lpe-image-transcribe', 'LPE Image Transcribe', '1.0.0', 'ST-LPE-Image-Transcribe', /Clerk\/memory bypass/],
    ]) {
        const entry = parsed.extensions.find((x) => x.id === id);
        assert.ok(entry);
        assert.equal(entry.name, name);
        assert.equal(entry.version, version);
        assert.equal(entry.repoUrl, `https://github.com/250000000001/${repo}`);
        assert.equal(entry.homepage, entry.repoUrl);
        assert.match(entry.summary, feature);
    }
    assert.deepEqual(JSON.parse(raw), BUNDLED_EXTENSION_CATALOG);
    assert.deepEqual(bundled.extensions, parsed.extensions);
    assert.equal(BUNDLED_EXTENSION_CATALOG.extensions.length, 7);

    // Every catalog entry is explicitly pinned to main, including LPE Image Transcribe.
    const rawCatalog = JSON.parse(raw);
    assert.equal(rawCatalog.extensions.length, 7);
    for (const entry of [...rawCatalog.extensions, ...BUNDLED_EXTENSION_CATALOG.extensions]) {
        assert.equal(entry.branch, 'main', `catalog entry "${entry.id}" must explicitly declare branch "main"`);
    }
    for (const entry of [...parsed.extensions, ...bundled.extensions]) {
        assert.equal(entry.branch, 'main', `parsed entry "${entry.id}" must be pinned to main`);
    }
    const transcribe = rawCatalog.extensions.find((x) => x.id === 'st-lpe-image-transcribe');
    assert.ok(transcribe, 'LPE Image Transcribe must be present in the catalog');
    assert.equal(transcribe.branch, 'main');
});

test('extension entries merge catalog and installed state with offline fallback', () => {
    const manifest = parseExtensionManifest(SAMPLE_CATALOG, { manifestUrl: DEFAULT_EXTENSION_MANIFEST_URL });
    const installed = {
        'temp-npcs': {
            id: 'temp-npcs',
            name: 'Temporary NPCs',
            version: '1.4.2',
            author: 'Example Author',
            license: 'CC BY 4.0',
            repoUrl: 'https://github.com/example/ST-LPE-Temporary-NPCs',
            enabled: true,
            installedAt: '2026-11-28T00:00:00.000Z',
            tags: ['npc'],
        },
        'offline-only': {
            id: 'offline-only',
            name: 'Offline Component',
            version: '0.1.0',
            author: 'Offline Author',
            license: 'MIT',
            enabled: false,
            tags: [],
        },
    };

    const all = listExtensionEntries({ manifest, installedExtensions: installed });
    assert.equal(all.allItems.length, 3);
    assert.equal(all.counts.installedCount, 2);
    assert.equal(all.counts.enabledCount, 1);
    assert.equal(all.counts.availableCount, 1);
    const npc = all.allItems.find((x) => x.id === 'temp-npcs');
    assert.equal(npc.status, 'enabled');
    assert.equal(npc.installed, true);
    const offline = all.allItems.find((x) => x.id === 'offline-only');
    assert.equal(offline.status, 'disabled');
    assert.equal(offline.author, 'Offline Author');

    const enabledOnly = listExtensionEntries({ manifest, installedExtensions: installed, statusFilter: 'enabled' });
    assert.deepEqual(enabledOnly.items.map((x) => x.id), ['temp-npcs']);
    const systemOnly = listExtensionEntries({ manifest, installedExtensions: installed, categoryFilter: 'systems' });
    assert.deepEqual(systemOnly.items.map((x) => x.id), ['dice-oracle']);
    const searched = listExtensionEntries({ manifest, installedExtensions: installed, searchQuery: 'dice' });
    assert.deepEqual(searched.items.map((x) => x.id), ['dice-oracle']);

    const credits = formatExtensionAttributionMarkdown(all.allItems.filter((x) => x.installed));
    assert.match(credits, /Temporary NPCs/);
    assert.match(credits, /Example Author/);
    assert.match(credits, /CC BY 4\.0/);
    assert.match(credits, /Offline Component/);
});

test('stored catalog and installed links are sanitized before rendering', () => {
    const manifest = {
        extensions: [{
            id: 'tampered',
            name: 'Tampered Entry',
            author: 'Tester',
            license: 'CC0',
            repoUrl: 'javascript:alert(1)',
            entryUrl: 'data:text/javascript,alert(1)',
            manifestUrl: '../../escape.json',
        }],
    };
    const catalog = listExtensionEntries({
        manifest,
        installedExtensions: {
            offline: {
                id: 'offline',
                name: 'Offline Tampered',
                author: 'Tester',
                license: 'CC0',
                repoUrl: 'vbscript:msgbox(1)',
                enabled: true,
            },
        },
    });
    const tampered = catalog.allItems.find((x) => x.id === 'tampered');
    assert.equal(tampered.repoUrl, '');
    assert.equal(tampered.entryUrl, '');
    assert.equal(tampered.manifestUrl, '');
    const offline = catalog.allItems.find((x) => x.id === 'offline');
    assert.equal(offline.repoUrl, '');

    const tamperedSettings = { extensionLibrary: { manifestUrl: 'javascript:alert(1)', installed: {} } };
    assert.equal(ensureExtensionLibrarySettings(tamperedSettings).manifestUrl, DEFAULT_EXTENSION_MANIFEST_URL);
});

test('extension manager ignores legacy installed flags and survives an unreachable catalog', async () => {
    const settings = { extensionLibrary: { installed: { 'st-lpe-temporary-npcs': { enabled: true } } } };
    let saves = 0;
    const mgr = createExtensionLibraryManager({
        getSettings: () => settings,
        saveSettings: () => { saves++; },
        fetchImpl: async () => { throw new Error('network down'); },
    });

    const before = mgr.getCatalog({ categoryFilter: 'all', statusFilter: 'all' });
    assert.equal(before.counts.total, 7);
    assert.equal(before.counts.availableCount, 7);

    const fallback = await mgr.refreshCatalog();
    assert.equal(fallback.fallback, true);
    assert.match(fallback.fallbackReason, /network down/);
    assert.equal(fallback.extensions.length, 7);
    assert.equal(settings.extensionLibrary.cachedManifest.fallback, true);

    assert.equal(mgr.getCatalog().counts.installedCount, 0);
    assert.equal(mgr.getCatalog().counts.enabledCount, 0);
    assert.equal(saves, 1);

    const frozen = { extensionLibrary: Object.freeze({ manifestUrl: '', installed: Object.freeze({}) }) };
    const thawed = ensureExtensionLibrarySettings(frozen);
    assert.equal(thawed.manifestUrl, DEFAULT_EXTENSION_MANIFEST_URL);
    assert.deepEqual(thawed.installed, {});
});

test('extension manager falls back to bundled catalog on HTTP 404', async () => {
    const settings = {};
    let fetches = 0;
    const mgr = createExtensionLibraryManager({
        getSettings: () => settings,
        saveSettings: () => {},
        fetchImpl: async () => {
            fetches++;
            return { ok: false, status: 404, text: async () => '' };
        },
    });

    const parsed = await mgr.refreshCatalog();
    assert.equal(fetches, 1);
    assert.equal(parsed.fallback, true);
    assert.match(parsed.fallbackReason, /HTTP 404/);
    assert.equal(parsed.extensions.length, 7);
    assert.deepEqual(
        parsed.extensions.map((x) => x.id),
        ['st-lpe-temporary-npcs', 'st-lpe-dynamic-memory', 'st-lpe-creator-studio', 'st-lpe-custom-panel', 'st-lpe-rpg', 'st-lpe-music-player', 'st-lpe-image-transcribe'],
    );
    assert.equal(settings.extensionLibrary.cachedManifest.fallback, true);

    const available = mgr.getCatalog({ categoryFilter: 'all', statusFilter: 'all' });
    assert.equal(available.counts.total, 7);
    assert.equal(available.counts.availableCount, 7);

});

test('installer checks catalog membership and discovery, sends CSRF headers, and tracks reloads', async () => {
    const manifest = parseExtensionManifest(SAMPLE_CATALOG);
    const entry = manifest.extensions[0];
    const name = 'third-party/ST-LPE-Temporary-NPCs';
    const settings = { extensionLibrary: { cachedManifest: manifest } };
    const requests = [];
    let names = [];
    let status = 500;
    const mgr = createExtensionLibraryManager({
        getSettings: () => settings,
        installedNames: () => names,
        isEnabled: () => true,
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'test-token' }),
        fetchImpl: async (url, opts) => {
            requests.push([url, opts]);
            if (url === '/api/extensions/version') {
                return { ok: true, status: 200, json: async () => ({ currentBranchName: 'main', currentCommitHash: 'abc123', isUpToDate: false, remoteUrl: entry.repoUrl }) };
            }
            return { ok: status === 200, status };
        },
    });

    assert.equal(mgr.getCatalog().counts.installedCount, 0);
    names = [{ name, type: 'local' }, { name: 'third-party/other', type: 'global' }];
    await mgr.refreshInstalled();
    assert.equal(mgr.getCatalog().counts.installedCount, 1);
    assert.equal(mgr.getCatalog().counts.enabledCount, 1);
    names = [];
    await mgr.refreshInstalled();
    assert.equal(mgr.getCatalog().counts.installedCount, 0);

    for (const repoUrl of ['javascript:alert(1)', 'file:///repo.git', 'https:/github.com/repo',
        'https://user:password@github.com/example/repo.git', 'https://github.com/other/repo']) {
        await assert.rejects(mgr.installCatalogExtension({ ...entry, repoUrl }), /valid HTTPS Git repository/);
    }
    assert.equal(requests.length, 0);
    await assert.rejects(mgr.installCatalogExtension(entry), /HTTP 500/);
    assert.equal(mgr.getCatalog().reloadRequired, false);
    assert.equal(mgr.getCatalog().counts.installedCount, 0);

    status = 200;
    assert.deepEqual(await mgr.installCatalogExtension(entry), { ok: true, reloadRequired: true });
    const [installUrl, installOpts] = requests.at(-1);
    assert.equal(installUrl, '/api/extensions/install');
    assert.equal(installOpts.method, 'POST');
    assert.equal(installOpts.headers.get('X-CSRF-Token'), 'test-token');
    assert.equal(installOpts.headers.get('Content-Type'), 'application/json');
    assert.deepEqual(JSON.parse(installOpts.body), { url: entry.repoUrl, global: true, branch: 'main' });
    assert.equal(mgr.getCatalog().allItems[0].reloadRequired, true);
    assert.equal(mgr.getCatalog().counts.enabledCount, 0);

    names = [{ name, type: 'local' }];
    assert.deepEqual(await mgr.updateCatalogExtension(entry), { ok: true, reloadRequired: true });
    await mgr.removeCatalogExtension(entry);
    const bodies = (endpoint) => requests.filter(([url]) => url === `/api/extensions/${endpoint}`)
        .map(([, opts]) => JSON.parse(opts.body));
    // Main-only update: branch is verified via /version (already on main), and the
    // update body carries no branch — SillyTavern ignores branch and pulls current.
    assert.deepEqual(bodies('version'), [{ extensionName: 'ST-LPE-Temporary-NPCs', global: false }]);
    assert.deepEqual(bodies('update'), [{ extensionName: 'ST-LPE-Temporary-NPCs', global: false }]);
    assert.deepEqual(bodies('delete'), [{ extensionName: 'ST-LPE-Temporary-NPCs', global: false }]);
    assert.equal(requests.filter(([url]) => url === '/api/extensions/switch').length, 0);
    assert.equal(mgr.getCatalog().counts.installedCount, 0);
    assert.equal(mgr.getCatalog().reloadRequired, true);
});

test('server error bodies are parsed into actionable JSON or text details', async () => {
    const jsonError = {
        ok: false, status: 409,
        text: async () => JSON.stringify({ error: 'Directory already exists at /data/default-user/extensions/ST-LPE-Temporary-NPCs' }),
    };
    const jsonErr = await extensionEndpointError('install', jsonError);
    assert.match(jsonErr.message, /Extension install failed \(HTTP 409\)/);
    assert.match(jsonErr.message, /Directory already exists at \/data\/default-user\/extensions\/ST-LPE-Temporary-NPCs/);
    assert.match(jsonErr.message, /already exists/i);

    const jsonMessage = {
        ok: false, status: 500,
        text: async () => JSON.stringify({ message: 'Remote branch main not found in upstream origin' }),
    };
    assert.match((await extensionEndpointError('install', jsonMessage)).message, /Remote branch main not found in upstream origin/);

    const textError = {
        ok: false, status: 400,
        text: async () => 'Bad Request: Only HTTP and HTTPS protocols are supported for the Extension url.',
    };
    assert.match((await extensionEndpointError('install', textError)).message, /Only HTTP and HTTPS protocols are supported/);

    const htmlError = { ok: false, status: 502, text: async () => '<html><body>502 Bad Gateway</body></html>' };
    const htmlErr = await extensionEndpointError('install', htmlError);
    assert.doesNotMatch(htmlErr.message, /<html/);
    assert.match(htmlErr.message, /HTTP 502/);
    assert.match(htmlErr.message, /server logs/);

    const noBody = { ok: false, status: 403 };
    const noBodyErr = await extensionEndpointError('delete', noBody);
    assert.match(noBodyErr.message, /Extension delete failed \(HTTP 403\)/);
    assert.match(noBodyErr.message, /SillyTavern administrator/);
});

test('update fails closed on a non-git extension folder and advises Remove then Install once', async () => {
    const manifest = parseExtensionManifest(SAMPLE_CATALOG);
    const entry = manifest.extensions[0];
    const name = 'third-party/ST-LPE-Temporary-NPCs';
    const requests = [];
    const mgr = createExtensionLibraryManager({
        getSettings: () => ({ extensionLibrary: { cachedManifest: manifest } }),
        installedNames: () => [{ name, type: 'local' }],
        getRequestHeaders: () => ({}),
        fetchImpl: async (url, opts) => {
            requests.push([url, opts]);
            if (url === '/api/extensions/version') {
                return { ok: true, status: 200, json: async () => ({ currentBranchName: '', currentCommitHash: '', isUpToDate: true, remoteUrl: '' }) };
            }
            return { ok: true, status: 200 };
        },
    });

    await assert.rejects(mgr.updateCatalogExtension(entry), (err) => {
        assert.match(err.message, /not a Git repository/i);
        assert.match(err.message, /Remove the extension, then Install it once/i);
        assert.match(err.message, /main/i);
        return true;
    });
    assert.ok(requests.some(([url]) => url === '/api/extensions/version'));
    assert.ok(!requests.some(([url]) => url === '/api/extensions/update'), 'fail closed: no update call for a non-git folder');
    assert.ok(!requests.some(([url]) => url === '/api/extensions/switch'));
    assert.equal(mgr.getCatalog().reloadRequired, false);
});

test('update first lands a non-main checkout on local main before pulling', async () => {
    const manifest = parseExtensionManifest(SAMPLE_CATALOG);
    const entry = manifest.extensions[0];
    const name = 'third-party/ST-LPE-Temporary-NPCs';
    const requests = [];
    const mgr = createExtensionLibraryManager({
        getSettings: () => ({ extensionLibrary: { cachedManifest: manifest } }),
        installedNames: () => [{ name, type: 'global' }],
        getRequestHeaders: () => ({}),
        fetchImpl: async (url, opts) => {
            requests.push([url, opts]);
            if (url === '/api/extensions/version') {
                return { ok: true, status: 200, json: async () => ({ currentBranchName: 'master', currentCommitHash: 'deadbeef', isUpToDate: false, remoteUrl: entry.repoUrl }) };
            }
            if (url === '/api/extensions/switch') {
                return { ok: true, status: 204 };
            }
            if (url === '/api/extensions/update') {
                return { ok: true, status: 200, json: async () => ({ shortCommitHash: 'cafe42', isUpToDate: false, remoteUrl: entry.repoUrl }) };
            }
            return { ok: false, status: 404 };
        },
    });

    assert.deepEqual(await mgr.updateCatalogExtension(entry), { ok: true, reloadRequired: true });
    const bodies = (endpoint) => requests.filter(([url]) => url === `/api/extensions/${endpoint}`)
        .map(([, opts]) => JSON.parse(opts.body));
    assert.deepEqual(bodies('version'), [{ extensionName: 'ST-LPE-Temporary-NPCs', global: true }]);
    assert.deepEqual(bodies('switch'), [{ extensionName: 'ST-LPE-Temporary-NPCs', branch: 'main', global: true }]);
    assert.deepEqual(bodies('update'), [{ extensionName: 'ST-LPE-Temporary-NPCs', global: true }]);
    assert.ok(!requests.some(([url]) => url === '/api/extensions/branches'), 'local main existed, no branch listing needed');
});

test('update creates local main from origin/main when the local main branch is missing', async () => {
    const manifest = parseExtensionManifest(SAMPLE_CATALOG);
    const entry = manifest.extensions[0];
    const name = 'third-party/ST-LPE-Temporary-NPCs';
    const requests = [];
    let switchCalls = 0;
    const mgr = createExtensionLibraryManager({
        getSettings: () => ({ extensionLibrary: { cachedManifest: manifest } }),
        installedNames: () => [{ name, type: 'local' }],
        getRequestHeaders: () => ({}),
        fetchImpl: async (url, opts) => {
            requests.push([url, opts]);
            if (url === '/api/extensions/version') {
                return { ok: true, status: 200, json: async () => ({ currentBranchName: 'master', currentCommitHash: 'deadbeef', isUpToDate: false, remoteUrl: entry.repoUrl }) };
            }
            if (url === '/api/extensions/switch') {
                switchCalls++;
                if (switchCalls === 1) {
                    return { ok: false, status: 404, text: async () => 'Branch main does not exist locally' };
                }
                return { ok: true, status: 204 };
            }
            if (url === '/api/extensions/branches') {
                return { ok: true, status: 200, json: async () => [
                    { current: true, commit: 'deadbeef', name: 'master', label: 'master' },
                    { current: false, commit: 'cafe42', name: 'origin/master', label: 'origin/master' },
                    { current: false, commit: 'feed42', name: 'origin/main', label: 'origin/main' },
                ] };
            }
            if (url === '/api/extensions/update') {
                return { ok: true, status: 200, json: async () => ({ shortCommitHash: 'feed42', isUpToDate: true, remoteUrl: entry.repoUrl }) };
            }
            return { ok: false, status: 404 };
        },
    });

    // Switched onto main and already up to date there: still a reload-required change.
    assert.deepEqual(await mgr.updateCatalogExtension(entry), { ok: true, alreadyUpToDate: true, reloadRequired: true });
    const bodies = (endpoint) => requests.filter(([url]) => url === `/api/extensions/${endpoint}`)
        .map(([, opts]) => JSON.parse(opts.body));
    assert.deepEqual(bodies('switch'), [
        { extensionName: 'ST-LPE-Temporary-NPCs', branch: 'main', global: false },
        { extensionName: 'ST-LPE-Temporary-NPCs', branch: 'origin/main', global: false },
    ]);
    assert.deepEqual(bodies('branches'), [{ extensionName: 'ST-LPE-Temporary-NPCs', global: false }]);
    assert.deepEqual(bodies('update'), [{ extensionName: 'ST-LPE-Temporary-NPCs', global: false }]);
    assert.equal(mgr.getCatalog().reloadRequired, true);
});

test('update fails closed when no main branch exists locally or on the remote', async () => {
    const manifest = parseExtensionManifest(SAMPLE_CATALOG);
    const entry = manifest.extensions[0];
    const name = 'third-party/ST-LPE-Temporary-NPCs';
    const requests = [];
    const mgr = createExtensionLibraryManager({
        getSettings: () => ({ extensionLibrary: { cachedManifest: manifest } }),
        installedNames: () => [{ name, type: 'local' }],
        getRequestHeaders: () => ({}),
        fetchImpl: async (url, opts) => {
            requests.push([url, opts]);
            if (url === '/api/extensions/version') {
                return { ok: true, status: 200, json: async () => ({ currentBranchName: 'master', currentCommitHash: 'deadbeef', isUpToDate: false, remoteUrl: entry.repoUrl }) };
            }
            if (url === '/api/extensions/switch') {
                return { ok: false, status: 404, text: async () => 'Branch main does not exist locally' };
            }
            if (url === '/api/extensions/branches') {
                return { ok: true, status: 200, json: async () => [
                    { current: true, commit: 'deadbeef', name: 'master', label: 'master' },
                    { current: false, commit: 'cafe42', name: 'origin/master', label: 'origin/master' },
                ] };
            }
            return { ok: false, status: 404 };
        },
    });

    await assert.rejects(mgr.updateCatalogExtension(entry), (err) => {
        assert.match(err.message, /Could not ensure the main branch/i);
        assert.match(err.message, /Remove the extension, then Install it once/i);
        return true;
    });
    assert.ok(!requests.some(([url]) => url === '/api/extensions/update'), 'fail closed: never pull from a non-main branch');
    assert.equal(mgr.getCatalog().reloadRequired, false);
});

test('unified Control Center tab renders 3D models and extensions, switches modes, and manages extension lifecycle', async (t) => {
    const storage = new Map();
    const doc = { documentElement: { style: { props: {}, setProperty(k, v) { this.props[k] = v; } } } };
    const view = { innerWidth: 1440, innerHeight: 900, confirm: () => true };
    let elements;

    function createEl(sel) {
        const classes = new Set();
        const handlers = new Map();
        const attrs = {};
        const props = { disabled: false, checked: false };
        const style = { display: sel === '#lpe_app_overlay' ? 'none' : '' };
        let htmlVal = '';
        let txtVal = '';
        let curVal = '';
        const node = {
            focus() {},
            contains: () => false,
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 40 }),
        };
        const api = {
            0: node,
            length: 1,
            html(v) {
                if (v === undefined) return htmlVal;
                htmlVal = String(v);
                for (const [, id] of htmlVal.matchAll(/\bid="([^"]+)"/g)) {
                    if (!elements.has('#' + id)) elements.set('#' + id, createEl('#' + id));
                }
                for (const m of htmlVal.matchAll(/<input\b[^>]*\bid="([^"]+)"[^>]*\bvalue="([^"]*)"/gi)) {
                    elements.get('#' + m[1])?.val(m[2].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
                }
                return this;
            },
            text(v) { if (v === undefined) return txtVal; txtVal = String(v); return this; },
            val(v) { if (arguments.length === 0) return curVal; curVal = String(v ?? ''); return this; },
            css(k, v) { if (typeof k === 'string' && arguments.length === 1) return style[k]; Object.assign(style, typeof k === 'string' ? { [k]: v } : k); return this; },
            on(evt, tSel, fn) {
                for (const ev of evt.split(' ')) handlers.set(typeof tSel === 'string' ? tSel : ev, fn ?? tSel);
                return this;
            },
            off() { handlers.clear(); return this; },
            fire(key, data) { assert.ok(handlers.has(key), `Expected handler "${key}"`); return handlers.get(key)(data); },
            prop(k, v) { if (arguments.length === 1) return props[k]; props[k] = v; return this; },
            attr(k, v) { if (typeof k === 'string' && arguments.length === 1) return attrs[k]; Object.assign(attrs, typeof k === 'string' ? { [k]: v } : k); return this; },
            toggleClass(c, f) { f ? classes.add(c) : classes.delete(c); return this; },
            addClass(c) { classes.add(c); return this; },
            removeClass(c) { classes.delete(c); return this; },
            hasClass(c) { return classes.has(c); },
            find(q) { return elements.get(q) ?? emptySel; },
            each() { return this; },
            hide() { style.display = 'none'; return this; },
            show() { style.display = ''; return this; },
            empty() { htmlVal = ''; return this; },
            toggle() { return this; },
            scrollTop() { return this; },
            width() { return view.innerWidth; },
            height() { return view.innerHeight; },
            outerHeight() { return 44; },
        };
        api.append = api.html;
        return api;
    }

    const emptySel = { length: 0, each() {}, on() { return this; }, val() { return ''; }, prop() { return false; } };
    elements = new Map(['body', doc, view].map((k) => [k, createEl(k)]));
    const globals = {
        $: (s) => elements.get(s) ?? emptySel,
        window: view,
        document: doc,
        localStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    };
    for (const [k, v] of Object.entries(globals)) {
        const prev = Object.getOwnPropertyDescriptor(globalThis, k);
        Object.defineProperty(globalThis, k, { configurable: true, value: v });
        t.after(() => {
            if (prev) Object.defineProperty(globalThis, k, prev);
            else delete globalThis[k];
        });
    }

    const settings = { enabled: true, readingFont: 'lora', hudTheme: 'Magnum Opus' };
    const ctxObj = {
        characterId: 0,
        characters: [{ name: 'Lady Isolde', avatar: 'isolde.png' }],
        chatId: 'c1',
        chat: [],
        chatMetadata: {},
    };
    const store = createLpeStateStore({
        adapter: { getChat: () => ctxObj.chat, getMeta: () => ctxObj.chatMetadata, saveMeta: () => {} },
    });
    let names = [];
    let failInstall = true;
    const extMgr = createExtensionLibraryManager({
        getSettings: () => settings,
        saveSettings: () => {},
        getRequestHeaders: () => ({}),
        fetchImpl: async (url) => {
            if (url === '/api/extensions/discover') {
                return { ok: true, json: async () => names };
            }
            if (url === '/api/extensions/install') {
                if (failInstall) return { ok: false, status: 403, text: async () => 'Forbidden: No permission to install global extensions.' };
                names = [{ name: 'third-party/ST-LPE-Temporary-NPCs', type: 'global' }];
                return { ok: true };
            }
            if (url === '/api/extensions/delete') {
                names = [];
                return { ok: true };
            }
            if (url.includes('manifest.json')) {
                return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE_CATALOG) };
            }
            return { ok: false, status: 404 };
        },
    });
    const modelMgr = createModelLibraryManager({
        getSettings: () => settings,
        saveSettings: () => {},
        getContextSafe: () => ctxObj,
        store,
    });

    const popup = createLpeAppPopup({
        store,
        getSettings: () => settings,
        saveSettings: () => {},
        getContextSafe: () => ctxObj,
        modelLibraryManager: modelMgr,
        extensionLibraryManager: extMgr,
    });
    popup.mount({ restoreDrawer: false });
    popup.open({ tab: 'models' });
    const stage = elements.get('#lpe_app_stage');

    // Unified tab by default shows both 3D model and extension sections.
    assert.match(stage.html(), /3D Model Library &amp; Extensions/);
    assert.match(stage.html(), /Browse Models &amp; Collections/);
    assert.match(stage.html(), /Browse Extensions &amp; Modular Components/);
    assert.match(stage.html(), /data-lib-mode="all"[^>]*class="lpe-lib-mode-pill active"|class="lpe-lib-mode-pill active" data-lib-mode="all"/);

    // Switch to extensions-only mode, then refresh the extension catalog.
    stage.fire('.lpe-lib-mode-pill', { currentTarget: { dataset: { libMode: 'extensions' } } });
    assert.doesNotMatch(stage.html(), /Browse Models &amp; Collections/);
    assert.match(stage.html(), /Browse Extensions &amp; Modular Components/);
    await stage.fire('#lpe_ext_refresh_btn');
    assert.match(stage.html(), /Temporary NPCs/);
    assert.match(stage.html(), /Example Author/);
    assert.match(stage.html(), /CC BY 4\.0/);
    assert.match(stage.html(), /2\.50 MB/);
    assert.match(stage.html(), /Copy Git URL/);
    assert.match(stage.html(), /data-ext-repo="https:\/\/github\.com\/example\/ST-LPE-Temporary-NPCs"/);

    const actionEvent = { currentTarget: { dataset: { extId: 'temp-npcs' } } };
    assert.match(stage.html(), /Not Installed/);
    const installing = stage.fire('.lpe-ext-install-btn', actionEvent);
    assert.match(stage.html(), /Installing?/);
    await installing;
    assert.match(stage.html(), /HTTP 403/);
    assert.match(stage.html(), />Error</);
    // The parsed SillyTavern error text is surfaced actionably on the card itself.
    assert.match(stage.html(), /lpe-ext-card-error/);
    assert.match(stage.html(), /Forbidden: No permission to install global extensions\./);
    assert.match(stage.html(), /branch:main/);
    failInstall = false;
    await stage.fire('.lpe-ext-install-btn', actionEvent);
    assert.match(stage.html(), /Installed \(Reload Required\)/);
    assert.match(stage.html(), /Reload Now/);
    assert.doesNotMatch(stage.html(), /lpe-ext-card-error/);
    assert.doesNotMatch(stage.html(), /Forbidden: No permission/);
    await stage.fire('.lpe-ext-remove-btn', actionEvent);
    assert.match(stage.html(), /Not Installed/);
    assert.match(stage.html(), /Reload Now/);

    // Switch back to 3D-only mode and confirm the model collection UI is intact.
    stage.fire('.lpe-lib-mode-pill', { currentTarget: { dataset: { libMode: '3d' } } });
    assert.match(stage.html(), /Browse Models &amp; Collections/);
    assert.doesNotMatch(stage.html(), /Browse Extensions &amp; Modular Components/);
    assert.match(stage.html(), /CC BY 4\.0/);
    assert.match(stage.html(), /Core Default/);
});
