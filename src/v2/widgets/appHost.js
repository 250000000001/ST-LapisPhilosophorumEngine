import { pointer } from '../schema/paths.js';
import { freezeData } from '../packages/manifest.js';
import {
    SANDBOX_ATTR,
    WIDGET_SURFACES,
    createCapabilityPolicy,
    checkCapability,
    buildWidgetCsp,
    buildWidgetCspMeta,
    validateSandboxAttribute,
} from './capabilities.js';
import { buildWidgetBridgeBootstrap, generateSessionNonce } from './bridge.js';

export const DEFAULT_MAX_INLINE_FRAMES = 6;

const SURFACE_SET = new Set(WIDGET_SURFACES);

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function rewriteViewportHeightCss(html) {
    return String(html || '').replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (m, attrs, css) => {
        const nextCss = css.replace(/\b(\d+(?:\.\d+)?)vh\b/gi, (vhMatch, n) => {
            const num = Number(n);
            return Number.isFinite(num) ? `calc(var(--lpe-vh, 600px) * ${(num / 100).toFixed(3)})` : vhMatch;
        });
        return `<style${attrs}>${nextCss}</style>`;
    });
}

function renderWidgetSource(def) {
    if (def.entryType === 'html') return def.html;
    const styleBlock = def.styles ? `<style>${def.styles}</style>` : '';
    const safeRootId = String(def.rootId || 'app').replace(/[^A-Za-z0-9_-]/g, '_');
    const safeWidgetId = String(def.id).replace(/"/g, '&quot;');
    const safeScript = String(def.bundleScript).replace(/<\/script/gi, '<\\/script');
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
${styleBlock}
</head>
<body>
<div id="${safeRootId}" data-lpe-widget="${safeWidgetId}"></div>
<script>${safeScript}</script>
</body>
</html>`;
}

export function assembleWidgetDocument(rawHtml, { policy, hasHostGrant, bootstrapOptions } = {}) {
    validateSandboxAttribute(policy?.sandbox ?? SANDBOX_ATTR);
    const content = rewriteViewportHeightCss(rawHtml).replace(/^\s*<!doctype[^>]*>/i, '');
    const csp = buildWidgetCspMeta(policy, { hasHostGrant });
    const bootstrap = buildWidgetBridgeBootstrap(bootstrapOptions);
    // Install the CSP before the browser encounters any widget-controlled markup.
    return `<!doctype html><html><head><meta charset="utf-8">${csp}${bootstrap}</head>${content}</html>`;
}

export function createWidgetAppHost({
    bridge,
    preferences,
    maxInlineFrames = DEFAULT_MAX_INLINE_FRAMES,
    domAdapter = null,
    hasHostGrant,
    now = Date.now,
} = {}) {
    if (!Number.isSafeInteger(maxInlineFrames) || maxInlineFrames < 1) {
        throw new RangeError('Invalid maxInlineFrames');
    }
    const widgets = new Map();
    const mounts = new Map();
    let mountSeq = 0;

    function registerWidget(definition) {
        if (!isPlainRecord(definition)) throw new TypeError('Expected widget definition object');
        const id = typeof definition.id === 'string' && definition.id.trim() ? definition.id.trim() : '';
        if (!id || widgets.has(id)) throw new Error('Invalid or duplicate widget id: ' + definition.id);
        const packageId = typeof definition.packageId === 'string' && definition.packageId.trim()
            ? definition.packageId.trim()
            : '';
        if (!packageId) throw new TypeError('Widget requires packageId');

        const entryType = definition.entryType ?? (definition.bundleScript !== undefined ? 'bundle' : 'html');
        if (entryType === 'html' && typeof definition.html !== 'string') {
            throw new TypeError('HTML widget requires string html');
        }
        if (entryType === 'bundle' && typeof definition.bundleScript !== 'string') {
            throw new TypeError('Bundle widget requires string bundleScript');
        }
        if (!['html', 'bundle'].includes(entryType)) {
            throw new TypeError('Unsupported widget entryType: ' + entryType);
        }

        const defaultSurface = definition.defaultSurface ?? 'inline';
        const allowedSurfaces = [...new Set(definition.allowedSurfaces ?? [defaultSurface])];
        if (!SURFACE_SET.has(defaultSurface) || !allowedSurfaces.includes(defaultSurface)) {
            throw new TypeError('Invalid widget surface configuration');
        }

        // Validate capabilities, path prefixes, and origins eagerly at registration time.
        const validatedPolicy = createCapabilityPolicy({
            packageId,
            mountId: id,
            chatId: '__register__',
            branchRevision: 0,
            capabilities: definition.capabilities ?? [],
            readPaths: definition.readPaths ?? [''],
            proposePaths: definition.proposePaths ?? [],
            mediaOrigins: definition.mediaOrigins ?? [],
            fontOrigins: definition.fontOrigins ?? [],
            surfaces: allowedSurfaces,
        });

        const stored = freezeData({
            id,
            packageId,
            title: String(definition.title ?? id),
            entryType,
            ...(entryType === 'html' ? { html: definition.html } : {
                bundleScript: definition.bundleScript,
                styles: typeof definition.styles === 'string' ? definition.styles : '',
                rootId: typeof definition.rootId === 'string' ? definition.rootId : 'app',
            }),
            defaultSurface,
            allowedSurfaces: validatedPolicy.surfaces,
            capabilities: validatedPolicy.capabilities,
            readPaths: validatedPolicy.readPaths,
            proposePaths: validatedPolicy.proposePaths,
            mediaOrigins: validatedPolicy.mediaOrigins,
            fontOrigins: validatedPolicy.fontOrigins,
            varsPathPrefix: pointer(definition.varsPathPrefix ?? '/card_vars'),
            ariaLabel: String(definition.ariaLabel ?? definition.title ?? id),
        });
        widgets.set(id, stored);
        return stored;
    }

    function listWidgets(packageId) {
        const items = [...widgets.values()];
        return freezeData(packageId ? items.filter(w => w.packageId === packageId) : items);
    }

    function unmount(mountId, reason = 'unmounted') {
        const entry = mounts.get(mountId);
        if (!entry) return false;
        mounts.delete(mountId);
        bridge?.revokeSession?.(entry.sessionId, reason);
        try {
            domAdapter?.unmountFrame?.(entry.mountId, reason);
        } finally {
            if (entry.accessibility.returnFocusTarget !== null && entry.accessibility.returnFocusTarget !== undefined) {
                domAdapter?.restoreFocus?.(entry.accessibility.returnFocusTarget, entry.mountId);
            }
        }
        return true;
    }

    function evictOldestInlineIfFull() {
        const inlineMounts = [...mounts.values()].filter(m => m.surface === 'inline');
        while (inlineMounts.length >= maxInlineFrames) {
            inlineMounts.sort((a, b) => (a.lastActiveAt - b.lastActiveAt) || (a.seq - b.seq));
            const victim = inlineMounts.shift();
            if (victim) unmount(victim.mountId, 'lru-evicted');
        }
    }

    function mount({
        widgetId,
        mountId,
        identity,
        branchRevision = 0,
        surface,
        source,
        postToWidget,
        initialState = {},
        initialVars = {},
        themeVars = {},
        ariaLabel,
        returnFocusTarget = null,
        reducedMotion = false,
        hostOrigin = '',
    } = {}) {
        const def = widgets.get(widgetId);
        if (!def) throw new Error('Unknown widget: ' + widgetId);
        if (!identity || typeof identity.chatId !== 'string' || !identity.chatId.trim() ||
            typeof identity.swipeId !== 'string' || !identity.swipeId.trim()) {
            throw new TypeError('Widget mount requires valid identity with chatId and swipeId');
        }

        const targetSurface = surface ?? def.defaultSurface;
        if (!def.allowedSurfaces.includes(targetSurface)) {
            throw new Error(`Surface "${targetSurface}" is not allowed for widget ${def.id}`);
        }

        const resolvedMountId = mountId ? String(mountId) : `${def.id}:${generateSessionNonce().slice(0, 12)}`;
        if (mounts.has(resolvedMountId)) {
            throw new Error('Duplicate active mountId: ' + resolvedMountId);
        }

        if (targetSurface === 'inline') {
            evictOldestInlineIfFull();
        }

        const policy = createCapabilityPolicy({
            packageId: def.packageId,
            mountId: resolvedMountId,
            chatId: identity.chatId,
            branchRevision,
            capabilities: def.capabilities,
            readPaths: def.readPaths,
            proposePaths: def.proposePaths,
            mediaOrigins: def.mediaOrigins,
            fontOrigins: def.fontOrigins,
            surfaces: def.allowedSurfaces,
        });

        const session = bridge.createSession({
            packageId: def.packageId,
            mountId: resolvedMountId,
            chatId: identity.chatId,
            messageUid: identity.messageId ?? '',
            swipeId: identity.swipeId,
            characterId: identity.characterId,
            branchRevision,
            surface: targetSurface,
            varsPathPrefix: def.varsPathPrefix,
            policy,
            source,
            postToWidget,
        });

        let initialPrefs = {};
        if (preferences && checkCapability(policy, 'prefs.read', { hasHostGrant }).ok) {
            initialPrefs = {
                draft: preferences.getBucket({
                    scope: 'draft',
                    packageId: def.packageId,
                    chatId: identity.chatId,
                    swipeId: identity.swipeId,
                }),
                packageGlobal: preferences.getBucket({
                    scope: 'packageGlobal',
                    packageId: def.packageId,
                }),
            };
        }

        const csp = buildWidgetCsp(policy, { hasHostGrant });
        const srcdoc = assembleWidgetDocument(renderWidgetSource(def), {
            policy,
            hasHostGrant,
            bootstrapOptions: {
                sessionId: session.sessionId,
                token: session.token,
                packageId: def.packageId,
                mountId: resolvedMountId,
                chatId: identity.chatId,
                messageUid: identity.messageId ?? '',
                swipeId: identity.swipeId,
                branchRevision,
                surface: targetSurface,
                initialState: bridge.project(policy, { value: initialState }).value ?? {},
                initialVars: bridge.project(policy, { path: def.varsPathPrefix, value: initialVars }).value ?? {},
                initialPrefs,
                themeVars,
                hostOrigin,
            },
        });

        const sandbox = validateSandboxAttribute(SANDBOX_ATTR);
        const resolvedAriaLabel = String(ariaLabel ?? def.ariaLabel ?? def.title);
        const iframeDescriptor = freezeData({
            tagName: 'iframe',
            mountId: resolvedMountId,
            widgetId: def.id,
            packageId: def.packageId,
            surface: targetSurface,
            sandbox,
            csp,
            srcdoc,
            referrerPolicy: 'no-referrer',
            ariaLabel: resolvedAriaLabel,
        });

        const accessibility = freezeData({
            ariaLabel: resolvedAriaLabel,
            returnFocusTarget,
            reducedMotion: Boolean(reducedMotion),
            role: targetSurface === 'modal' ? 'dialog' : targetSurface === 'drawer' ? 'complementary' : 'region',
        });

        mounts.set(resolvedMountId, {
            mountId: resolvedMountId,
            widgetId: def.id,
            packageId: def.packageId,
            chatId: identity.chatId,
            messageUid: String(identity.messageId || ''),
            swipeId: identity.swipeId,
            sessionId: session.sessionId,
            token: session.token,
            surface: targetSurface,
            policy,
            iframeDescriptor,
            accessibility,
            lastActiveAt: now(),
            seq: ++mountSeq,
        });

        domAdapter?.mountFrame?.(iframeDescriptor, accessibility);

        return freezeData({
            mountId: resolvedMountId,
            widgetId: def.id,
            packageId: def.packageId,
            sessionId: session.sessionId,
            token: session.token,
            surface: targetSurface,
            sandbox,
            csp,
            iframeDescriptor,
            accessibility,
        });
    }

    function touchMount(mountId) {
        const entry = mounts.get(mountId);
        if (!entry) return false;
        entry.lastActiveAt = now();
        entry.seq = ++mountSeq;
        return true;
    }

    function unmountWhere(predicate, reason) {
        let count = 0;
        for (const entry of [...mounts.values()]) {
            if (predicate(entry) && unmount(entry.mountId, reason)) count++;
        }
        return count;
    }

    function unmountByChat(chatId, reason = 'chat-changed') {
        return unmountWhere(m => m.chatId === chatId, reason);
    }

    function unmountByPackage(packageId, reason = 'package-revoked') {
        return unmountWhere(m => m.packageId === packageId, reason);
    }

    function unmountBySwipe(chatId, messageUid, activeSwipeId, reason = 'swipe-changed') {
        return unmountWhere(m =>
            m.chatId === chatId &&
            (!messageUid || !m.messageUid || m.messageUid === messageUid) &&
            m.swipeId !== activeSwipeId,
        reason);
    }

    function unmountAll(reason = 'unmounted-all') {
        return unmountWhere(() => true, reason);
    }

    function listMounts(filter = {}) {
        const items = [...mounts.values()].filter(m =>
            (!filter.packageId || m.packageId === filter.packageId) &&
            (!filter.chatId || m.chatId === filter.chatId) &&
            (!filter.surface || m.surface === filter.surface),
        );
        return freezeData(items.map(m => ({
            mountId: m.mountId,
            widgetId: m.widgetId,
            packageId: m.packageId,
            chatId: m.chatId,
            messageUid: m.messageUid,
            swipeId: m.swipeId,
            sessionId: m.sessionId,
            surface: m.surface,
            sandbox: SANDBOX_ATTR,
            accessibility: m.accessibility,
        })));
    }

    function buildFrameDocument(widgetId, {
        mountId = widgetId,
        identity = { chatId: 'preview', swipeId: 'preview' },
        branchRevision = 0,
        surface,
        initialState = {},
        initialVars = {},
        initialPrefs = {},
        themeVars = {},
        hostOrigin = '',
        token = 'preview',
        sessionId = 'preview',
    } = {}) {
        const def = widgets.get(widgetId);
        if (!def) throw new Error('Unknown widget: ' + widgetId);
        const policy = createCapabilityPolicy({
            packageId: def.packageId,
            mountId: String(mountId),
            chatId: identity.chatId,
            branchRevision,
            capabilities: def.capabilities,
            readPaths: def.readPaths,
            proposePaths: def.proposePaths,
            mediaOrigins: def.mediaOrigins,
            fontOrigins: def.fontOrigins,
            surfaces: def.allowedSurfaces,
        });
        const csp = buildWidgetCsp(policy, { hasHostGrant });
        const srcdoc = assembleWidgetDocument(renderWidgetSource(def), {
            policy,
            hasHostGrant,
            bootstrapOptions: {
                sessionId,
                token,
                packageId: def.packageId,
                mountId: String(mountId),
                chatId: identity.chatId,
                messageUid: identity.messageId ?? '',
                swipeId: identity.swipeId,
                branchRevision,
                surface: surface ?? def.defaultSurface,
                initialState: bridge.project(policy, { value: initialState }).value ?? {},
                initialVars: bridge.project(policy, { path: def.varsPathPrefix, value: initialVars }).value ?? {},
                initialPrefs: checkCapability(policy, 'prefs.read', { hasHostGrant }).ok ? initialPrefs : {},
                themeVars,
                hostOrigin,
            },
        });
        return freezeData({
            sandbox: validateSandboxAttribute(SANDBOX_ATTR),
            csp,
            srcdoc,
        });
    }

    return freezeData({
        registerWidget,
        listWidgets,
        mount,
        touchMount,
        unmount,
        unmountByChat,
        unmountByPackage,
        unmountBySwipe,
        unmountAll,
        listMounts,
        buildFrameDocument,
    });
}
