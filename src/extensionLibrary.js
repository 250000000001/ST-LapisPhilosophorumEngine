/**
 * Extension / Modular Component Library for Lapis Philosophorum Engine (LPE).
 *
 * Pure ES module (no jQuery / Three.js dependency) managing lightweight metadata for
 * optional companion sub-extensions and modular components:
 *  - Configurable extension catalog manifest URL (remote GitHub repo or local fixture)
 *  - Strict URL scheme / path-traversal validation for catalog & entry links
 *  - Browsing, discovery, installation, updates, and removal through SillyTavern
 *  - Attribution preservation (author, license, version, repo/source metadata)
 *  - Offline / HTTP-404 fallback to a bundled official companion catalog
 *
 * Only lightweight metadata is persisted in extensionSettings; raw source bundles are
 * never stored in settings, keeping the core LPE install lightweight.
 */

import { normalizeLicenseMeta, resolveManifestUrl } from './modelLibrary.js';

export const DEFAULT_EXTENSION_CATALOG_PATH = 'assets/extensions/manifest.json';
export const DEFAULT_EXTENSION_REPO_URL = 'https://github.com/250000000001/ST-LapisPhilosophorumEngine';
export const DEFAULT_EXTENSION_BRANCH = 'main';
export const DEFAULT_EXTENSION_BASE_URL = `https://raw.githubusercontent.com/250000000001/ST-LapisPhilosophorumEngine/${DEFAULT_EXTENSION_BRANCH}/assets/extensions/`;
export const DEFAULT_EXTENSION_MANIFEST_URL = `${DEFAULT_EXTENSION_BASE_URL}manifest.json`;
export const EXTENSION_LIBRARY_META_VERSION = 1;

/** Official companion extensions shipped as an offline-first fallback catalog. */
export const BUNDLED_EXTENSION_CATALOG = {
    version: EXTENSION_LIBRARY_META_VERSION,
    name: 'LPE Companion Extensions',
    updatedAt: '2026-12-03',
    extensions: [
        {
            id: 'st-lpe-temporary-npcs',
            name: 'LPE Temporary NPCs',
            version: '1.0.0',
            summary: 'Ephemeral filler NPCs with 3-turn decay, same-name refresh, despawn on move-on, and Promote to Named Cast.',
            description: 'Adds lightweight temporary background NPCs that decay after 3 turns, refresh when the same name reappears, despawn when the scene moves on, and can be promoted into the named cast.',
            category: 'characters',
            tags: ['npc', 'filler', 'temporary', 'cast', 'promotion'],
            repoUrl: 'https://github.com/250000000001/ST-LPE-Temporary-NPCs',
            branch: DEFAULT_EXTENSION_BRANCH,
            homepage: 'https://github.com/250000000001/ST-LPE-Temporary-NPCs',
            author: '250000000001',
            license: 'See repository',
        },
        {
            id: 'st-lpe-dynamic-memory',
            name: 'LPE Dynamic Memory',
            version: '1.0.0',
            summary: 'Companion for dynamic lorebook entries and fading memory in LPE.',
            description: 'Adds dynamic lorebook updates and fading-memory behavior to LPE.',
            category: 'memory',
            tags: ['memory', 'lorebook', 'fading'],
            repoUrl: 'https://github.com/250000000001/ST-LPE-Dynamic-Memory',
            branch: DEFAULT_EXTENSION_BRANCH,
            homepage: 'https://github.com/250000000001/ST-LPE-Dynamic-Memory',
            author: '250000000001',
            license: 'See repository',
        },
        {
            id: 'st-lpe-creator-studio',
            name: 'LPE Creator Studio',
            version: '1.0.0',
            summary: 'Card Making sidebar tab with section toggles, compiled card requests, and optional AI Review & Improvement.',
            description: 'Adds a focused Card Making workspace for choosing the exact sections of a character card, saving a compiled request, and optionally queueing an AI review with targeted improvement focus areas and notes. Integrates with the LPE sidebar when available and works with its own compact launcher otherwise.',
            category: 'authoring',
            tags: ['creator', 'card-making', 'character-cards', 'ai-review', 'authoring'],
            repoUrl: 'https://github.com/250000000001/ST-LPE-Creator-Studio',
            branch: DEFAULT_EXTENSION_BRANCH,
            homepage: 'https://github.com/250000000001/ST-LPE-Creator-Studio',
            author: '250000000001',
            license: 'CC BY-NC 4.0',
        },
        {
            id: 'st-lpe-custom-panel',
            name: 'LPE Custom Panel',
            version: '0.1.0',
            summary: 'Creator-defined HUD panels with sections, cards, trackers, interactive controls, and safe portrait slots.',
            description: 'Standalone companion sub-extension that renders creator-defined frosted-glass panels with numeric/gauge/counter/status trackers, interactive buttons and toggles, safe photo handling, and chat/swipe-scoped persistence. Reads window.__lpeApi when present without modifying canonical LPE state.',
            category: 'interface',
            tags: ['panel', 'hud', 'trackers', 'interactive', 'portraits', 'ui'],
            repoUrl: 'https://github.com/250000000001/ST-LPE-Custom-Panel',
            branch: DEFAULT_EXTENSION_BRANCH,
            homepage: 'https://github.com/250000000001/ST-LPE-Custom-Panel',
            author: '250000000001',
            license: 'See repository',
        },
        {
            id: 'st-lpe-rpg',
            name: 'ST-LPE-RPG',
            version: '0.2.0',
            summary: 'Standalone RPG layer with typed inventory, equipment, skills, tier/level/XP progression, conditions, and a compact panel.',
            description: 'Standalone RPG sub-extension providing a chat/swipe-isolated RPG store, structured inventory, equipment and skills, tier/level/XP/ascension progression, normalized buff/debuff condition tracking with duration and stacking, and a compact inspection and mutation panel. Reads window.__lpeApi read-only and never mutates canonical LPE state.',
            category: 'systems',
            tags: ['rpg', 'inventory', 'progression', 'conditions', 'panel'],
            repoUrl: 'https://github.com/250000000001/ST-LPE-RPG',
            branch: DEFAULT_EXTENSION_BRANCH,
            homepage: 'https://github.com/250000000001/ST-LPE-RPG',
            author: '250000000001',
            license: 'See repository',
        },
        {
            id: 'st-lpe-music-player',
            name: 'LPE Music Player',
            version: '0.1.0',
            summary: 'YouTube IFrame playback with Open-on-YouTube fallback, local audio queue, a floating button, and creator-curated playlists.',
            description: 'Play embedded YouTube or local audio from a floating action button, with playlist curation for creators and a direct YouTube fallback.',
            category: 'audio',
            tags: ['music', 'youtube', 'audio', 'playlists'],
            repoUrl: 'https://github.com/250000000001/ST-LPE-Music-Player',
            branch: DEFAULT_EXTENSION_BRANCH,
            homepage: 'https://github.com/250000000001/ST-LPE-Music-Player',
            author: '250000000001',
            license: 'See repository',
        },
        {
            id: 'st-lpe-image-transcribe',
            name: 'LPE Image Transcribe',
            version: '1.0.0',
            summary: 'Adaptive WebP/JPEG/PNG text-to-image transcription with an EN/ZH UI, LPE Control Center integration, a standalone floating button, and Clerk/memory bypass.',
            description: 'Turn chat text into an image with adaptive format selection. Launch from LPE Control Center or the standalone floating action button without involving Clerk or memory.',
            category: 'authoring',
            tags: ['transcription', 'image', 'webp', 'bilingual'],
            repoUrl: 'https://github.com/250000000001/ST-LPE-Image-Transcribe',
            branch: DEFAULT_EXTENSION_BRANCH,
            homepage: 'https://github.com/250000000001/ST-LPE-Image-Transcribe',
            author: '250000000001',
            license: 'See repository',
        },
    ],
};

const SAFE_EXTENSION_ID_RE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/i;
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data|file|chrome|chrome-extension|about):/i;
const PROTOCOL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function toFiniteNumber(val) {
    if (val === undefined || val === null || typeof val === 'boolean') return null;
    if (typeof val === 'string' && !val.trim()) return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}

/** Reject dangerous URI schemes, protocol-relative URLs, and `..` path traversal. */
export function isSafeExtensionUrl(raw, { allowRelative = true } = {}) {
    const str = String(raw ?? '').trim();
    if (!str) return false;
    if (/^[\\/]{2}/.test(str)) return false;
    if (UNSAFE_SCHEME_RE.test(str)) return false;
    if (!PROTOCOL_RE.test(str)) {
        if (!allowRelative) return false;
        const pathOnly = str.replace(/\\/g, '/').split(/[?#]/)[0];
        return !pathOnly.split('/').some((seg) => seg === '..');
    }
    try {
        const u = new URL(str);
        return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
        return false;
    }
}

/** Normalize a URL to a canonical safe form, or return '' when unsafe/invalid. */
export function sanitizeExtensionUrl(raw, { allowRelative = true } = {}) {
    const str = String(raw ?? '').trim();
    if (!str || !isSafeExtensionUrl(str, { allowRelative })) return '';
    if (!PROTOCOL_RE.test(str)) return str;
    try {
        return new URL(str).href;
    } catch {
        return '';
    }
}

/** Match SillyTavern's clone folder naming for supported HTTPS Git URLs. */
function catalogGitRepo(raw) {
    const value = String(raw ?? '').trim();
    if (!/^https:\/\/[^/]+\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?$/i.test(value)
        || /[\\\s@?#%]/.test(value) || value.split('/').some(part => part === '.' || part === '..')) return null;
    try {
        const url = new URL(value);
        const folder = url.pathname.replace(/\/$/, '').split('/').pop().replace(/\.git$/, '');
        if (!/^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,199}$/.test(folder)
            || folder.endsWith('.') || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(folder)) return null;
        return { url: url.href, folder, name: `third-party/${folder}` };
    } catch {
        return null;
    }
}

/** Resolve an extension catalog manifest/repo URL into `{ manifestUrl, baseUrl, repoUrl }`. */
export function resolveExtensionManifestUrl(inputUrl = '') {
    const raw = String(inputUrl ?? '').trim();
    if (!raw) {
        return {
            manifestUrl: DEFAULT_EXTENSION_MANIFEST_URL,
            baseUrl: DEFAULT_EXTENSION_BASE_URL,
            repoUrl: DEFAULT_EXTENSION_REPO_URL,
        };
    }
    const resolved = resolveManifestUrl(raw);
    if (!resolved.repoUrl || resolved.repoUrl === 'https://github.com/250000000001/ST-LapisPhilosophorumEngineLibrary') {
        return { ...resolved, repoUrl: DEFAULT_EXTENSION_REPO_URL };
    }
    return resolved;
}

export function normalizeExtensionId(rawId) {
    const clean = String(rawId ?? '').trim();
    if (!SAFE_EXTENSION_ID_RE.test(clean) || Object.hasOwn(Object.prototype, clean)) return '';
    return clean;
}

export function normalizeExtensionCategory(raw) {
    const clean = String(raw ?? '')
        .trim()
        .toLowerCase()
        .replace(/[_/\s]+/g, '-')
        .replace(/[^a-z0-9:_-]+/g, '')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '');
    return clean || 'general';
}

export function normalizeExtensionVersion(raw) {
    const clean = String(raw ?? '').trim();
    return clean || '0.0.0';
}

/**
 * Main-only catalog policy: whatever branch a manifest entry declares (or omits),
 * installs and updates are always normalized and pinned to `main`.
 */
export function normalizeExtensionBranch(_rawBranch) {
    return DEFAULT_EXTENSION_BRANCH;
}

export function normalizeExtensionTags(rawTags) {
    const set = new Set();
    const push = (val) => {
        if (Array.isArray(val)) {
            for (const x of val) push(x);
            return;
        }
        if (typeof val === 'string') {
            for (const part of val.split(/[,|;]+/)) {
                const tag = normalizeExtensionCategory(part);
                if (tag && tag !== 'general') set.add(tag);
            }
        }
    };
    push(rawTags);
    return [...set];
}

export function normalizeExtensionHooks(rawHooks) {
    const set = new Set();
    const push = (val) => {
        if (Array.isArray(val)) {
            for (const x of val) push(x);
            return;
        }
        if (typeof val === 'string') {
            for (const part of val.split(/[,|;]+/)) {
                const hook = String(part).trim().replace(/[^a-zA-Z0-9_.:-]+/g, '');
                if (hook) set.add(hook);
            }
        }
    };
    push(rawHooks);
    return [...set];
}

export function normalizeExtensionCompatibility(rawCompat) {
    if (rawCompat === undefined || rawCompat === null) return '';
    if (typeof rawCompat === 'string') return rawCompat.trim();
    if (typeof rawCompat === 'object') {
        const min = rawCompat.min ? String(rawCompat.min).trim() : '';
        const max = rawCompat.max ? String(rawCompat.max).trim() : '';
        if (min && max) return `${min} - ${max}`;
        return min || max || '';
    }
    return '';
}

export function normalizeExtensionLicense(rawLicense, rawUrl = '') {
    return normalizeLicenseMeta(rawLicense, rawUrl);
}

/** Parse the extension catalog manifest, validating IDs, attribution, and all URLs. */
export function parseExtensionManifest(rawJson, {
    manifestUrl = DEFAULT_EXTENSION_MANIFEST_URL,
    baseUrl = '',
} = {}) {
    let data = rawJson;
    if (typeof rawJson === 'string') {
        try {
            data = JSON.parse(rawJson);
        } catch (err) {
            throw new Error(`Invalid extension manifest JSON: ${err.message}`);
        }
    }
    if (!data || (typeof data !== 'object' && !Array.isArray(data))) {
        throw new Error('Extension manifest must be a JSON object or array of extension entries.');
    }

    const derived = resolveExtensionManifestUrl(manifestUrl || DEFAULT_EXTENSION_MANIFEST_URL);
    const effectiveBaseUrl = baseUrl || derived.baseUrl;
    const rawList = Array.isArray(data)
        ? data
        : (Array.isArray(data.extensions) ? data.extensions
            : (Array.isArray(data.items) ? data.items
                : (Array.isArray(data.components) ? data.components : null)));
    if (!rawList) {
        throw new Error('Extension manifest must contain an "extensions", "items", or "components" array.');
    }

    const extensions = [];
    const warnings = [];
    const seenIds = new Set();

    for (let i = 0; i < rawList.length; i++) {
        const entry = rawList[i];
        if (!entry || typeof entry !== 'object') {
            warnings.push(`Skipped non-object extension entry at index ${i}.`);
            continue;
        }
        const id = normalizeExtensionId(entry.id ?? entry.extensionId ?? entry.slug);
        if (!id) {
            warnings.push(`Skipped extension at index ${i}: invalid or missing "id".`);
            continue;
        }
        if (seenIds.has(id)) {
            warnings.push(`Skipped duplicate extension id "${id}".`);
            continue;
        }
        const name = String(entry.name || entry.title || '').trim();
        if (!name) {
            warnings.push(`Skipped extension "${id}": missing display "name".`);
            continue;
        }

        const rawRepo = entry.repoUrl ?? entry.repo ?? entry.homepage ?? '';
        const rawManifest = entry.manifestUrl ?? entry.catalogUrl ?? '';
        const rawEntry = entry.entryUrl ?? entry.entry ?? entry.sourceUrl ?? '';
        const repoUrl = rawRepo ? catalogGitRepo(rawRepo)?.url || '' : '';
        if (rawRepo && !repoUrl) {
            warnings.push(`Skipped extension "${id}": unsafe or invalid "repoUrl".`);
            continue;
        }
        let manifestUrlField = '';
        if (rawManifest) {
            manifestUrlField = sanitizeExtensionUrl(rawManifest, { allowRelative: true });
            if (!manifestUrlField) {
                warnings.push(`Skipped extension "${id}": unsafe or invalid "manifestUrl".`);
                continue;
            }
        }
        let entryUrl = '';
        if (rawEntry) {
            entryUrl = sanitizeExtensionUrl(rawEntry, { allowRelative: true });
            if (!entryUrl) {
                warnings.push(`Skipped extension "${id}": unsafe or invalid "entryUrl".`);
                continue;
            }
        }

        const author = String(entry.author ?? entry.creator ?? '').trim();
        if (!author) warnings.push(`Extension "${id}" is missing attribution "author".`);
        const license = normalizeExtensionLicense(entry.license ?? entry.licenseCode, entry.licenseUrl);
        const summary = String(entry.summary ?? entry.description ?? entry.desc ?? '').trim();
        const description = String(entry.description ?? entry.summary ?? '').trim();
        const category = normalizeExtensionCategory(entry.category ?? entry.type ?? 'general');
        const tags = normalizeExtensionTags(entry.tags ?? entry.keywords);
        const sizeRaw = toFiniteNumber(entry.sizeBytes ?? entry.bytes ?? entry.size_bytes);
        const sizeBytes = sizeRaw !== null && sizeRaw >= 0 ? Math.round(sizeRaw) : null;
        const requiredHooks = normalizeExtensionHooks(entry.requiredHooks ?? entry.hooks ?? entry.requires);
        const compatibility = normalizeExtensionCompatibility(entry.compatibility ?? entry.requiresLpe);

        seenIds.add(id);
        extensions.push({
            id,
            name,
            version: normalizeExtensionVersion(entry.version),
            branch: normalizeExtensionBranch(entry.branch ?? entry.gitBranch ?? entry.defaultBranch),
            summary,
            description,
            category,
            tags,
            repoUrl,
            manifestUrl: manifestUrlField,
            entryUrl,
            sizeBytes,
            license: license.label,
            licenseCode: license.code,
            licenseUrl: license.url,
            author,
            requiredHooks,
            compatibility,
            homepage: sanitizeExtensionUrl(entry.homepage ?? '', { allowRelative: false }),
            source: 'catalog',
        });
    }

    return {
        version: toFiniteNumber(data.version) ?? EXTENSION_LIBRARY_META_VERSION,
        name: String(data.name || 'LPE Extension & Modular Component Library').trim(),
        updatedAt: String(data.updatedAt || '').trim(),
        manifestUrl: derived.manifestUrl,
        baseUrl: effectiveBaseUrl,
        extensions,
        warnings,
    };
}

/** Parse the built-in official companion catalog for offline or missing-remote use. */
export function getBundledExtensionManifest({
    manifestUrl = DEFAULT_EXTENSION_MANIFEST_URL,
    baseUrl = '',
} = {}) {
    return parseExtensionManifest(BUNDLED_EXTENSION_CATALOG, { manifestUrl, baseUrl });
}

/** Build a lightweight installed record preserving all attribution & source metadata. */
export function sanitizeInstalledExtensionRecord(entry, { enabled = true } = {}) {
    const license = normalizeExtensionLicense(entry.licenseCode || entry.license, entry.licenseUrl);
    return {
        id: entry.id,
        name: entry.name,
        version: normalizeExtensionVersion(entry.version),
        branch: normalizeExtensionBranch(entry.branch),
        summary: String(entry.summary || '').trim(),
        description: String(entry.description || entry.summary || '').trim(),
        category: normalizeExtensionCategory(entry.category),
        tags: normalizeExtensionTags(entry.tags),
        repoUrl: sanitizeExtensionUrl(entry.repoUrl, { allowRelative: false }),
        manifestUrl: sanitizeExtensionUrl(entry.manifestUrl, { allowRelative: true }),
        entryUrl: sanitizeExtensionUrl(entry.entryUrl, { allowRelative: true }),
        sizeBytes: Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : null,
        license: license.label,
        licenseCode: license.code,
        licenseUrl: license.url,
        author: String(entry.author || '').trim(),
        requiredHooks: normalizeExtensionHooks(entry.requiredHooks),
        compatibility: normalizeExtensionCompatibility(entry.compatibility),
        homepage: sanitizeExtensionUrl(entry.homepage, { allowRelative: false }),
        installedAt: new Date().toISOString(),
        enabled: Boolean(enabled),
        source: 'installed',
    };
}

/** Ensure `settings.extensionLibrary` exists with safe defaults. */
export function ensureExtensionLibrarySettings(settings) {
    if (!settings || typeof settings !== 'object') {
        return {
            manifestUrl: DEFAULT_EXTENSION_MANIFEST_URL,
            cachedManifest: null,
            installed: {},
        };
    }
    if (!settings.extensionLibrary
        || typeof settings.extensionLibrary !== 'object'
        || Object.isFrozen(settings.extensionLibrary)) {
        const src = settings.extensionLibrary && typeof settings.extensionLibrary === 'object' ? settings.extensionLibrary : {};
        settings.extensionLibrary = {
            manifestUrl: typeof src.manifestUrl === 'string' && src.manifestUrl.trim()
                ? src.manifestUrl.trim()
                : DEFAULT_EXTENSION_MANIFEST_URL,
            cachedManifest: src.cachedManifest && typeof src.cachedManifest === 'object'
                ? JSON.parse(JSON.stringify(src.cachedManifest))
                : null,
            installed: src.installed && typeof src.installed === 'object' && !Array.isArray(src.installed)
                ? JSON.parse(JSON.stringify(src.installed))
                : {},
        };
    }
    const el = settings.extensionLibrary;
    if (typeof el.manifestUrl !== 'string' || !el.manifestUrl.trim() || !isSafeExtensionUrl(el.manifestUrl)) {
        el.manifestUrl = DEFAULT_EXTENSION_MANIFEST_URL;
    }
    if (!el.installed || typeof el.installed !== 'object' || Array.isArray(el.installed) || Object.isFrozen(el.installed)) {
        el.installed = {};
    }
    return el;
}

function sanitizeExtensionLinkFields(item) {
    return {
        ...item,
        branch: normalizeExtensionBranch(item.branch),
        repoUrl: catalogGitRepo(item.repoUrl)?.url || '',
        manifestUrl: sanitizeExtensionUrl(item.manifestUrl, { allowRelative: true }),
        entryUrl: sanitizeExtensionUrl(item.entryUrl, { allowRelative: true }),
        homepage: sanitizeExtensionUrl(item.homepage, { allowRelative: false }),
    };
}

/** Merge catalog and installed extension metadata into a filterable view. */
export function listExtensionEntries({
    manifest = null,
    installedExtensions = {},
    categoryFilter = 'all',
    statusFilter = 'all',
    searchQuery = '',
} = {}) {
    const installedMap = installedExtensions && typeof installedExtensions === 'object' ? installedExtensions : {};
    const catalogList = Array.isArray(manifest?.extensions) ? manifest.extensions : [];
    const byKey = new Map();

    for (const ext of catalogList) {
        const inst = installedMap[ext.id];
        const enabled = Boolean(inst?.enabled);
        byKey.set(ext.id, sanitizeExtensionLinkFields({
            ...ext,
            installed: Boolean(inst),
            enabled: Boolean(inst) && enabled,
            installedAt: inst?.installedAt || null,
            sizeBytes: inst?.sizeBytes ?? ext.sizeBytes,
            license: inst?.license || ext.license,
            licenseCode: inst?.licenseCode || ext.licenseCode,
            licenseUrl: inst?.licenseUrl || ext.licenseUrl,
            author: inst?.author || ext.author,
            status: inst ? (enabled ? 'enabled' : 'disabled') : 'available',
        }));
    }

    for (const inst of Object.values(installedMap)) {
        if (!inst || typeof inst !== 'object' || !inst.id || byKey.has(inst.id)) continue;
        byKey.set(inst.id, sanitizeExtensionLinkFields({
            ...inst,
            tags: Array.isArray(inst.tags) ? [...inst.tags] : [],
            requiredHooks: Array.isArray(inst.requiredHooks) ? [...inst.requiredHooks] : [],
            installed: true,
            enabled: Boolean(inst.enabled),
            status: inst.enabled ? 'enabled' : 'disabled',
        }));
    }

    const allItems = [...byKey.values()];
    const categoryCounts = new Map();
    for (const item of allItems) {
        const seen = new Set();
        for (const raw of [item.category, ...(item.tags || [])]) {
            const cat = normalizeExtensionCategory(raw);
            if (!cat || seen.has(cat)) continue;
            seen.add(cat);
            categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
        }
    }

    const normCategory = normalizeExtensionCategory(categoryFilter);
    const normStatus = String(statusFilter || 'all').trim().toLowerCase();
    const q = String(searchQuery || '').trim().toLowerCase();

    const filtered = allItems.filter((item) => {
        if (normCategory !== 'all') {
            if (normCategory === 'installed') {
                if (!item.installed) return false;
            } else if (normCategory === 'enabled') {
                if (!item.enabled) return false;
            } else {
                const cats = [item.category, ...(item.tags || [])].map((c) => normalizeExtensionCategory(c));
                if (!cats.includes(normCategory)) return false;
            }
        }
        if (normStatus !== 'all') {
            if (normStatus === 'installed') {
                if (!item.installed) return false;
            } else if (normStatus === 'available') {
                if (item.installed) return false;
            } else if (item.status !== normStatus) {
                return false;
            }
        }
        if (q) {
            const hay = `${item.name} ${item.id} ${item.summary} ${item.description} ${item.author} ${item.license} ${item.category} ${(item.tags || []).join(' ')} ${(item.requiredHooks || []).join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    const counts = {
        total: allItems.length,
        filtered: filtered.length,
        installedCount: allItems.filter((x) => x.installed).length,
        enabledCount: allItems.filter((x) => x.enabled).length,
        availableCount: allItems.filter((x) => !x.installed).length,
        installedBytes: allItems
            .filter((x) => x.installed && Number.isFinite(x.sizeBytes))
            .reduce((sum, x) => sum + x.sizeBytes, 0),
    };

    const categories = [...categoryCounts.entries()]
        .map(([id, count]) => ({ id, label: id.split(/[-_:]+/).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' '), count }))
        .sort((a, b) => a.label.localeCompare(b.label));

    return { items: filtered, allItems, categories, counts };
}

/** Build Markdown attribution credits for installed extensions/components. */
export function formatExtensionAttributionMarkdown(items = []) {
    const unique = new Map();
    for (const item of items || []) {
        if (!item || !item.name || !item.id) continue;
        if (!unique.has(item.id)) unique.set(item.id, item);
    }
    if (unique.size === 0) return 'No extension attributions recorded.';
    return [...unique.values()].map((item) => {
        const lic = item.license || 'Unknown license';
        const ver = item.version ? ` v${item.version}` : '';
        const author = item.author ? ` by **${item.author}**` : '';
        const repo = item.repoUrl ? ` — ${item.repoUrl}` : '';
        const state = item.enabled ? 'Enabled' : 'Disabled';
        return `- **${item.name}**${ver}${author} [${lic}] (${state})${repo}`;
    }).join('\n');
}

/** Status-code hints appended after any parsed server error detail. */
const EXTENSION_ENDPOINT_HINTS = {
    400: 'The request was rejected by SillyTavern.',
    403: 'Permission denied. Global extensions require a SillyTavern administrator.',
    404: 'The endpoint or extension folder is unavailable.',
    409: 'The extension folder already exists.',
};

/** Actionable guidance when an installed folder can never be git-updated (not a git repo / no main). */
const NON_GIT_REPO_GUIDANCE = 'Remove the extension, then Install it once to re-clone it from the main branch.';

function truncateErrorDetail(raw, max = 240) {
    const clean = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Parse a failed SillyTavern endpoint response into an actionable detail string.
 * Handles JSON bodies (`error`, `message`, or nested `error.message`) and plain
 * text bodies; HTML error pages and unreadable bodies yield '' so callers fall
 * back to their status-code hint.
 */
export async function readExtensionEndpointErrorDetail(response) {
    try {
        if (typeof response?.text !== 'function') return '';
        const raw = String((await response.text()) ?? '');
        const text = raw.trim();
        if (!text) return '';
        try {
            const data = JSON.parse(text);
            if (data && typeof data === 'object') {
                const msg = data.error ?? data.message ?? data.errorMessage;
                if (typeof msg === 'string') return truncateErrorDetail(msg);
                if (msg && typeof msg === 'object' && typeof msg.message === 'string') return truncateErrorDetail(msg.message);
                return '';
            }
            return '';
        } catch {
            // Not JSON — treat as plain text below.
        }
        if (/^\s*<(?:!doctype|html)\b/i.test(text)) return '';
        return truncateErrorDetail(text);
    } catch {
        return '';
    }
}

/** Build an Error carrying the parsed JSON/text server detail plus a status-code hint. */
export async function extensionEndpointError(action, response, fallbackHint = 'Check the SillyTavern server logs for details.') {
    const status = response?.status || 'error';
    const detail = await readExtensionEndpointErrorDetail(response);
    const hint = EXTENSION_ENDPOINT_HINTS[response?.status] || fallbackHint;
    const suffix = detail && hint ? `${detail} ${hint}` : (detail || hint);
    return new Error(`Extension ${action} failed (HTTP ${status}).${suffix ? ` ${suffix}` : ''}`);
}

/** Runtime manager wired to extensionSettings with graceful offline fallback. */
export function createExtensionLibraryManager({
    getSettings = () => ({}),
    saveSettings = () => {},
    fetchImpl = null,
    onChanged = null,
    getRequestHeaders = null,
    installedNames = null,
    isEnabled = () => false,
} = {}) {
    const getFetch = () => fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);

    function config() {
        return ensureExtensionLibrarySettings(getSettings());
    }

    function commitChange() {
        saveSettings?.();
        onChanged?.();
    }

    function setManifestUrl(url) {
        const el = config();
        const resolved = resolveExtensionManifestUrl(url);
        el.manifestUrl = String(url || '').trim() || resolved.manifestUrl;
        commitChange();
        return resolved;
    }

    function resetManifestUrl() {
        const el = config();
        el.manifestUrl = DEFAULT_EXTENSION_MANIFEST_URL;
        commitChange();
        return resolveExtensionManifestUrl(el.manifestUrl);
    }

    function applyBundledFallback(resolved, reason) {
        const el = config();
        const parsed = getBundledExtensionManifest({
            manifestUrl: resolved.manifestUrl,
            baseUrl: resolved.baseUrl,
        });
        parsed.fallback = true;
        parsed.fallbackReason = reason;
        parsed.warnings = [...parsed.warnings, `Bundled catalog fallback: ${reason}`];
        el.cachedManifest = parsed;
        commitChange();
        return parsed;
    }

    async function refreshCatalog({ manifestUrl = null } = {}) {
        const el = config();
        const resolved = resolveExtensionManifestUrl(manifestUrl ?? el.manifestUrl);
        if (manifestUrl !== null) {
            el.manifestUrl = String(manifestUrl || '').trim() || resolved.manifestUrl;
        }
        const fetchFn = getFetch();
        if (!fetchFn) {
            return applyBundledFallback(resolved, 'HTTP fetch API unavailable');
        }

        let res;
        try {
            res = await fetchFn(resolved.manifestUrl, { headers: { Accept: 'application/json' } });
        } catch (err) {
            return applyBundledFallback(resolved, `network unavailable: ${err?.message || err}`);
        }
        if (!res?.ok) {
            return applyBundledFallback(resolved, `HTTP ${res?.status || 'ERR'}`);
        }

        let text;
        try {
            text = await res.text();
        } catch (err) {
            return applyBundledFallback(resolved, `response unreadable: ${err?.message || err}`);
        }

        let parsed;
        try {
            parsed = parseExtensionManifest(text, {
                manifestUrl: resolved.manifestUrl,
                baseUrl: resolved.baseUrl,
            });
        } catch (err) {
            return applyBundledFallback(resolved, `invalid remote manifest: ${err?.message || err}`);
        }
        el.cachedManifest = parsed;
        commitChange();
        return parsed;
    }

    const disk = new Map();
    const reload = new Set();
    const pending = new Set();
    let discovery = null;

    function setDisk(entries) {
        disk.clear();
        for (const entry of entries) {
            const name = typeof entry === 'string' ? entry : entry?.name;
            const type = typeof entry === 'string' ? 'global' : entry?.type;
            if (name?.startsWith?.('third-party/') && ['local', 'global'].includes(type)) {
                if (type === 'local' || !disk.has(name)) disk.set(name, type);
            }
        }
    }

    async function refreshInstalled() {
        if (installedNames !== null) {
            setDisk(typeof installedNames === 'function' ? await installedNames() : installedNames);
            return;
        }
        if (!getRequestHeaders) return;
        discovery ??= Promise.resolve().then(async () => {
            try {
                const response = await getFetch()('/api/extensions/discover', { cache: 'no-store' });
                if (!response.ok) throw new Error();
                const entries = await response.json();
                if (!Array.isArray(entries)) throw new Error();
                setDisk(entries);
            } catch {
                disk.clear();
                throw new Error('Could not check installed extensions in SillyTavern.');
            } finally {
                discovery = null;
            }
        });
        return discovery;
    }

    function getManifest() {
        const el = config();
        return el.cachedManifest || getBundledExtensionManifest({ manifestUrl: el.manifestUrl });
    }

    function getCatalog(filterOpts = {}) {
        const manifest = getManifest();
        const installedExtensions = {};
        for (const entry of manifest.extensions || []) {
            const repo = catalogGitRepo(entry.repoUrl);
            if (!repo || !disk.has(repo.name)) continue;
            installedExtensions[entry.id] = { enabled: !reload.has(repo.name) && isEnabled(repo.name) };
        }
        const result = listExtensionEntries({ manifest, installedExtensions, ...filterOpts });
        for (const item of result.allItems) {
            const repo = catalogGitRepo(item.repoUrl);
            item.canInstall = Boolean(repo);
            item.reloadRequired = Boolean(repo && reload.has(repo.name));
        }
        result.reloadRequired = reload.size > 0;
        return result;
    }

    async function postExtensionAction(requestFetch, requestHeaders, action, body) {
        const headers = new Headers(requestHeaders());
        headers.set('Content-Type', 'application/json');
        return requestFetch(`/api/extensions/${action}`, {
            method: 'POST', headers, redirect: 'error', body: JSON.stringify(body),
        });
    }

    /**
     * Fail-closed guard for main-only updates. SillyTavern's update endpoint ignores
     * any branch and pulls the *current* checkout, so:
     *  1. Ask /api/extensions/version for the checked-out branch.
     *  2. No branch at all (non-git folder) -> advise Remove then Install once.
     *  3. Already on `main` -> proceed.
     *  4. Otherwise switch to local `main`; when local `main` is missing, consult
     *     /api/extensions/branches and switch `origin/main` so SillyTavern creates
     *     a local `main`. Every failure throws, so updates never run off-main.
     */
    async function ensureMainBranch({ requestFetch, requestHeaders, repo, type }) {
        const scope = { extensionName: repo.folder, global: type === 'global' };
        let versionRes;
        try {
            versionRes = await postExtensionAction(requestFetch, requestHeaders, 'version', scope);
        } catch {
            throw new Error('Could not reach SillyTavern to verify the extension branch.');
        }
        if (!versionRes?.ok) {
            throw await extensionEndpointError('branch check', versionRes);
        }
        let version = null;
        if (typeof versionRes.json === 'function') version = await versionRes.json().catch(() => null);
        const currentBranch = String(version?.currentBranchName ?? '').trim();
        if (!currentBranch) {
            throw new Error(
                `Could not update "${repo.folder}" from main: the installed folder is not a Git repository (or no branch is checked out). ${NON_GIT_REPO_GUIDANCE}`,
            );
        }
        if (currentBranch === DEFAULT_EXTENSION_BRANCH) return { branch: currentBranch, switched: false };

        let switchRes;
        try {
            switchRes = await postExtensionAction(requestFetch, requestHeaders, 'switch', {
                ...scope, branch: DEFAULT_EXTENSION_BRANCH,
            });
        } catch {
            throw new Error(`Could not reach SillyTavern while ensuring the ${DEFAULT_EXTENSION_BRANCH} branch.`);
        }
        if (switchRes?.ok) return { branch: DEFAULT_EXTENSION_BRANCH, switched: true };
        if (switchRes?.status !== 404) {
            throw await extensionEndpointError('switch', switchRes, `Could not ensure the ${DEFAULT_EXTENSION_BRANCH} branch.`);
        }

        // Local `main` is missing: consult the branches endpoint, then switch
        // `origin/main` so SillyTavern creates a local `main` from it.
        let branchesRes;
        try {
            branchesRes = await postExtensionAction(requestFetch, requestHeaders, 'branches', scope);
        } catch {
            throw new Error(`Could not reach SillyTavern to list branches while ensuring the ${DEFAULT_EXTENSION_BRANCH} branch.`);
        }
        if (!branchesRes?.ok) {
            throw await extensionEndpointError('branches', branchesRes, `Could not ensure the ${DEFAULT_EXTENSION_BRANCH} branch.`);
        }
        let branches = null;
        if (typeof branchesRes.json === 'function') branches = await branchesRes.json().catch(() => null);
        const list = Array.isArray(branches) ? branches : [];
        const hasLocalMain = list.some((b) => String(b?.name ?? '') === DEFAULT_EXTENSION_BRANCH);
        const hasOriginMain = list.some((b) => String(b?.name ?? '') === `origin/${DEFAULT_EXTENSION_BRANCH}`);
        if (!hasLocalMain && !hasOriginMain) {
            throw new Error(
                `Could not ensure the ${DEFAULT_EXTENSION_BRANCH} branch for "${repo.folder}": no local or remote main branch exists. ${NON_GIT_REPO_GUIDANCE}`,
            );
        }
        const targetBranch = hasLocalMain ? DEFAULT_EXTENSION_BRANCH : `origin/${DEFAULT_EXTENSION_BRANCH}`;
        let finalSwitch;
        try {
            finalSwitch = await postExtensionAction(requestFetch, requestHeaders, 'switch', {
                ...scope, branch: targetBranch,
            });
        } catch {
            throw new Error(`Could not reach SillyTavern while switching "${repo.folder}" to ${targetBranch}.`);
        }
        if (!finalSwitch?.ok) {
            throw await extensionEndpointError('switch', finalSwitch, `Could not ensure the ${DEFAULT_EXTENSION_BRANCH} branch.`);
        }
        return { branch: DEFAULT_EXTENSION_BRANCH, switched: true };
    }

    async function changeCatalogExtension(action, entryOrId, {
        fetchImpl: requestFetch = getFetch(),
        getRequestHeaders: requestHeaders = getRequestHeaders,
    } = {}) {
        const id = typeof entryOrId === 'string' ? entryOrId : entryOrId?.id;
        const entry = getManifest().extensions?.find(item => item.id === id);
        const repo = catalogGitRepo(entry?.repoUrl);
        if (!repo || (typeof entryOrId === 'object' && catalogGitRepo(entryOrId?.repoUrl)?.url !== repo.url)) {
            throw new Error('Select a valid HTTPS Git repository from the loaded catalog.');
        }
        if (!requestFetch || !requestHeaders) throw new Error('SillyTavern extension installer is unavailable.');
        if (pending.has(repo.name)) throw new Error('An extension operation is already in progress.');
        pending.add(repo.name);
        try {
            await refreshInstalled();
            const type = disk.get(repo.name);
            if (action === 'install' && type) return { ok: true, reloadRequired: reload.has(repo.name) };
            if (action !== 'install' && !type) throw new Error('The extension folder is missing in SillyTavern.');
            const scope = { extensionName: repo.folder, global: type === 'global' };
            let ensured = null;
            if (action === 'update') {
                ensured = await ensureMainBranch({ requestFetch, requestHeaders, repo, type });
            }
            // Install clones the catalog's pinned branch; update ignores branch and
            // pulls the current checkout, which ensureMainBranch has already landed on main.
            const body = action === 'install'
                ? { url: repo.url, global: true, branch: normalizeExtensionBranch(entry?.branch) }
                : scope;
            let response;
            try {
                response = await postExtensionAction(requestFetch, requestHeaders, action, body);
            } catch {
                throw new Error(`Could not reach SillyTavern to ${action} the extension.`);
            }
            if (!response?.ok) {
                throw await extensionEndpointError(action, response);
            }
            if (action === 'update' && typeof response.json === 'function') {
                const result = await response.json().catch(() => null);
                if (result?.isUpToDate === true) {
                    // A branch switch already changed files on disk even when main is current.
                    if (ensured?.switched) reload.add(repo.name);
                    return { ok: true, alreadyUpToDate: true, reloadRequired: reload.has(repo.name) };
                }
            }
            if (action === 'delete') {
                disk.delete(repo.name);
            } else if (action === 'install') {
                disk.set(repo.name, 'global');
            }
            reload.add(repo.name);
            return { ok: true, reloadRequired: true };
        } finally {
            pending.delete(repo.name);
        }
    }

    function getAttributionCredits() {
        return formatExtensionAttributionMarkdown(getCatalog().allItems.filter(item => item.installed));
    }

    function getStats() {
        const el = config();
        const cat = getCatalog({ categoryFilter: 'all', statusFilter: 'all' });
        return {
            manifestUrl: el.manifestUrl,
            ...cat.counts,
        };
    }

    return {
        getConfig: config,
        setManifestUrl,
        resetManifestUrl,
        refreshCatalog,
        getCatalog,
        refreshInstalled,
        installCatalogExtension: (entry, options) => changeCatalogExtension('install', entry, options),
        updateCatalogExtension: (entry, options) => changeCatalogExtension('update', entry, options),
        removeCatalogExtension: (entry, options) => changeCatalogExtension('delete', entry, options),
        getAttributionCredits,
        getStats,
    };
}
