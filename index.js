/**
 * Lapis Philosophorum Engine (LPE) — Main SillyTavern Extension Entrypoint.
 *
 * Coordinates:
 *  - Swipe-safe journaled state store in chat_metadata.lpe_state (migrating legacy vexa_state)
 *  - Non-destructive prompt injection & history stripping on CHAT_COMPLETION_PROMPT_READY
 *  - Send guard on GENERATION_STARTED (waits up to 30s if worker still processing last turn)
 *  - Post-reply worker execution ("LPE Clerk") coordinated with built-in or standalone Refusal Auto-Retry
 *  - Native themed JS HUD + WebGL/PolyCSS/SVG Atlas map + Inline Editor + Settings UI
 */

import {
    extractStoryProse,
    parseTimeHeader,
    extractProseColors,
    extractLpeTail,
    stripGfxBlocks,
    resolveLpeFont,
    normalizeNameKey,
    isPlayerPersonaName,
    emptyState,
    cloneState,
} from './src/schema.js';
import { installV2 } from './src/v2/sillyTavern.js';
import { createCutoverController, createCutoverStoreView, createCutoverWidgetHost, shouldRunLegacyEjs, clerkStoryCommands, storyProjection } from './src/v2/cutover.js';
import { parseInternalStates, serializeInternalStates } from './src/parser.js';
import { parseWorkerDelta, applyDelta, approveTrackerProposal, dismissTrackerProposal } from './src/reducer.js';
import {
    createLpeStateStore,
    migrateLegacyExtensionSettings,
    getMessageStamp,
} from './src/store.js';
import { buildWorkerMessages } from './src/workerPrompt.js';
import { createWorkerClient, isWorkerRefusal, extractErrorMessage } from './src/workerClient.js';
import { transformPromptMessages, evaluatePromptMessagesEjs } from './src/promptInjector.js';
import {
    hasEjsTags,
    shouldYieldEjs,
    buildReadOnlyLpeSnapshot,
    evaluateEjs,
    substituteLpeMacros,
    tryParseInitVarsFromEntries,
} from './src/ejsEngine.js';
import { createCardBridgeHost } from './src/cardBridge.js';
import {
    installHljsGuard,
    uninstallHljsGuard,
    createCardRenderer,
    isFrontendHtmlBlock,
    shouldYieldRenderer,
    utf8ByteLength,
    extractScreenTitle,
    extractCleanCodeText,
    isLpeNativeFrontendHtml,
    extractUnfencedFrontendHtml,
} from './src/cardRenderer.js';
import {
    extractChoices,
    parseChoiceCommand,
    resolveChoiceAction,
    mergeChoiceIntoDraft,
    renderChoicesHtml,
} from './src/choices.js';
import { refreshAllHudCards, alignAllHudThemes } from './src/hud.js';
import { openStateEditorModal } from './src/editor.js';
import { injectSettingsUI, syncSettingsUI } from './src/settingsUi.js';
import { createLpeAppPopup, mapHudTabToAppTab } from './src/appPopup.js';
import { syncActiveChatPreset, loadBundledMagnumOpusPreset } from './src/presetSync.js';
import { DEFAULT_END_MARKER } from './src/retryDetector.js';
import { createLpeRetryRuntime } from './src/retryRuntime.js';
import {
    DEFAULT_LIBRARY_MANIFEST_URL,
    createModelLibraryManager,
    syncInstalledExternalShapes,
} from './src/modelLibrary.js';
import {
    DEFAULT_EXTENSION_MANIFEST_URL,
    createExtensionLibraryManager,
} from './src/extensionLibrary.js';
import {
    getContextSafe,
    saveSettingsDebounced,
    saveMetadataDebounced,
    saveChatDebounced,
    getCurrentPresetName,
    getActiveCharacterCardHint,
    getActiveUserName,
} from './src/st.js';

const MODULE_NAME = 'lapis_philosophorum_engine';
const LEGACY_MODULE_NAME = 'vexa_state_engine';
const DISPLAY_TITLE = 'Lapis Philosophorum Engine (LPE)';
const LOG_PREFIX = '[LPE]';

const DEFAULT_RETRY_SETTINGS = Object.freeze({
    enabled: true,
    showNonStreamContinue: true,
    requireEndMarker: true,
    formatMode: 'auto',
    endMarker: DEFAULT_END_MARKER,
    maxIncompleteRetries: 3,
    maxRefusalRetries: 0,
    retryDelayMs: 300,
    showStatusToasts: true,
    useModalPopup: true,
    customPatterns: '',
});

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    forceActive: false,
    scoped: true,
    workerTransport: 'direct', // 'direct' | 'profile'
    workerBaseUrl: '',
    workerApiKey: '',
    workerModel: '',
    workerProfileId: '',
    workerMode: 'combined', // 'combined' | 'split'
    workerMaxTokens: 8192,
    workerTemperature: 0.25,
    hudTheme: 'Magnum Opus',
    hudStyle: 'Afterglow',
    readingFont: 'lora',
    atlasViewMode: 'webgl',
    defaultBodyType: 'male',
    showLauncherButton: true,
    hudDefaultCollapsed: true,
    showInlineChanges: true,
    spatialGrounding: true,
    choicesEnabled: true,
    choicesAppend: true,
    pinNotebookRules: true,
    enforceMatrixStepCap: true,
    allowTrackerProposals: true,
    autoAcceptTrackerProposals: false,
    v2RuntimeEnabled: true,
    v2EnableMvu: false,
    legacyEjsOptIn: false,
    ejsEnabled: true,
    ejsEvalWorldInfo: true,
    ejsEvalPrompts: true,
    ejsAutoYield: true,
    rendererEnabled: true,
    rendererUseBlobUrl: true,
    rendererDepth: 2,
    rendererCollapseCode: 'frontend',
    rendererSkipHljs: true,
    rendererMaxHtmlKb: 2048,
    rendererAllowExternalResources: false,
    rendererAllowAutoSend: true,
    rendererAutoYield: true,
    modelLibrary: Object.freeze({
        manifestUrl: DEFAULT_LIBRARY_MANIFEST_URL,
        defaultCollection: 'default',
        cardCollections: Object.freeze({}),
        installed: Object.freeze({}),
        cachedManifest: null,
    }),
    extensionLibrary: Object.freeze({
        manifestUrl: DEFAULT_EXTENSION_MANIFEST_URL,
        cachedManifest: null,
        installed: Object.freeze({}),
    }),
    retry: DEFAULT_RETRY_SETTINGS,
});

function getSettings() {
    const ctx = getContextSafe();
    if (!ctx.extensionSettings) {
        return { ...DEFAULT_SETTINGS, retry: { ...DEFAULT_RETRY_SETTINGS } };
    }
    return migrateLegacyExtensionSettings(ctx.extensionSettings, DEFAULT_SETTINGS, DEFAULT_RETRY_SETTINGS, {
        moduleName: MODULE_NAME,
        legacyModuleName: LEGACY_MODULE_NAME,
    });
}

function saveSettings() {
    saveSettingsDebounced();
}

function hashText(s) {
    const t = String(s || '');
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + ':' + t.length;
}

function recentStoryText(chat, count = 3) {
    const parts = [];
    for (let i = (chat?.length || 0) - 1; i >= 0 && parts.length < count; i--) {
        const m = chat[i];
        if (!m) continue;
        parts.push(extractStoryProse(String(m.mes || '')));
    }
    return parts.join('\n');
}

function applyReadingFont(settings) {
    if (typeof document === 'undefined' || !document.documentElement?.style?.setProperty) return;
    const font = resolveLpeFont(settings?.readingFont);
    document.documentElement.style.setProperty('--lpe-reading-font', font.stack);
    document.documentElement.style.setProperty('--lpe-reading-line-height', font.lineHeight);
}

function buildExchangeAndEarlier(chat, index, replyText) {
    let start = index;
    while (start - 1 >= 0 && chat[start - 1] && chat[start - 1].is_user) start--;
    const activeUser = getActiveUserName() || 'User';
    const formatSpeaker = (msg, fallbackAi = 'Storyteller') => {
        const rawName = String(msg?.name || '').trim();
        if (msg?.is_user) return `[USER / PLAYER: ${rawName || activeUser}]`;
        return `[ASSISTANT / STORYTELLER: ${rawName || fallbackAi}]`;
    };
    const userMsgs = chat.slice(start, index).filter((m) => m && m.is_user)
        .map((m) => `${formatSpeaker(m)}: ${extractStoryProse(m.mes || '')}`);
    const aiName = String(chat[index]?.name || 'Storyteller').trim() || 'Storyteller';
    const exchange = [...userMsgs, `[ASSISTANT / STORYTELLER: ${aiName}]: ${extractStoryProse(replyText)}`].join('\n\n');

    const earlier = chat.slice(Math.max(0, start - 3), start)
        .filter(Boolean)
        .map((m) => `${formatSpeaker(m, aiName)}: ${extractStoryProse(m.mes || '')}`)
        .join('\n\n');
    return { exchange, earlier };
}

function showSendWaitingBanner(onStop) {
    $('#lpe_wait_banner').remove();
    const $form = $('#send_form');
    if (!$form.length) return false;
    const $banner = $(`
        <div id="lpe_wait_banner">
            <span><i class="fa-solid fa-spinner fa-spin"></i> LPE Clerk is finishing last turn's state update...</span>
            <button type="button" class="menu_button" id="lpe_wait_stop_btn">Skip &amp; Send Now</button>
        </div>
    `);
    $banner.find('#lpe_wait_stop_btn').on('click', () => onStop?.());
    $form.prepend($banner);
    return true;
}

function hideSendWaitingBanner() {
    $('#lpe_wait_banner').remove();
}

jQuery(() => {
    const ctx0 = getContextSafe();
    const { eventSource, event_types } = ctx0;
    if (!eventSource || !event_types) {
        console.error(`${LOG_PREFIX} SillyTavern eventSource unavailable.`);
        return;
    }

    const store = createLpeStateStore({
        adapter: {
            getChat: () => getContextSafe().chat || [],
            getMeta: () => {
                const c = getContextSafe();
                if (!c || !c.chatId) return null;
                return c.chatMetadata || null;
            },
            saveMeta: saveMetadataDebounced,
            saveChat: saveChatDebounced,
            applyContext: () => {
                const st = getSettings();
                return {
                    pinNotebookRules: st.pinNotebookRules !== false,
                    enforceMatrixStepCap: st.enforceMatrixStepCap !== false,
                    userName: getActiveUserName(),
                };
            },
        },
    });

    let workerStatus = { busy: false, runningLabel: null, waiting: 0 };
    let refreshTimer = null;
    let rendererTimer = null;
    let cutover;
    const activeStore = createCutoverStoreView({
        get cutover() { return cutover; },
        get v2Api() { return window.__lpeV2Api; },
        fallbackStore: store, getContext: getContextSafe, emptyState,
    });
    let liveWidgetHost;
    let legacyRendererActive = false;
    let chatEpoch = 0;
    let lastWiEntries = [];
    let appPopup = null;
    syncInstalledExternalShapes(getSettings().modelLibrary?.installed);
    const modelLibraryManager = createModelLibraryManager({
        getSettings,
        saveSettings,
        getContextSafe,
        store,
        onChanged: () => {
            syncSettingsUI(getSettings());
            appPopup?.refresh?.();
        },
    });
    let tavernExtensions;
    import('/scripts/extensions.js').then(module => {
        tavernExtensions = module;
        appPopup?.refresh?.();
    }).catch(() => {});
    const extensionLibraryManager = createExtensionLibraryManager({
        getSettings,
        saveSettings,
        getRequestHeaders: () => SillyTavern.getContext().getRequestHeaders(),
        isEnabled: name => Boolean(tavernExtensions?.extensionNames.includes(name)
            && !tavernExtensions.extension_settings.disabledExtensions.includes(name)),
        onChanged: () => {
            syncSettingsUI(getSettings());
            appPopup?.refresh?.();
        },
    });

    function fillChatComposer(text) {
        const ta = document.getElementById('send_textarea');
        if (!ta) return false;
        ta.value = String(text || '');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        ta.focus?.();
        return true;
    }

    function clickChatSend() {
        const btn = document.getElementById('send_but');
        if (!btn) return false;
        btn.click();
        return true;
    }

    function toast(level, text) {
        const fn = window.toastr?.[level] || window.toastr?.info;
        fn?.(text, DISPLAY_TITLE);
    }

    function choicesForMessage(mesId) {
        const chat = getContextSafe().chat || [];
        const msg = Number.isFinite(mesId) ? chat[mesId] : null;
        return extractChoices(String(msg?.mes || '')).choices;
    }

    function findLastChoices() {
        const chat = getContextSafe().chat || [];
        for (let i = chat.length - 1; i >= 0; i--) {
            if (!chat[i] || chat[i].is_user) continue;
            const choices = extractChoices(String(chat[i].mes || '')).choices;
            if (choices.length) return { mesId: i, choices };
        }
        return null;
    }

    function applyChoice(index, action = 'fill', mesId = null) {
        const settings = getSettings();
        if (!settings.enabled || settings.choicesEnabled === false) return false;
        const choices = Number.isFinite(mesId) ? choicesForMessage(mesId) : (findLastChoices()?.choices || []);
        const resolved = resolveChoiceAction(index, choices, action);
        if (!resolved.ok) {
            toast('warning', resolved.error === 'choice-out-of-range'
                ? 'That choice is no longer available.'
                : 'No usable choice found in the last reply.');
            return false;
        }
        const ta = document.getElementById('send_textarea');
        const draft = ta ? String(ta.value || '') : '';
        const nextText = mergeChoiceIntoDraft(draft, resolved.text, {
            append: settings.choicesAppend !== false,
        });
        if (!fillChatComposer(nextText)) return false;
        if (resolved.action === 'send') {
            setTimeout(() => clickChatSend(), 30);
        }
        return true;
    }

    function runChoiceInput(raw, fallbackAction = 'fill') {
        const found = findLastChoices();
        if (!found) {
            toast('warning', 'No choices found in the last reply.');
            return '';
        }
        const text = String(raw ?? '').trim();
        let index = -1;
        let action = fallbackAction;
        if (/^[1-9]\d*$/.test(text)) {
            index = Number(text) - 1;
        } else {
            const parsed = parseChoiceCommand(text, found.choices);
            index = parsed.index;
            action = parsed.ok ? parsed.action : fallbackAction;
        }
        const resolved = resolveChoiceAction(index, found.choices, action);
        if (!resolved.ok) {
            toast('warning', 'Usage: /lpe-choice 1-3 (or /lpe-choose 1-3 to send).');
            return '';
        }
        applyChoice(resolved.index, resolved.action, found.mesId);
        return resolved.text;
    }

    function mountChoiceBars() {
        const settings = getSettings();
        const chatRoot = document.getElementById('chat');
        if (!chatRoot) return 0;
        const chat = getContextSafe().chat || [];
        let mounted = 0;
        for (const mesEl of chatRoot.querySelectorAll('.mes')) {
            const mesId = Number(mesEl.getAttribute('mesid'));
            const choices = Number.isFinite(mesId) ? choicesForMessage(mesId) : [];
            const existing = mesEl.querySelector('.lpe-choice-bar');
            if (!settings.enabled || settings.choicesEnabled === false || !choices.length) {
                existing?.remove();
                continue;
            }
            const signature = choices.join('\u0001');
            if (existing && existing.getAttribute('data-lpe-choice-sig') === signature) {
                mounted++;
                continue;
            }
            existing?.remove();
            const host = mesEl.querySelector('.mes_text');
            if (!host) continue;
            const holder = document.createElement('div');
            holder.innerHTML = renderChoicesHtml(choices, { messageId: mesId });
            const bar = holder.firstElementChild;
            if (!bar) continue;
            bar.setAttribute('data-lpe-choice-sig', signature);
            host.after(bar);
            mounted++;
        }
        return mounted;
    }

    function installChoiceDelegation() {
        const root = document.getElementById('chat');
        if (!root || root.dataset.lpeChoiceBound === '1') return;
        root.dataset.lpeChoiceBound = '1';
        root.addEventListener('click', (ev) => {
            const btn = ev.target?.closest?.('.lpe-choice-btn, .lpe-choice-send');
            if (!btn) return;
            const mesId = Number(btn.closest('.mes')?.getAttribute('mesid'));
            const index = Number(btn.getAttribute('data-lpe-choice-index'));
            const defaultAction = btn.getAttribute('data-lpe-choice-action') || 'fill';
            const action = (ev.shiftKey || ev.ctrlKey || ev.metaKey) ? 'send' : defaultAction;
            ev.preventDefault();
            applyChoice(index, action, Number.isFinite(mesId) ? mesId : null);
        });
    }

    function registerChoiceCommands() {
        if (window.__lpeChoiceCommandsRegistered) return;
        const ctx = getContextSafe();
        const parser = ctx.SlashCommandParser || window.SlashCommandParser;
        const SlashCommand = ctx.SlashCommand || window.SlashCommand;
        if (!parser?.addCommandObject || !SlashCommand?.fromProps) return;
        window.__lpeChoiceCommandsRegistered = true;
        const build = (name, action, helpString) => SlashCommand.fromProps({
            name,
            helpString,
            returns: 'choice text',
            callback: (_namedArgs, unnamedArgs) => runChoiceInput(unnamedArgs, action),
        });
        try {
            parser.addCommandObject(build('lpe-choice', 'fill', 'Fill the composer with choice N (1-3) from the last reply.'));
            parser.addCommandObject(build('lpe-choose', 'send', 'Send choice N (1-3) from the last reply.'));
        } catch (error) {
            console.warn(`${LOG_PREFIX} Could not register choice slash commands:`, error);
        }
    }

    const getStateForMesId = (mesId) => {
        const chat = getContextSafe().chat || [];
        const msg = Number.isFinite(mesId) ? chat[mesId] : null;
        const { seq } = getMessageStamp(msg);
        return typeof seq === 'number' ? store.getStateAt(seq) : store.getState();
    };

    const cardBridgeHost = createCardBridgeHost({
        getSettings,
        getStateForMessage: getStateForMesId,
        store,
        onFillInput: (text) => {
            fillChatComposer(text);
        },
        canAutoSend: () => {
            const ctx = getContextSafe();
            const sendButton = document.getElementById('send_but');
            return Boolean(
                ctx?.chatId
                && Array.isArray(ctx?.chat)
                && ctx.chat.length > 0
                && sendButton
                && !sendButton.disabled
                && sendButton.getAttribute('aria-disabled') !== 'true'
                && document.body?.dataset?.generating !== 'true'
            );
        },
        onSubmitInput: (text, entry, { autoSend } = {}) => {
            if (autoSend) {
                return fillChatComposer(text) && clickChatSend();
            }
            // Stage inside confirmation bar WITHOUT overwriting user's in-progress composer draft
            return Boolean(cardRenderer?.showConfirmSendBar?.(entry.token, text));
        },
        onToast: (text, level) => {
            const fn = window.toastr?.[level] || window.toastr?.info;
            fn?.(text, DISPLAY_TITLE);
        },
        onVarsUpdated: () => {
            appPopup?.refresh?.();
        },
    });

    const cardRenderer = createCardRenderer({
        getSettings,
        bridgeHost: cardBridgeHost,
        getStateForMesId,
        store,
        onConfirmSend: (text) => {
            fillChatComposer(text);
            clickChatSend();
        },
    });

    installHljsGuard(getSettings);

    let forcedHugeV2Pres = new WeakSet();
    const v2OversizedWraps = new Map();

    function removeV2OversizedWrap(preEl) {
        const rec = v2OversizedWraps.get(preEl);
        if (!rec) return;
        rec.wrapEl?.remove?.();
        preEl?.classList?.remove?.('lpe-code-hidden');
        v2OversizedWraps.delete(preEl);
    }

    function cleanupV2OversizedWraps(keepPres = null) {
        for (const [preEl] of [...v2OversizedWraps]) {
            if (!preEl?.isConnected || (keepPres && !keepPres.has(preEl))) {
                removeV2OversizedWrap(preEl);
            }
        }
    }

    function restoreRawHtmlFallbacks(scopeEl = document) {
        if (!scopeEl?.querySelectorAll) return;
        for (const rawPre of [...scopeEl.querySelectorAll('pre.lpe-raw-html-source')]) {
            rawPre.remove();
        }
        for (const hiddenChild of [...scopeEl.querySelectorAll('[data-lpe-raw-hidden="1"]')]) {
            hiddenChild.removeAttribute('data-lpe-raw-hidden');
            hiddenChild.hidden = false;
        }
    }

    function scheduleRendererRefresh(delay = 80, epoch = chatEpoch) {
        if (rendererTimer) clearTimeout(rendererTimer);
        rendererTimer = setTimeout(() => {
            rendererTimer = null;
            if (epoch !== chatEpoch) return;
            refreshCardSurfaces();
        }, delay);
    }

    function refreshCardSurfaces() {
        if (!cutover?.isActive()) {
            restoreRawHtmlFallbacks();
            cleanupV2OversizedWraps();
            cutover?.refreshWidgets([]);
            legacyRendererActive = true;
            cardRenderer.refreshAll();
            return;
        }
        if (legacyRendererActive) {
            cardRenderer.teardownAll();
            cardBridgeHost.unregisterAll();
            legacyRendererActive = false;
        }
        if (typeof cutover.migrateLegacy === 'function') cutover.migrateLegacy();
        seedEmbeddedCharacterInitVars();
        const settings = getSettings();
        if (!settings.rendererEnabled) {
            restoreRawHtmlFallbacks();
            cleanupV2OversizedWraps();
            cutover.refreshWidgets([]);
            return;
        }
        const yieldToExternal = shouldYieldRenderer(settings);
        const chat = getContextSafe().chat || [];
        const floors = Math.max(0, Number(settings.rendererDepth) || 0);
        const limit = Math.max(64, Number(settings.rendererMaxHtmlKb) || 2048) * 1024;
        const candidates = [];
        const activeOversizedPres = new Set();

        for (const node of document.querySelectorAll('#chat .mes[mesid]')) {
            const index = Number(node.getAttribute('mesid'));
            if (!Number.isSafeInteger(index) || !chat[index] || chat[index].is_user ||
                (floors && index < chat.length - floors)) continue;
            const mesTextEl = node.querySelector('.mes_text');
            if (!mesTextEl) continue;

            const nonSyntheticPres = [...mesTextEl.querySelectorAll('pre')]
                .filter((p) => !p.classList.contains('lpe-raw-html-source'));
            const hasRealFrontendPre = nonSyntheticPres.some((pre) => isFrontendHtmlBlock(extractCleanCodeText(pre)));
            if (!hasRealFrontendPre) {
                const msg = chat[index];
                const rawText = (Array.isArray(msg.swipes) && msg.swipes[msg.swipe_id ?? 0] != null)
                    ? msg.swipes[msg.swipe_id ?? 0]
                    : msg.mes;
                const rawHtml = extractUnfencedFrontendHtml(rawText);
                if (rawHtml) {
                    let rawPre = mesTextEl.querySelector('pre.lpe-raw-html-source');
                    if (!rawPre) {
                        rawPre = document.createElement('pre');
                        rawPre.className = 'lpe-raw-html-source';
                        const codeEl = document.createElement('code');
                        rawPre.appendChild(codeEl);
                        mesTextEl.appendChild(rawPre);
                    }
                    const codeEl = rawPre.querySelector('code') || rawPre;
                    if (codeEl.textContent !== rawHtml) codeEl.textContent = rawHtml;
                    for (const child of [...mesTextEl.children]) {
                        if (child !== rawPre && !child.classList?.contains('lpe-card-frame-wrap') &&
                            !child.hasAttribute('data-lpe-v2-folded') && !child.classList?.contains('lpe-card-confirm-bar')) {
                            const txt = child.textContent || '';
                            if (/<!DOCTYPE\s+html|<html\b|<head\b|<body\b|<style\b|<script\b/i.test(txt)) {
                                child.setAttribute('data-lpe-raw-hidden', '1');
                                child.hidden = true;
                            }
                        }
                    }
                } else {
                    restoreRawHtmlFallbacks(mesTextEl);
                }
            } else {
                restoreRawHtmlFallbacks(mesTextEl);
            }

            const pres = [...mesTextEl.querySelectorAll('pre')];
            let slot = 0;
            for (const pre of pres) {
                const html = extractCleanCodeText(pre);
                if (!html || !isFrontendHtmlBlock(html)) continue;
                if (yieldToExternal && !isLpeNativeFrontendHtml(html)) continue;
                const byteLen = utf8ByteLength(html);
                const isForced = forcedHugeV2Pres.has(pre);
                if (byteLen > limit && !isForced) {
                    activeOversizedPres.add(pre);
                    const existingRec = v2OversizedWraps.get(pre);
                    const sourceOpen = Boolean(existingRec?.sourceOpen);
                    pre.classList.toggle('lpe-code-hidden', !sourceOpen);
                    if (!existingRec || !existingRec.wrapEl?.isConnected || existingRec.byteLen !== byteLen) {
                        removeV2OversizedWrap(pre);
                        const wrap = document.createElement('div');
                        wrap.className = 'lpe-card-frame-wrap is-placeholder lpe-v2-oversized-wrap';
                        const box = document.createElement('div');
                        box.className = 'lpe-card-placeholder';
                        const title = extractScreenTitle(html);
                        const kb = (byteLen / 1024).toFixed(1);
                        const textSpan = document.createElement('span');
                        textSpan.className = 'lpe-card-ph-text';
                        const icon = document.createElement('i');
                        icon.className = 'fa-solid fa-shield-halved';
                        const titleEl = document.createElement('b');
                        titleEl.textContent = title;
                        textSpan.append(icon, ' ', titleEl, ` — Oversized interactive screen (${kb} KB)`);
                        const btns = document.createElement('span');
                        btns.className = 'lpe-card-ph-btns';
                        const loadBtn = document.createElement('button');
                        loadBtn.type = 'button';
                        loadBtn.className = 'lpe-mini-btn lpe-card-load-btn';
                        loadBtn.textContent = 'Load Interactive Interface';
                        loadBtn.addEventListener('click', () => {
                            forcedHugeV2Pres.add(pre);
                            refreshCardSurfaces();
                        });
                        const srcBtn = document.createElement('button');
                        srcBtn.type = 'button';
                        srcBtn.className = 'lpe-mini-btn lpe-card-src-btn';
                        srcBtn.textContent = 'Show Source';
                        srcBtn.addEventListener('click', () => {
                            const rec = v2OversizedWraps.get(pre);
                            if (!rec) return;
                            rec.sourceOpen = !rec.sourceOpen;
                            pre.classList.toggle('lpe-code-hidden', !rec.sourceOpen);
                            srcBtn.textContent = rec.sourceOpen ? 'Hide Source' : 'Show Source';
                        });
                        btns.append(loadBtn, srcBtn);
                        box.append(textSpan, btns);
                        wrap.appendChild(box);
                        pre.after(wrap);
                        v2OversizedWraps.set(pre, { wrapEl: wrap, byteLen, sourceOpen: false });
                    }
                    slot++;
                    continue;
                }
                removeV2OversizedWrap(pre);
                let identity = null;
                try {
                    identity = cutover.resolveIdentity(index);
                } catch {
                    identity = null;
                }
                if (identity) {
                    candidates.push({ identity, html, target: pre, mountId: 'lpe-inline:' + index + ':' + slot, isForced });
                }
                slot++;
            }
        }
        cleanupV2OversizedWraps(activeOversizedPres);
        const forcedCandidates = candidates.filter((c) => c.isForced).slice(-6);
        const normalCandidates = candidates.filter((c) => !c.isForced).slice(-Math.max(0, 6 - forcedCandidates.length));
        cutover.refreshWidgets([...normalCandidates, ...forcedCandidates].map(({ identity, html, target, mountId }) => ({
            identity, html, target, mountId,
        })));
    }

    function cancelScheduledRefreshes() {
        if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
        if (rendererTimer) { clearTimeout(rendererTimer); rendererTimer = null; }
    }

    function scheduleHudRefresh(delay = 60) {
        if (refreshTimer) clearTimeout(refreshTimer);
        if (delay === 0) refreshHud();
        else refreshTimer = setTimeout(refreshHud, delay);

        function refreshHud() {
            refreshTimer = null;
            refreshAllHudCards({
                store: activeStore,
                settings: getSettings(),
                workerStatus,
                onOpenEditor: (mesId, hudTab, charName = null) => {
                    const msg = (getContextSafe().chat || [])[mesId];
                    const { seq } = activeStore.resolveMessageStamp(msg, mesId);
                    if (appPopup) {
                        const target = mapHudTabToAppTab(hudTab);
                        appPopup.open({ tab: target.tab, sub: target.sub, seq, mesId, charName });
                    } else {
                        openStateEditorModal({ store: activeStore, seq, onSaved: () => scheduleHudRefresh(10) });
                    }
                },
                onRetryMsg: (mesId) => processReply(mesId, 'manual-reread', { force: true }),
                onStopWorker: () => workerClient.stopAll(),
                onCopyXml: async (xml) => {
                    try {
                        await navigator.clipboard.writeText(xml);
                        window.toastr?.success?.('Copied compiled <internal_states> XML.', DISPLAY_TITLE);
                    } catch {
                        window.toastr?.info?.('Could not access clipboard.', DISPLAY_TITLE);
                    }
                },
                onApproveProposal: (propId) => {
                    if (!propId) return;
                    const nextState = approveTrackerProposal(activeStore.getState(), propId);
                    if (!activeStore.addUserEdit(nextState, { kind: 'snapshot' })) return;
                    window.toastr?.success?.(`Approved custom tracker "${propId}".`, DISPLAY_TITLE);
                    scheduleHudRefresh(10);
                },
                onDismissProposal: (propId) => {
                    if (!propId) return;
                    const nextState = dismissTrackerProposal(activeStore.getState(), propId);
                    if (!activeStore.addUserEdit(nextState, { kind: 'snapshot' })) return;
                    window.toastr?.info?.(`Dismissed tracker proposal "${propId}".`, DISPLAY_TITLE);
                    scheduleHudRefresh(10);
                },
                onToggleEntryDisabled: cutover?.isActive() ? undefined : (mesId, nextDisabled) => {
                    const msg = (getContextSafe().chat || [])[mesId];
                    const { uid } = getMessageStamp(msg);
                    const swipe = typeof msg?.swipe_id === 'number' ? msg.swipe_id : 0;
                    const entry = uid ? store.getEntryFor(uid, swipe) : null;
                    if (!entry?.id) return;
                    store.setDisabled(entry.id, nextDisabled);
                    window.toastr?.info?.(
                        nextDisabled ? 'Reverted this reply’s state changes.' : 'Restored this reply’s state changes.',
                        DISPLAY_TITLE,
                    );
                    scheduleHudRefresh(10);
                },
            });
            cardBridgeHost.broadcastState(store.getState());
            scheduleRendererRefresh(15);
            appPopup?.refresh?.();
        }
    }

    const workerClient = createWorkerClient({
        getSettings,
        getContextSafe,
        onStatusChange: (st) => {
            workerStatus = st;
            appPopup?.syncChrome?.();
            scheduleHudRefresh(30);
        },
    });

    function mergeDeltas(a = {}, b = {}) {
        return { ...a, ...b };
    }

    function requestStoryWorker({ settings, index, replyText, chatId, uid, tail, headerParsed, proseColors, previous }) {
        return workerClient.enqueue(
            { label: `Reading turn`, chatId, uid, blocksSend: true },
            async ({ signal, send }) => {
                // Rebuild prevState when our queued turn actually runs
                const prevState = previous();
                const { exchange, earlier } = buildExchangeAndEarlier(getContextSafe().chat || [], index, replyText);
                const userName = getActiveUserName();
                const isFirstTurn = Number(prevState?.world?.ct || 0) === 0;
                const cardHints = isFirstTurn ? getActiveCharacterCardHint() : '';
                const extraShapes = modelLibraryManager.getActiveCustomShapes();

                if (settings.workerMode === 'split') {
                    const msgs1 = buildWorkerMessages({
                        prevState, exchange, earlier, receipt: tail.receipt, vent: tail.vent,
                        headerParsed, proseColors, cardHints, userName, extraShapes, mode: 'split', part: 'spatial_entity',
                    });
                    const msgs2 = buildWorkerMessages({
                        prevState, exchange, earlier, receipt: tail.receipt, vent: tail.vent,
                        headerParsed, proseColors, cardHints, userName, extraShapes, mode: 'split', part: 'narrative_sim',
                    });
                    const r1 = await send(msgs1);
                    if (signal.aborted) return { aborted: true };
                    const r2 = await send(msgs2);
                    if (signal.aborted) return { aborted: true };
                    return { split: [r1.content, r2.content], meta: [r1, r2] };
                }

                const msgs = buildWorkerMessages({
                    prevState, exchange, earlier, receipt: tail.receipt, vent: tail.vent,
                    headerParsed, proseColors, cardHints, userName, extraShapes, mode: 'combined',
                });
                const res = await send(msgs);
                return { combined: res.content, meta: [res] };
            },
        ).catch((err) => ({ error: extractErrorMessage(err) }));
    }

    async function runLiveClerk({ identity, index, replyText, envelope, previous }) {
        const settings = getSettings();
        const configured = settings.workerTransport === 'profile' ? settings.workerProfileId :
            settings.workerBaseUrl && settings.workerModel;
        if (!configured) return null;
        const before = { ...emptyState(), ...storyProjection(previous) };
        const prose = envelope.visibleText;
        const headerParsed = parseTimeHeader(prose);
        const proseColors = extractProseColors(prose);
        const tail = { vent: envelope.lpeTail?.vent, receipt: Object.fromEntries(
            (envelope.lpeTail?.receipt ?? []).map(({ name, value }) => [name, value])) };
        const result = await requestStoryWorker({ settings, index, replyText, chatId: getContextSafe().chatId,
            uid: identity.messageId, tail, headerParsed, proseColors, previous: () => before });
        if (result?.aborted || result?.error) return { ok: false, code: 'WORKER_FAILED' };
        const answers = result.split ?? [result.combined];
        if (answers.some(answer => isWorkerRefusal(answer))) return { ok: false, code: 'WORKER_REFUSAL' };
        const deltas = answers.map(answer => parseWorkerDelta(answer ?? '').delta);
        if (deltas.some(delta => !delta || !Object.keys(delta).length)) return { ok: false, code: 'WORKER_INVALID' };
        const merged = deltas.reduce((a, b) => mergeDeltas(a, b), {});
        const next = applyDelta(before, merged, { isTurnAdvance: true, headerParsed, proseColors,
            vent: tail.vent, receipt: tail.receipt, userName: getActiveUserName() }).state;
        return clerkStoryCommands(before, next);
    }

    async function runWorkerExtractionForMessage(index, { force = false } = {}) {
        const settings = getSettings();
        if (!settings.enabled) return;

        const ctx = getContextSafe();
        const chat = ctx.chat || [];
        const msg = chat[index];
        if (!msg || msg.is_user) return;

        const st = store.stamp(msg);
        if (!st) return;
        if (st.dirty) saveChatDebounced();

        const swipe = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        const replyText = Array.isArray(msg.swipes) && typeof msg.swipes[swipe] === 'string'
            ? msg.swipes[swipe]
            : String(msg.mes || '');

        if (!replyText.trim()) return;

        // If the reply itself already has a full <internal_states>, record snapshot cleanly with 0 worker cost
        const inlineSnap = parseInternalStates(replyText);
        if (inlineSnap) {
            store.recordSnapshot(index, inlineSnap, { source: 'inline', swipe });
            scheduleHudRefresh(20);
            return;
        }

        const existing = store.getEntryFor(st.uid, swipe);
        if (!force && existing && existing.status === 'synced') return;

        const chatId = ctx.chatId;
        const textHash = hashText(replyText);
        const prose = extractStoryProse(replyText);
        const headerParsed = parseTimeHeader(prose);
        const proseColors = extractProseColors(prose);
        const tail = extractLpeTail(replyText);

        const trackerCtx = {
            allowTrackerProposals: settings.allowTrackerProposals !== false,
            autoAcceptTrackerProposals: Boolean(settings.autoAcceptTrackerProposals),
        };

        // Immediately record deterministic pre-facts + main-model vent/receipt so HUD updates instantaneously
        store.recordDelta(index, {}, {
            source: 'tail',
            swipe,
            status: 'pending',
            ctx: {
                isTurnAdvance: true,
                headerParsed,
                proseColors,
                vent: tail.vent,
                receipt: tail.receipt,
                userName: getActiveUserName(),
                ...trackerCtx,
            },
        });
        scheduleHudRefresh(10);

        const jobRes = await requestStoryWorker({
            settings, index, replyText, chatId, uid: st.uid, tail, headerParsed, proseColors,
            previous: () => store.getStateAt(st.seq - 0.5),
        });

        // Verify message/swipe/chat wasn't swapped or deleted while worker ran
        const ctxNow = getContextSafe();
        const chatNow = ctxNow.chat || [];
        const at = chatNow.findIndex((m) => getMessageStamp(m).uid === st.uid);
        const msgNow = at >= 0 ? chatNow[at] : null;
        const textNow = msgNow
            ? (Array.isArray(msgNow.swipes) && typeof msgNow.swipes[swipe] === 'string' ? msgNow.swipes[swipe] : String(msgNow.mes || ''))
            : '';

        if (ctxNow.chatId !== chatId || at < 0 || hashText(textNow) !== textHash) {
            return;
        }

        if (jobRes?.aborted) return;

        if (jobRes?.error) {
            store.recordDelta(at, {}, {
                source: 'worker',
                swipe,
                status: 'error',
                error: jobRes.error,
                ctx: { isTurnAdvance: true, headerParsed, proseColors, vent: tail.vent, receipt: tail.receipt, userName: getActiveUserName(), ...trackerCtx },
            });
            window.toastr?.warning?.(`Worker failed: ${jobRes.error}`, DISPLAY_TITLE);
            scheduleHudRefresh(20);
            return;
        }

        const rawAnswers = jobRes.split ? jobRes.split : [jobRes.combined || ''];
        for (let i = 0; i < rawAnswers.length; i++) {
            const ans = rawAnswers[i];
            if (!String(ans || '').trim() || isWorkerRefusal(ans)) {
                const meta = jobRes.meta?.[i];
                const exhaustedThinking = !String(ans || '').trim()
                    && (meta?.finishReason === 'length' || Boolean(meta?.reasoning));
                const msgErr = isWorkerRefusal(ans)
                    ? 'Worker model refused the story content (switch to a permissive model).'
                    : exhaustedThinking
                        ? 'Worker exhausted max_tokens while thinking; increase Worker Max Tokens.'
                        : 'Worker returned an empty response.';
                store.recordDelta(at, {}, {
                    source: 'worker',
                    swipe,
                    status: 'error',
                    error: msgErr,
                    raw: ans,
                    ctx: { isTurnAdvance: true, headerParsed, proseColors, vent: tail.vent, receipt: tail.receipt, userName: getActiveUserName(), ...trackerCtx },
                });
                window.toastr?.warning?.(msgErr, DISPLAY_TITLE);
                scheduleHudRefresh(20);
                return;
            }
        }

        let mergedDelta = {};
        const errors = [];
        for (const ans of rawAnswers) {
            const parsed = parseWorkerDelta(ans);
            if (parsed.delta) mergedDelta = mergeDeltas(mergedDelta, parsed.delta);
            if (parsed.sectionErrors?.length) errors.push(...parsed.sectionErrors);
        }

        const hasData = Object.keys(mergedDelta).length > 0;
        store.recordDelta(at, mergedDelta, {
            source: 'worker',
            swipe,
            status: hasData ? 'synced' : 'error',
            error: hasData ? (errors.length ? errors.join('; ') : null) : (errors.join('; ') || 'No valid JSON delta parsed'),
            raw: rawAnswers.join('\n---\n'),
            ctx: { isTurnAdvance: true, headerParsed, proseColors, vent: tail.vent, receipt: tail.receipt, userName: getActiveUserName(), ...trackerCtx },
        });
        scheduleHudRefresh(20);
    }

    // Track last received message so GENERATION_ENDED + RetryGuard coordinate cleanly
    let lastReceivedInfo = null;
    let pendingAcceptTimer = null;

    function cancelPendingAccept() {
        if (pendingAcceptTimer) {
            clearTimeout(pendingAcceptTimer);
            pendingAcceptTimer = null;
        }
    }

    async function processReply(index, type, { force = false } = {}) {
        const settings = getSettings();
        if (!settings.enabled) return;
        if (type === 'quiet' || type === 'impersonate') return;
        const chat = getContextSafe().chat || [];
        const target = typeof index === 'number' && index >= 0 ? index : chat.length - 1;
        if (target < 0 || !chat[target] || chat[target].is_user) return;
        if (cutover?.isActive()) {
            const msg = chat[target];
            const swipe = msg.swipe_id ?? 0;
            const text = () => Array.isArray(msg.swipes) ? msg.swipes[swipe] ?? msg.mes : msg.mes;
            const chatId = getContextSafe().chatId;
            const receipt = await cutover.onProcessReply({ index: target, swipe, replyText: text(),
                currentText: () => {
                    const ctx = getContextSafe();
                    return ctx.chatId === chatId && ctx.chat?.[target] === msg && (msg.swipe_id ?? 0) === swipe ? text() : undefined;
                },
                runClerk: runLiveClerk, force,
            });
            if (receipt.ok) scheduleHudRefresh(20);
            else if (receipt.code?.startsWith('WORKER_')) window.toastr?.warning?.('Clerk did not accept this turn.', DISPLAY_TITLE);
            return;
        }
        await runWorkerExtractionForMessage(target, { force });
    }

    // Integrated Refusal Auto-Retry & Non-Stream Continue runtime
    const retryRuntime = createLpeRetryRuntime({
        getEngineSettings: getSettings,
        getContextSafe,
        onReplyAccepted: ({ messageId, type }) => {
            cancelPendingAccept();
            lastReceivedInfo = null;
            processReply(messageId, type);
        },
        onReplyRetrying: () => {
            cancelPendingAccept();
            lastReceivedInfo = null;
            cutover?.cancel('RETRYING');
        },
    });

    const retryGuard = {
        version: 3,
        source: 'engine',
        isEnabled: () => retryRuntime.isEnabled(),
        isRetryPending: () => retryRuntime.isRetryPending(),
    };
    window.__lpeRetryGuard = retryGuard;
    window.__vexaRetryGuard = retryGuard;

    // Coordinate with standalone Refusal Auto-Retry events when built-in retry is OFF
    const onExternalRetrying = () => {
        if (retryRuntime.isEnabled()) return;
        cancelPendingAccept();
        lastReceivedInfo = null;
    };
    const onExternalAccepted = (ev) => {
        if (retryRuntime.isEnabled()) return;
        cancelPendingAccept();
        const detail = ev?.detail || {};
        const idx = typeof detail.messageId === 'number' ? detail.messageId : lastReceivedInfo?.messageId;
        const type = detail.type || lastReceivedInfo?.type;
        lastReceivedInfo = null;
        processReply(idx, type);
    };
    window.addEventListener('lpe:reply-retrying', onExternalRetrying);
    window.addEventListener('vexa:reply-retrying', onExternalRetrying);
    window.addEventListener('lpe:reply-accepted', onExternalAccepted);
    window.addEventListener('vexa:reply-accepted', onExternalAccepted);

    // Prompt injection + scoped EJS / card macro evaluation on outgoing story request
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, (data) => {
        const settings = getSettings();
        if (!settings.enabled || !data || !Array.isArray(data.chat)) return;
        const ctx = getContextSafe();
        const usingV2 = cutover?.isActive();
        const composed = usingV2 && cutover.onPromptReady(data);
        const res = usingV2 ? { active: false } : transformPromptMessages(data.chat, {
            enabled: settings.enabled,
            forceActive: settings.forceActive,
            presetName: getCurrentPresetName(),
            state: store.getState(),
            hasState: store.hasState(),
            scoped: settings.scoped !== false,
            recentText: recentStoryText(ctx.chat || []),
            allowTrackerProposals: settings.allowTrackerProposals !== false,
            spatialGrounding: settings.spatialGrounding !== false,
        });
        if (res.active) {
            console.debug(`${LOG_PREFIX} Prompt prepared: stripped=${res.strippedCount}, injected=${res.injected}, chars=${res.snapshotChars}`);
        }
        if ((!usingV2 || composed) && settings.ejsEvalPrompts !== false && shouldRunLegacyEjs(settings)) {
            const ejsRes = evaluatePromptMessagesEjs(data.chat, {
                enabled: true,
                autoYield: settings.ejsAutoYield !== false,
                state: usingV2 ? window.__lpeApi.getState() : store.getState(),
                cardVars: usingV2 ? window.__lpeV2Api.read(cutover.resolveIdentity(), 'swipe', '/card_vars') : store.getCardVars(),
                setCardVar: (path, val) => {
                    if (usingV2) return false;
                    const wr = store.setCardVar(path, val);
                    if (wr?.ok) cardBridgeHost.broadcastVars(store.getCardVars());
                    return Boolean(wr?.ok);
                },
                wiEntries: lastWiEntries,
                charName: ctx.name2 || '',
                userName: ctx.name1 || '',
            });
            if (ejsRes.errors?.length) {
                console.warn(`${LOG_PREFIX} Prompt EJS warning:`, ejsRes.errors);
            }
        }
    });

    if (event_types.WORLDINFO_ENTRIES_LOADED) {
        eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, (payload) => {
            const settings = getSettings();
            if (!settings.enabled || !payload || typeof payload !== 'object') return;
            const buckets = [
                payload.globalLore,
                payload.characterLore,
                payload.chatLore,
                payload.personaLore,
            ];
            const allEntries = buckets.flatMap((b) => (Array.isArray(b) ? b : []));
            lastWiEntries = allEntries.map((e) => ({
                comment: e?.comment || '',
                key: e?.key || '',
                content: e?.content || '',
            }));

            const usingV2 = cutover?.isActive();
            if (usingV2) cutover.onWorldInfo(allEntries);
            const initVars = usingV2 ? null : tryParseInitVarsFromEntries(allEntries);
            if (initVars && store.seedCardVarsIfEmpty(initVars)) {
                cardBridgeHost.broadcastVars(store.getCardVars());
            }

            if (settings.ejsEvalWorldInfo === false || shouldYieldEjs(settings) || !shouldRunLegacyEjs(settings)) {
                return;
            }
            const ctx = getContextSafe();
            const curState = usingV2 ? window.__lpeApi.getState() : store.getState();
            const frozenState = buildReadOnlyLpeSnapshot(curState);
            const active = usingV2 && cutover.resolveIdentity();
            const cardVars = usingV2 ? (active ? window.__lpeV2Api.read(active, 'swipe', '/card_vars') : {}) : store.getCardVars();

            for (const entry of allEntries) {
                if (!entry || typeof entry.content !== 'string') continue;
                let text = entry.content;
                if (hasEjsTags(text)) {
                    const res = evaluateEjs(text, {
                        frozenState,
                        state: curState,
                        cardVars,
                        wiEntries: lastWiEntries,
                        charName: ctx.name2 || '',
                        userName: ctx.name1 || '',
                    });
                    if (res.ok) text = res.text;
                    else console.warn(`${LOG_PREFIX} WI EJS error in "${entry.comment || entry.uid}": ${res.error}`);
                }
                if (text.includes('{{')) {
                    text = substituteLpeMacros(text, { frozenState, state: curState, cardVars });
                }
                entry.content = text;
            }
        });
    }

    // Send guard (wait up to 30s if worker still reading last turn) + retry lifecycle
    eventSource.on(event_types.GENERATION_STARTED, async (genType, params, dryRun) => {
        cutover?.onGenerationStarted(genType, params, dryRun);
        if (!dryRun && genType !== 'quiet') {
            cancelPendingAccept();
            const pending = workerClient.getPendingPromise();
            if (pending) {
                showSendWaitingBanner(() => workerClient.stopAll());
                try {
                    await Promise.race([
                        pending,
                        new Promise((resolve) => setTimeout(resolve, 30000)),
                    ]);
                } finally {
                    hideSendWaitingBanner();
                }
            }
        }
        retryRuntime.onGenerationStarted(genType, params, dryRun);
    });

    eventSource.on(event_types.MESSAGE_RECEIVED, (messageId, type) => {
        lastReceivedInfo = { messageId, type };
        retryRuntime.onMessageReceived(messageId, type);
    });

    eventSource.on(event_types.GENERATION_ENDED, async () => {
        if (retryRuntime.isEnabled()) {
            await retryRuntime.onGenerationEnded();
            return;
        }
        if (!lastReceivedInfo) return;
        const captured = lastReceivedInfo;
        const guard = window.__lpeRetryGuard || window.__vexaRetryGuard;
        if (guard && guard.source !== 'engine' && guard.isEnabled?.()) {
            cancelPendingAccept();
            pendingAcceptTimer = setTimeout(() => {
                pendingAcceptTimer = null;
                if (!guard.isRetryPending?.()) {
                    lastReceivedInfo = null;
                    processReply(captured.messageId, captured.type);
                }
            }, 500);
            return;
        }
        lastReceivedInfo = null;
        processReply(captured.messageId, captured.type);
    });

    if (event_types.GENERATION_STOPPED) {
        eventSource.on(event_types.GENERATION_STOPPED, () => {
            cancelPendingAccept();
            lastReceivedInfo = null;
            if (cutover?.isActive()) {
                cutover.cancel('STOPPED');
                workerClient.stopAll();
            }
            retryRuntime.onGenerationStopped();
        });
    }

    // Store lifecycle & swipe/edit/delete sync
    eventSource.on(event_types.MESSAGE_SWIPED, (mesId) => {
        cutover?.cancel('STALE_SWIPE');
        if (!cutover?.isActive()) store.onSwiped(mesId);
        mountChoiceBars();
        scheduleHudRefresh(50);
    });
    if (event_types.MESSAGE_SWIPE_DELETED) {
        eventSource.on(event_types.MESSAGE_SWIPE_DELETED, (data) => {
            if (data && typeof data.messageId === 'number') {
                cutover?.cancel('STALE_SWIPE');
                if (!cutover?.isActive()) store.onSwipeDeleted(data.messageId, data.swipeId);
            }
            scheduleHudRefresh(50);
        });
    }
    eventSource.on(event_types.MESSAGE_DELETED, () => {
        cutover?.cancel('STALE_BRANCH');
        if (!cutover?.isActive()) store.reconcile();
        scheduleHudRefresh(50);
    });
    eventSource.on(event_types.MESSAGE_EDITED, () => {
        cutover?.cancel('STALE_TEXT');
        if (!cutover?.isActive()) store.reconcile();
        mountChoiceBars();
        scheduleHudRefresh(50);
    });

    function handleImportChat() {
        const n = store.importFromChat({ force: true });
        window.toastr?.success?.(`Imported ${n} state turn(s) from current chat.`, DISPLAY_TITLE);
        scheduleHudRefresh(20);
    }

    function handleRereadLast() {
        const chat = getContextSafe().chat || [];
        for (let i = chat.length - 1; i >= 0; i--) {
            if (chat[i] && !chat[i].is_user) {
                processReply(i, 'manual-reread', { force: true });
                return;
            }
        }
        window.toastr?.info?.('No AI message found to re-read.', DISPLAY_TITLE);
    }

    function handleResetChat() {
        store.reset();
        window.toastr?.info?.('Chat external LPE state reset.', DISPLAY_TITLE);
        scheduleHudRefresh(20);
    }

    function handleRetryToggleChanged() {
        if (!retryRuntime.isEnabled()) retryRuntime.resetAll();
        retryRuntime.syncButtons();
        syncSettingsUI(getSettings());
        appPopup?.syncChrome?.();
    }

    function handleSettingsChanged() {
        if (!retryRuntime.isEnabled()) retryRuntime.resetAll();
        retryRuntime.syncButtons();
        syncSettingsUI(getSettings());
        const cur = getSettings();
        if (!cutover?.isActive()) { cutover?.cancel('V1_FALLBACK'); cutover?.refreshWidgets([]); }
        if (!cur.rendererEnabled) cutover?.refreshWidgets([]);
        syncInstalledExternalShapes(cur.modelLibrary?.installed);
        applyReadingFont(cur);
        if (!cur.enabled || !cur.rendererEnabled || shouldYieldRenderer(cur)) {
            cardRenderer.teardownAll();
            cardBridgeHost.unregisterAll();
        }
        if (!cur.enabled) lastWiEntries = [];
        appPopup?.syncChrome?.();
        scheduleHudRefresh(20);
        scheduleRendererRefresh(25);
    }

    function handleAlignHudThemes(theme, style) {
        const s = getSettings();
        const count = alignAllHudThemes(theme || s.hudTheme || 'Sola', style || s.hudStyle || 'Afterglow');
        window.toastr?.success?.(
            `Aligned ${count} HUD card${count === 1 ? '' : 's'} to ${theme || s.hudTheme || 'Sola'} / ${style || s.hudStyle || 'Afterglow'}.`,
            DISPLAY_TITLE,
        );
        return count;
    }

    let bundledPresetDefaultsPromise = null;
    function getBundledPresetDefaults() {
        if (!bundledPresetDefaultsPromise) {
            bundledPresetDefaultsPromise = loadBundledMagnumOpusPreset().catch(() => null);
        }
        return bundledPresetDefaultsPromise;
    }

    async function handleUpdatePreset() {
        const presetDefaults = await getBundledPresetDefaults();
        return syncActiveChatPreset({
            getContextSafe,
            saveSettings,
            settings: getSettings(),
            presetDefaults,
        });
    }

    appPopup = createLpeAppPopup({
        store: activeStore,
        getSettings,
        saveSettings,
        getContextSafe,
        workerClient,
        modelLibraryManager,
        extensionLibraryManager,
        getWorkerStatus: () => workerStatus,
        getRecentStoryText: () => recentStoryText(getContextSafe().chat || []),
        onImportChat: handleImportChat,
        onRereadLast: handleRereadLast,
        onResetChat: handleResetChat,
        onCleanLastRefusal: () => retryRuntime.cleanLastMessageManually(),
        onRetryToggleChanged: handleRetryToggleChanged,
        onUpdatePreset: handleUpdatePreset,
        onAlignHudThemes: handleAlignHudThemes,
        onSettingsChanged: handleSettingsChanged,
        onStateSaved: () => scheduleHudRefresh(10),
        getRuntimeStats: () => ({
            ...cardRenderer.getStats(),
            ...cardBridgeHost.getStats(),
        }),
        onCardVarsChanged: (nextVars) => {
            cardBridgeHost.broadcastVars(nextVars);
        },
    });

    function seedEmbeddedCharacterInitVars() {
        const ctxNow = getContextSafe();
        if (!ctxNow?.chatId && !ctxNow?.getCurrentChatId?.() && !ctxNow?.chatMetadata && !(ctxNow?.chat?.length > 0)) {
            return false;
        }
        const chId = Number(ctxNow.characterId);
        const activeChar = Number.isFinite(chId) && Array.isArray(ctxNow.characters) ? ctxNow.characters[chId] : null;
        const embeddedEntries = activeChar?.data?.character_book?.entries;
        if (!embeddedEntries) return false;
        if (cutover?.isActive()) return cutover.seedInitVars(embeddedEntries)?.ok === true;
        const initVars = tryParseInitVarsFromEntries(embeddedEntries);
        if (!initVars || !store.seedCardVarsIfEmpty(initVars)) return false;
        cardBridgeHost.broadcastVars(store.getCardVars());
        return true;
    }

    eventSource.on(event_types.CHAT_CHANGED, () => {
        const myEpoch = ++chatEpoch;
        cutover?.onChatChanged();
        cancelPendingAccept();
        cancelScheduledRefreshes();
        forcedHugeV2Pres = new WeakSet();
        cleanupV2OversizedWraps();
        lastReceivedInfo = null;
        lastWiEntries = [];
        cardRenderer.teardownAll();
        cardBridgeHost.unregisterAll();
        retryRuntime.onChatChanged();
        const chatAtEvent = getContextSafe().chatId;
        workerClient.stopForOtherChats(chatAtEvent);
        appPopup?.syncChrome?.();
        setTimeout(() => { if (myEpoch === chatEpoch) refreshCardSurfaces(); }, 25);
        setTimeout(() => {
            if (myEpoch !== chatEpoch) return;
            if (cutover?.isActive()) cutover.migrateLegacy();
            else store.reconcile();
            seedEmbeddedCharacterInitVars();
            // Auto-import once when opening an existing classic chat containing <internal_states>
            const chat = getContextSafe().chat || [];
            if (!cutover?.isActive() && !store.hasState() && chat.some((m) => /<internal_states>/i.test(String(m?.mes || '')))) {
                const n = store.importFromChat();
                if (n > 0) window.toastr?.info?.(`Imported ${n} existing state turn(s) into LPE external store.`, DISPLAY_TITLE);
            }
            applyReadingFont(getSettings());
            appPopup?.refresh?.();
            scheduleHudRefresh(60);
            scheduleRendererRefresh(80, myEpoch);
            installChoiceDelegation();
            setTimeout(() => { if (myEpoch === chatEpoch) mountChoiceBars(); }, 300);
            setTimeout(() => { if (myEpoch === chatEpoch) refreshCardSurfaces(); }, 450);
        }, 250);
    });

    for (const evt of [
        event_types.CHAT_LOADED,
        event_types.CHARACTER_MESSAGE_RENDERED,
        event_types.USER_MESSAGE_RENDERED,
        event_types.MESSAGE_UPDATED,
        event_types.MESSAGE_SWIPED,
        event_types.MORE_MESSAGES_LOADED,
    ]) {
        if (evt) eventSource.on(evt, () => {
            seedEmbeddedCharacterInitVars();
            installChoiceDelegation();
            mountChoiceBars();
            scheduleHudRefresh(90);
            scheduleRendererRefresh(95);
        });
    }

    function wireUi() {
        syncInstalledExternalShapes(getSettings().modelLibrary?.installed);
        applyReadingFont(getSettings());
        registerChoiceCommands();
        installChoiceDelegation();
        mountChoiceBars();
        retryRuntime.syncButtons();
        appPopup?.mount?.();
        injectSettingsUI({
            getSettings,
            saveSettings,
            getContextSafe,
            workerClient,
            modelLibraryManager,
            extensionLibraryManager,
            onOpenPopup: () => appPopup?.open?.(),
            onOpenModelLibrary: () => appPopup?.open?.({ tab: 'models' }),
            onImportChat: handleImportChat,
            onOpenEditor: () => {
                if (appPopup) {
                    appPopup.open({ tab: 'overview' });
                } else {
                    openStateEditorModal({ store: activeStore, onSaved: () => scheduleHudRefresh(10) });
                }
            },
            onPreviewPrompt: () => {
                if (appPopup) {
                    appPopup.open({ tab: 'tools' });
                    return;
                }
                const ctx = getContextSafe();
                const xml = serializeInternalStates(activeStore.getState(), {
                    scoped: getSettings().scoped !== false,
                    recentText: recentStoryText(ctx.chat || []),
                    includeVent: false,
                });
                const textType = ctx.POPUP_TYPE?.TEXT ?? 1;
                if (typeof ctx.callGenericPopup === 'function') {
                    ctx.callGenericPopup(`<textarea class="text_pole" rows="20" style="width:100%;font-family:monospace;font-size:12px;" readonly>${xml.replace(/</g, '&lt;')}</textarea>`, textType, 'Compiled State Snapshot Preview', { wide: true, large: true });
                } else {
                    console.log(`${LOG_PREFIX} Snapshot Preview (${xml.length} chars):\n`, xml);
                    window.toastr?.info?.(`Snapshot length: ${xml.length} chars (~${Math.round(xml.length / 4)} tokens). See console.`, DISPLAY_TITLE);
                }
            },
            onRereadLast: handleRereadLast,
            onResetChat: handleResetChat,
            onCleanLastRefusal: () => retryRuntime.cleanLastMessageManually(),
            onRetryToggleChanged: handleRetryToggleChanged,
            onAlignHudThemes: handleAlignHudThemes,
            onSettingsChanged: handleSettingsChanged,
        });
        syncSettingsUI(getSettings());
        scheduleRendererRefresh(120);
        try {
            window.dispatchEvent?.(new CustomEvent('lpe:control-center-ready'));
        } catch { /* ignore */ }
    }

    if (event_types.APP_READY) {
        eventSource.on(event_types.APP_READY, () => {
            installHljsGuard(getSettings);
            wireUi();
            scheduleHudRefresh(150);
            scheduleRendererRefresh(180);
        });
    }

    let disposeV2;
    const disposeAll = () => {
        appPopup?.dispose?.();
        restoreRawHtmlFallbacks();
        cleanupV2OversizedWraps();
        cutover?.dispose();
        liveWidgetHost?.dispose();
        disposeV2?.();
        cancelPendingAccept();
        cancelScheduledRefreshes();
        cardRenderer.teardownAll();
        cardBridgeHost.destroy();
        uninstallHljsGuard();
    };

    // Minimal public bridge for companion sub-extensions (e.g. ST-LPE-Temporary-NPCs).
    // Companion extensions should read/promote through this instead of importing LPE internals.
    const promoteNamedEntityImpl = (input = {}) => {
        const name = String(input?.name || '').trim();
        if (!name) return { ok: false, error: 'missing-name' };
        const userName = getActiveUserName();
        if (isPlayerPersonaName(name, userName)) return { ok: false, error: 'player-persona' };
        const before = activeStore.getState();
        if (!before) return { ok: false, error: 'no-state' };
        const key = normalizeNameKey(name);
        const isOnscreen = Array.isArray(before.onscreen)
            && before.onscreen.some((e) => normalizeNameKey(e?.name) === key);
        const note = String(input?.note || '').trim();
        const zone = String(input?.zone || '').trim() || String(before.world?.loc || '').trim() || 'Off-screen';
        const status = String(input?.status || 'named').trim() || 'named';

        // Build a normalized snapshot instead of a partial delta so promotion also
        // works when the current chat carries a legacy partial user snapshot.
        const next = cloneState(emptyState());
        for (const [section, value] of Object.entries(before)) {
            if (value === undefined || value === null) continue;
            if (section === 'world') {
                next.world = { ...next.world, ...(typeof value === 'object' ? value : {}) };
            } else if (section === 'locations' && typeof value === 'object') {
                next.locations = { ...next.locations, ...value };
            } else if (Array.isArray(value)) {
                next[section] = value.map((item) => (item && typeof item === 'object' ? cloneState(item) : item));
            } else if (typeof value === 'object') {
                next[section] = cloneState(value);
            } else {
                next[section] = value;
            }
        }
        for (const keyName of ['entity_state', 'onscreen', 'offscreen_agendas', 'entityMem', 'thoughts']) {
            if (!Array.isArray(next[keyName])) next[keyName] = [];
        }

        const entityIndex = next.entity_state.findIndex((e) => normalizeNameKey(e?.name) === key);
        const previousEntity = entityIndex >= 0 ? next.entity_state[entityIndex] : {};
        const promotedEntity = {
            ...previousEntity,
            name,
            look: note || previousEntity.look || '',
            voice: previousEntity.voice || '',
            persona: note || previousEntity.persona || '',
            private: note || previousEntity.private || '',
            status,
            manual: true,
            pinned: true,
        };
        if (entityIndex >= 0) next.entity_state[entityIndex] = promotedEntity;
        else next.entity_state.push(promotedEntity);

        next.onscreen = next.onscreen.filter((e) => normalizeNameKey(e?.name) !== key);
        next.offscreen_agendas = next.offscreen_agendas.filter((e) => normalizeNameKey(e?.name) !== key);
        if (isOnscreen) {
            next.onscreen.push({
                name,
                parrott: '',
                residualMood: '',
                tfdy: 'T2 F2 D2 Y2',
                salience: 'sal:5',
                agenda: note,
                why: 'Promoted from temporary filler',
                end: '',
                move: '',
            });
        } else {
            next.offscreen_agendas.push({
                name,
                loc: zone,
                agenda: note,
                why: 'Promoted from temporary filler',
                goal: '',
                end: '',
                mood: '',
                tfdy: 'T2 F2 D2 Y2',
                salience: 'sal:5',
            });
        }

        const entry = activeStore.addUserEdit(next, { kind: 'snapshot', ctx: { userName, isTurnAdvance: false } });
        if (!entry) return { ok: false, error: 'no-active-state' };
        let after;
        try {
            after = activeStore.getState();
        } catch (error) {
            try { if (!cutover?.isActive()) store.removeUserEntry(entry.id); } catch { /* ignore */ }
            return { ok: false, error: 'state-apply-failed', detail: String(error?.message || error) };
        }
        const entity = after?.entity_state?.find((e) => normalizeNameKey(e?.name) === key) || null;
        if (!entity) {
            try { if (!cutover?.isActive()) store.removeUserEntry(entry.id); } catch { /* ignore */ }
            return { ok: false, error: 'promotion-not-applied' };
        }
        try { appPopup?.syncChrome?.(); } catch { /* ignore */ }
        if (cutover?.isActive()) scheduleHudRefresh(10);
        return { ok: true, entity, presence: isOnscreen ? 'onscreen' : 'offscreen' };
    };

    // Never let a companion bridge call throw into another extension.
    const promoteNamedEntity = (input = {}) => {
        try {
            return promoteNamedEntityImpl(input);
        } catch (error) {
            return { ok: false, error: String(error?.message || error || 'promote-failed') };
        }
    };

    window.__lpeApi = {
        version: 1,
        getState: () => {
            try {
                return activeStore.getState();
            } catch { return null; }
        },
        hasState: () => {
            try { return activeStore.hasState(); } catch { return false; }
        },
        getUserName: () => getActiveUserName(),
        promoteEntity: promoteNamedEntity,
        registerRailAction: appPopup.registerRailAction,
        unregisterRailAction: appPopup.unregisterRailAction,
        syncRailExtensions: appPopup.syncRailExtensions,
        registerPanel: appPopup.registerPanel,
        unregisterPanel: appPopup.unregisterPanel,
        notifyPanelOpened: appPopup.notifyPanelOpened,
        bringPanelToFront: appPopup.bringPanelToFront,
        registerControlCenterTab: appPopup.registerControlCenterTab,
        unregisterControlCenterTab: appPopup.unregisterControlCenterTab,
        openControlCenter: appPopup.openControlCenter,
    };

    liveWidgetHost = createCutoverWidgetHost({
        window, document, getApi: () => window.__lpeV2Api,
        isEnabled: () => cutover?.isActive() && getSettings().rendererEnabled !== false,
        getSettings,
        stageInput: text => fillChatComposer(text),
        notify: (text, level) => (window.toastr?.[level] || window.toastr?.info)?.(text, DISPLAY_TITLE, { escapeHtml: true }),
        submitInput: text => fillChatComposer(text) && clickChatSend(),
    });
    disposeV2 = installV2({
        target: window, getContext: getContextSafe, saveSettings: saveSettingsDebounced, saveChat: saveChatDebounced,
        onHostError: () => console.warn('[LPE v2] Kernel storage or lifecycle operation failed.'), widgets: liveWidgetHost.widgets,
    });
    try {
        cutover = createCutoverController({ v2Api: window.__lpeV2Api, getSettings, getContext: getContextSafe,
            parseInitVars: tryParseInitVarsFromEntries, placeWidget: liveWidgetHost.placeWidget,
            parseSnapshot: raw => parseInternalStates(raw, { partial: true })
                || parseInternalStates('<internal_states>' + raw + '</internal_states>', { partial: true }),
        });
    } catch {
        console.warn('[LPE v2] Cutover initialization failed. Using the v1 runtime.');
    }
    window.__lpeDispose = disposeAll;
    window.__vexaStateEngineDispose = disposeAll;
    wireUi();
});
