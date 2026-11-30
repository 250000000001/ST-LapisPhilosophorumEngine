/**
 * Safe synchronization of LPE / Magnum Opus preset defaults onto the active
 * SillyTavern chat-completion preset.
 *
 * The helpers here never throw at callers: unavailable contexts, mismatched
 * presets, missing optional prompt entries, and persistence failures all
 * resolve to a plain result object so the Control Center can show a bounded
 * status line and re-enable the Update Preset button for a retry.
 */

export const PRESET_SYNC_BUTTON_ID = 'lpe_app_update_preset';
export const PRESET_SYNC_STATUS_ID = 'lpe_app_preset_status';

/** Matches the same preset identities used by promptInjector.js. */
export const LPE_PRESET_NAME_RE = /lapis\s+philosophorum|magnum\s+opus|\blpe\b|vexa/i;

/**
 * Prompt/toggle entries managed by LPE. Identifiers are preferred because the
 * shipped preset contains bullet-prefixed display names; the name patterns are
 * a fallback for imported or lightly edited copies of Magnum Opus.
 *
 * `enabled` is the default from Presets/Magnum Opus.json. When that file can be
 * fetched, its actual enabled states override these defaults.
 */
export const LPE_PRESET_TOGGLE_SPECS = Object.freeze([
    // LPE runtime toggles
    { key: 'three-choices', identifier: 'lpe-choices', name: /^Three Choices$/i, label: 'Three Choices', enabled: true, settingsKey: 'choicesEnabled' },
    { key: 'story-review', identifier: 'lpe-review', name: /^LPE Story Review$/i, label: 'LPE Story Review', enabled: true },
    { key: 'lightning-review', identifier: 'lpe-lightning', name: /^Lightning Review/i, label: 'Lightning Review', enabled: false },

    // NPC presentation / tracking toggles
    { key: 'dynamic-npc-voice', identifier: '2fb5183a-45a2-48c0-8f89-43170fda5a26', name: /^Dynamic NPC Voice$/i, label: 'Dynamic NPC Voice', enabled: true },
    { key: 'npc-voice', identifier: '01a138a1-2123-700c-b881-867ce28c14a2', name: /^NPC Voice$/i, label: 'NPC Voice', enabled: false },
    { key: 'npc-tracking', identifier: '01a1d1f7-6958-7000-b6d4-d0233d13999e', name: /NPC\s*Tracking Toggle/i, label: 'NPC Tracking Toggle', enabled: false },
    { key: 'realistic-dynamic-npcs', identifier: 'c2ae35b3-48c0-41bd-9c34-60b4b246416c', name: /^Realistic Dynamic NPCs$/i, label: 'Realistic Dynamic NPCs', enabled: true },
    { key: 'realistic-bold-npcs', identifier: '01a138a1-2123-7008-acc7-e4e5b2a59b02', name: /^Realistic Bold NPCs$/i, label: 'Realistic Bold NPCs', enabled: false },

    // Pacing / intimacy / prose craft toggles
    { key: 'pacing-nerf', identifier: '01a1bd0f-d6af-7000-b1b2-73bc78f9e34d', name: /^Gemini Pacing Nerf$/i, label: 'Gemini Pacing Nerf', enabled: true },
    { key: 'story-rhythm', identifier: 'lpe-craft-rhythm', name: /^Story Rhythm$/i, label: 'Story Rhythm', enabled: true },
    { key: 'readable-story', identifier: 'lpe-craft-readable', name: /^Readable Story Writing$/i, label: 'Readable Story Writing', enabled: true },
    { key: 'prose-textures', identifier: 'lpe-craft-textures', name: /^Prose Textures: Lite$/i, label: 'Prose Textures: Lite', enabled: false },
    { key: 'realism-nsfw', identifier: '01a1c259-6668-7000-b8bf-f84080f193b7', name: /\[Gemini\]\s*Realism NSFW\/Jailbreak/i, label: 'Realism NSFW', enabled: true, settingsKey: 'intimacyEnabled' },
    { key: 'freaky-nsfw', identifier: '01a138a1-2123-701e-85b0-514c5e3e6211', name: /^Freaky Mode\/Jailbreak$/i, label: 'Freaky Mode', enabled: false, settingsKey: 'explicitMode' },
    { key: 'kinktionary', identifier: '01a138a1-2123-701f-b632-f648d18023d0', name: /^Kinktionary$/i, label: 'Kinktionary', enabled: false },

    // Aether relationship system
    { key: 'aether-sola', identifier: '01a138a1-2123-7017-99ce-f13573d1d0c4', name: /^Aether Sola$/i, label: 'Aether Sola', enabled: true },
    { key: 'aether-tide', identifier: '01a138a1-2123-7018-ac93-2147ba57b2de', name: /^Aether Tide$/i, label: 'Aether Tide', enabled: true },
    { key: 'aether-matrix', identifier: '01a138a1-2123-7019-a63c-19c9a574f4d3', name: /^Aether Matrix$/i, label: 'Aether Matrix', enabled: true },
    { key: 'aether-dam', identifier: '01a138a1-2123-701a-82d3-523337b378a9', name: /^Aether Dam$/i, label: 'Aether Dam', enabled: true },

    // Model patch group (exactly one is expected to be enabled)
    { key: 'model-patch-gemini', identifier: 'lpe-patch-gemini', name: /^Model Patch: Gemini/i, label: 'Model Patch: Gemini', enabled: true, modelPatch: 'gemini' },
    { key: 'model-patch-glm', identifier: 'lpe-patch-glm', name: /^Model Patch: GLM/i, label: 'Model Patch: GLM', enabled: false, modelPatch: 'glm' },
    { key: 'model-patch-deepseek', identifier: 'lpe-patch-deepseek', name: /^Model Patch: DeepSeek/i, label: 'Model Patch: DeepSeek', enabled: false, modelPatch: 'deepseek' },
    { key: 'model-patch-kimi-qwen', identifier: 'lpe-patch-kimi-qwen', name: /^Model Patch: Kimi/i, label: 'Model Patch: Kimi / Qwen', enabled: false, modelPatch: 'kimi-qwen' },
    { key: 'model-patch-flash', identifier: 'lpe-patch-flash', name: /^Model Patch: Flash/i, label: 'Model Patch: Flash Tier', enabled: false, modelPatch: 'flash' },
]);

const MODEL_PATCH_ALIASES = Object.freeze({
    gemini: 'gemini',
    glm: 'glm',
    deepseek: 'deepseek',
    'kimi/qwen': 'kimi-qwen',
    'kimi-qwen': 'kimi-qwen',
    kimi: 'kimi-qwen',
    qwen: 'kimi-qwen',
    flash: 'flash',
    'flash tier': 'flash',
});

function normalizePresetName(name) {
    return String(name || '')
        .replace(/^[^\p{L}\p{N}[]+/u, '')
        .trim()
        .toLowerCase();
}

function safeCall(fn, fallback = undefined) {
    try {
        return typeof fn === 'function' ? fn() : fallback;
    } catch {
        return fallback;
    }
}

export function isLpeCompatiblePresetName(name) {
    return LPE_PRESET_NAME_RE.test(String(name || ''));
}

function selectedModelPatchKey(settings) {
    const raw = String(settings?.presetModelPatch || settings?.modelPatch || '').trim().toLowerCase();
    if (!raw || raw === 'auto' || raw === 'off' || raw === 'none') return '';
    return MODEL_PATCH_ALIASES[raw] || '';
}

function desiredEnabled(spec, settings, presetDefaultLookup) {
    if (spec.settingsKey && settings && settings[spec.settingsKey] !== undefined) {
        return settings[spec.settingsKey] !== false;
    }

    if (spec.modelPatch) {
        const wanted = selectedModelPatchKey(settings);
        if (wanted) return spec.modelPatch === wanted;
    }

    if (presetDefaultLookup) {
        const byId = spec.identifier ? presetDefaultLookup.get(`id:${spec.identifier}`) : undefined;
        const byName = spec.name instanceof RegExp ? undefined : presetDefaultLookup.get(`name:${normalizePresetName(spec.name)}`);
        if (byId !== undefined) return byId;
        if (byName !== undefined) return byName;
    }

    return spec.enabled;
}

function findSpecPrompt(prompts, spec) {
    if (!Array.isArray(prompts)) return null;
    if (spec.identifier) {
        const byId = prompts.find((p) => p && String(p.identifier || '') === spec.identifier);
        if (byId) return byId;
    }
    if (spec.name instanceof RegExp) {
        return prompts.find((p) => p && spec.name.test(String(p.name || ''))) || null;
    }
    const wanted = normalizePresetName(spec.name);
    return prompts.find((p) => p && normalizePresetName(p.name) === wanted) || null;
}

/**
 * Build an identifier/name lookup from a bundled preset JSON object.
 * @param {object|Array|null} presetDefaults
 * @returns {Map<string, boolean>|null}
 */
export function buildPresetDefaultLookup(presetDefaults) {
    const prompts = Array.isArray(presetDefaults)
        ? presetDefaults
        : (Array.isArray(presetDefaults?.prompts) ? presetDefaults.prompts : null);
    if (!prompts) return null;
    const lookup = new Map();
    for (const p of prompts) {
        if (!p || typeof p !== 'object') continue;
        const enabled = p.enabled === true;
        if (p.identifier) lookup.set(`id:${p.identifier}`, enabled);
        if (p.name) lookup.set(`name:${normalizePresetName(p.name)}`, enabled);
    }
    return lookup;
}

/**
 * Resolve the active chat-completion preset without assuming a specific ST
 * version. Context `chatCompletionSettings` is the live oai_settings object;
 * `getPresetManager('openai')` supplies the selected name and save hook.
 */
export function resolveActiveChatPreset(ctx) {
    const safeCtx = ctx && typeof ctx === 'object' ? ctx : {};
    let manager = safeCtx.presetManager || null;
    if (!manager) {
        manager = safeCall(() => safeCtx.getPresetManager?.('openai')) ||
            safeCall(() => safeCtx.getPresetManager?.()) ||
            null;
    }

    const container = safeCtx.chatCompletionSettings || safeCtx.oai_settings || safeCtx.openaiSettings || null;
    let name = String(safeCall(() => manager?.getSelectedPresetName?.(), '') || '').trim();
    if (!name && container) {
        name = String(container.preset_settings_openai || container.preset_name || container.name || '').trim();
    }
    if (!name && typeof document !== 'undefined') {
        name = String(safeCall(() => {
            const sel = document.getElementById('settings_preset_openai');
            return sel?.selectedIndex >= 0 ? sel.options[sel.selectedIndex]?.text : '';
        }, '') || '').trim();
    }

    let prompts = Array.isArray(container?.prompts) ? container.prompts : null;
    let source = prompts ? 'chatCompletionSettings' : '';
    if (!prompts) {
        const settings = safeCall(() => manager?.getPresetSettings?.(name)) ||
            safeCall(() => manager?.getPreset?.(name)) ||
            safeCall(() => manager?.getCompletionPresetByName?.(name));
        if (settings && Array.isArray(settings.prompts)) {
            prompts = settings.prompts;
            source = 'presetManager';
        }
    }

    const promptOrder = container?.prompt_order || null;
    return {
        name,
        manager,
        container: container || null,
        prompts,
        promptOrder,
        source,
        available: Boolean(prompts && prompts.length),
    };
}

function updatePromptOrderFlags(promptOrder, changedIdentifiers) {
    if (!promptOrder || !changedIdentifiers.size) return 0;
    let count = 0;
    const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) visit(item);
            return;
        }
        const id = String(node.identifier || '');
        if (id && changedIdentifiers.has(id) && typeof node.enabled === 'boolean') {
            const want = changedIdentifiers.get(id);
            if (node.enabled !== want) {
                node.enabled = want;
                count++;
            }
        }
        for (const key of Object.keys(node)) {
            if (key !== 'identifier' && typeof node[key] === 'object') visit(node[key]);
        }
    };
    visit(promptOrder);
    return count;
}

/**
 * Apply LPE defaults to a prompt array. Returns a detailed, serializable result.
 * Missing optional entries are recorded but never throw.
 */
export function applyPresetToggleDefaults(prompts, settings = {}, {
    specs = LPE_PRESET_TOGGLE_SPECS,
    presetDefaults = null,
    promptOrder = null,
} = {}) {
    if (!Array.isArray(prompts)) {
        return { changed: [], unchanged: [], missing: [], matched: [], orderChanged: 0 };
    }
    const lookup = buildPresetDefaultLookup(presetDefaults);
    const changed = [];
    const unchanged = [];
    const missing = [];
    const matched = [];
    const changedIdentifiers = new Map();

    for (const spec of specs) {
        const entry = findSpecPrompt(prompts, spec);
        if (!entry) {
            missing.push({ key: spec.key, label: spec.label });
            continue;
        }
        matched.push({ key: spec.key, label: spec.label });
        const next = desiredEnabled(spec, settings, lookup);
        const prev = entry.enabled === true;
        if (prev !== next) {
            entry.enabled = next;
            changed.push({ key: spec.key, label: spec.label, from: prev, to: next });
            if (entry.identifier) changedIdentifiers.set(String(entry.identifier), next);
        } else {
            unchanged.push({ key: spec.key, label: spec.label, enabled: prev });
        }
    }

    const orderChanged = updatePromptOrderFlags(promptOrder, changedIdentifiers);
    return { changed, unchanged, missing, matched, orderChanged };
}

function formatClock(timestamp) {
    try {
        return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
        return '';
    }
}

/** Build a short, bounded status line for the Control Center header. */
export function formatPresetSyncStatus(result) {
    if (!result || typeof result !== 'object') return 'Preset sync idle.';
    const clock = formatClock(result.timestamp);
    const suffix = clock ? ` · ${clock}` : '';
    if (result.code === 'busy') return `Updating…${suffix}`;
    if (result.ok) {
        const count = result.changed?.length || 0;
        const verb = count === 1 ? 'toggle' : 'toggles';
        const missing = result.missing?.length || 0;
        const name = result.name ? ` · ${result.name}` : '';
        const miss = missing ? ` · ${missing} optional ${missing === 1 ? 'entry' : 'entries'} not found` : '';
        const warning = result.warning ? ` · ${result.warning}` : '';
        const base = count
            ? `Preset updated${name} · ${count} ${verb} synced${miss}${warning}${suffix}`
            : `Preset already up to date${name}${miss}${warning}${suffix}`;
        return base.slice(0, 320);
    }
    const prefix = result.code === 'mismatch' || result.code === 'no-preset' || result.code === 'no-entries'
        ? 'Preset not updated'
        : 'Preset update failed';
    return `${prefix} · ${result.message || 'Unknown error.'}${suffix}`.slice(0, 320);
}

/**
 * Apply LPE preset/toggle defaults to the active ST chat-completion preset.
 * Never throws; all failures return `{ ok: false, code, message, timestamp }`.
 */
export async function syncActiveChatPreset({
    getContextSafe,
    saveSettings,
    settings = {},
    presetDefaults = null,
    persist = true,
    now = () => new Date(),
} = {}) {
    const timestamp = (() => {
        try {
            const value = now();
            return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
        } catch {
            return new Date().toISOString();
        }
    })();

    try {
        const ctx = typeof getContextSafe === 'function' ? (getContextSafe() || {}) : (getContextSafe || {});
        const active = resolveActiveChatPreset(ctx);
        if (!active.available) {
            return {
                ok: false,
                code: 'no-preset',
                name: active.name || '',
                timestamp,
                changed: [],
                missing: [],
                message: 'No chat-completion preset with prompt entries is active. Open AI Response Configuration, select Magnum Opus, then retry.',
            };
        }

        const nameMatches = isLpeCompatiblePresetName(active.name);
        const nameMatchedSpecs = LPE_PRESET_TOGGLE_SPECS.filter((spec) => findSpecPrompt(active.prompts, spec));
        if (!nameMatches && nameMatchedSpecs.length === 0) {
            return {
                ok: false,
                code: 'mismatch',
                name: active.name || '',
                timestamp,
                changed: [],
                missing: [],
                message: `Active preset “${active.name || 'unknown'}” is not Magnum Opus/LPE and exposes none of LPE's managed prompt toggles. Nothing was changed.`,
            };
        }

        const applied = applyPresetToggleDefaults(active.prompts, settings, {
            presetDefaults,
            promptOrder: active.promptOrder,
        });

        if (applied.matched.length === 0) {
            return {
                ok: false,
                code: 'no-entries',
                name: active.name || '',
                timestamp,
                changed: [],
                missing: applied.missing,
                message: `Preset “${active.name || 'active'}” is active, but none of LPE's managed prompt/toggle entries were found. Nothing was changed.`,
            };
        }

        let saved = false;
        let warning = '';
        try {
            if (typeof saveSettings === 'function') saveSettings();
            else ctx.saveSettingsDebounced?.();
        } catch {
            warning = 'settings save unavailable';
        }

        if (persist && active.manager && typeof active.manager.savePreset === 'function' && active.name) {
            try {
                await active.manager.savePreset(active.name);
                saved = true;
            } catch {
                warning = warning ? `${warning}; preset file save failed` : 'preset file save failed';
            }
        }

        return {
            ok: true,
            code: applied.changed.length ? 'updated' : 'unchanged',
            name: active.name || '',
            timestamp,
            changed: applied.changed,
            unchanged: applied.unchanged,
            missing: applied.missing,
            orderChanged: applied.orderChanged,
            saved,
            warning,
            message: applied.changed.length
                ? `Synced ${applied.changed.length} LPE preset toggle${applied.changed.length === 1 ? '' : 's'}.`
                : 'Active preset already matches LPE defaults.',
        };
    } catch (error) {
        return {
            ok: false,
            code: 'error',
            name: '',
            timestamp,
            changed: [],
            missing: [],
            message: String(error?.message || error || 'Unknown preset sync error.'),
        };
    }
}

/**
 * Fetch the checked-in Magnum Opus preset so real enabled states can override
 * the compact fallback specs above. Returns null when fetch/file access fails.
 */
export async function loadBundledMagnumOpusPreset(fetchImpl = globalThis.fetch) {
    if (typeof fetchImpl !== 'function') return null;
    try {
        const url = new URL('../Presets/Magnum%20Opus.json', import.meta.url);
        const response = await fetchImpl(url, { cache: 'no-cache' });
        if (!response || response.ok === false) return null;
        return await response.json();
    } catch {
        return null;
    }
}
