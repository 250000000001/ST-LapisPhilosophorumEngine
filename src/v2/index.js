import { createRegistry } from './schema/registry.js';
import { createChatRuntime } from './runtime/chatRuntime.js';
import { createRuntime } from './runtime/transaction.js';
import { identityOf } from './runtime/revisions.js';
import { createDice } from './rules/dice.js';
import { createEventBus } from './rules/eventBus.js';
import { canonicalJSON, validateManifest, freezeData } from './packages/manifest.js';
import { resolvePackages, ENGINE_VERSION } from './packages/resolver.js';
import { createLockfile } from './packages/lockfile.js';
import { createGrants } from './packages/grants.js';
import { importPackage, packageDigest } from './packages/importer.js';
import { importV1Journal } from './compat/v1Journal.js';
import { createCatalog, applyOverlays } from './lore/catalog.js';
import { resolveActivation as runLoreActivation } from './lore/activation.js';
import {
    validateRuleProfile,
    resolveRuleProfiles,
    applyDisplayPipeline as runDisplayPipeline,
    applyPromptPipeline as runPromptPipeline,
} from './lore/displayPipeline.js';
import {
    getScopeVar as projectScopeVar,
    summarizeJournalDiffs,
    formatJournalDiffs,
    formatVisibleState,
    projectPrompt as buildPromptProjection,
} from './lore/promptProjection.js';
import {
    SANDBOX_ATTR,
    WIDGET_CAPABILITIES,
    WIDGET_SURFACES,
    toManifestCapability,
    createCapabilityPolicy,
    checkCapability,
    buildWidgetCsp,
    validateSandboxAttribute,
} from './widgets/capabilities.js';
import { createMediaBroker, validateMediaSource } from './widgets/mediaBroker.js';
import { createWidgetPreferences } from './widgets/preferences.js';
import { createWidgetBridge } from './widgets/bridge.js';
import { createWidgetAppHost } from './widgets/appHost.js';
import { createGeneration } from './generation/compose.js';
import { createGenerationWriter } from './generation/writer.js';
import { createWidgetRevisionRelay } from './generation/widgetRelay.js';

export function createHost({ events = [], persist, grants: saved = {}, saveGrants, onHostError, chatStorage, widgets: widgetConfig = {} } = {}) {
    const bus = createEventBus();
    const registry = createRegistry();
    const grants = createGrants();
    const installed = new Map();
    const catalogs = new Map();
    const ruleProfiles = new Map();
    const activeSwipeByMessage = new Map();
    let disposed = false;

    function active() {
        if (disposed) throw new Error('Disposed LPE host');
    }
    function lifecycle(type, payload) {
        active();
        try { bus.emit(type, payload); }
        catch (error) { onHostError?.(error); }
    }
    function permitted(owner, capability) {
        const manifest = installed.get(owner);
        return manifest && grants.has(owner, capability, manifest.digest);
    }
    const generationWriter = createGenerationWriter(registry, permitted);
    const runtimeOptions = {
        registry: generationWriter.registry,
        allowPersistence: ({ owner, scope }) => generationWriter.canPersist(owner, scope),
        persist(event) { active(); return persist?.(event); },
        onCommit(event) {
            lifecycle('TRANSACTION_COMMITTED', {
                revision: event.revision, identity: event.identity, sequence: event.sequence,
                kind: event.type, key: event.key,
                simulationRevision: runtime.simulationRevision(event.identity),
                ...(event.owner === generationWriter.reservedOwner ? { generationId: event.key.slice('generation:'.length) } : {}),
            });
        },
    };
    const runtime = chatStorage
        ? createChatRuntime({ ...runtimeOptions, storage: chatStorage, onStorageError: onHostError })
        : createRuntime(runtimeOptions);
    if (!chatStorage) runtime.replay(events);
    const read = (identity, scope, path) => generationWriter.readPublic(runtime, identity, scope, path);
    const readTrigger = identity => generationWriter.readLedger(runtime, identity)?.triggerState ?? runtime.triggerState(identity);

    function checkSchema(manifest, spec) {
        for (const field of Object.values(spec.paths ?? {})) {
            if (!manifest.scopes.includes(field.scope ?? 'swipe')) throw new Error('Undeclared schema scope');
        }
    }
    function registerPackage(input) {
        active();
        const manifest = validateManifest(input);
        if (manifest.id === generationWriter.reservedOwner) throw new Error('Reserved generation owner');
        const previous = installed.get(manifest.id);
        if (previous && JSON.stringify(previous) === JSON.stringify(manifest)) return previous;
        resolvePackages([...installed.values(), manifest]);
        if (manifest.schemas.length > 1) throw new Error('Expected one aggregate schema per package');
        if (manifest.schemas.length) {
            checkSchema(manifest, manifest.schemas[0]);
            registry.register(manifest.id, manifest.schemas[0]);
        }
        installed.set(manifest.id, manifest);
        const stored = saved?.[manifest.id];
        if (stored?.digest === manifest.digest && Array.isArray(stored.capabilities)) {
            for (const cap of stored.capabilities) {
                if (manifest.capabilities.includes(cap)) grants.grant(manifest, cap);
            }
        }
        return manifest;
    }
    function registerSchema(owner, spec) {
        active();
        const manifest = installed.get(owner);
        if (!manifest) throw new Error('Register the owner package first');
        checkSchema(manifest, spec);
        registry.register(owner, spec);
    }
    function propose(proposal) {
        active();
        if (!permitted(proposal?.owner, 'state.write')) {
            return Object.freeze({ ok: false, code: 'CAPABILITY_DENIED', message: 'Missing state.write grant' });
        }
        if (generationWriter.rejectLedgerAccess(proposal.commands)) return Object.freeze({ ok: false, code: 'CAPABILITY_DENIED' });
        return runtime.propose(proposal);
    }
    // Watch projections by value so changes in another branch can notify shared-scope readers.
    function subscribe(identity, scope, path, listener) {
        active();
        if (typeof listener !== 'function') throw new TypeError('Expected listener');
        let previous = JSON.stringify(read(identity, scope, path));
        return bus.on('TRANSACTION_COMMITTED', event => {
            let value;
            try { value = read(identity, scope, path); }
            catch (error) { if (error.code !== 'TOMBSTONED') throw error; }
            const next = JSON.stringify(value);
            if (next === previous) return;
            previous = next;
            listener(value, event);
        });
    }
    function savePermissions() {
        // Keep grants for packages that have yet to re-register in this browser session.
        saved = { ...saved };
        for (const id of installed.keys()) delete saved[id];
        Object.assign(saved, grants.snapshot());
        saveGrants?.(structuredClone(saved));
    }
    function packageLoreOverlays() {
        const ordered = resolvePackages([...installed.values()]);
        const overlays = [];
        for (const manifest of ordered) {
            for (const overlay of manifest.overlays) {
                if (overlay.target !== undefined && overlay.target !== 'lore') continue;
                overlays.push({ owner: manifest.id, ...overlay });
            }
        }
        return overlays;
    }
    function projectCatalog(catalogOrId, { identity, overlays = [], activeProfiles, activeOverlays } = {}) {
        active();
        const catalog = typeof catalogOrId === 'string' ? catalogs.get(catalogOrId) : catalogOrId;
        if (!catalog) throw new Error('Unknown lore catalog: ' + catalogOrId);
        const id = identity ? identityOf(identity) : null;
        if (id) runtime.read(id, 'swipe');
        const readState = id ? (scope, path) => runtime.read(id, scope, path) : undefined;
        return applyOverlays(catalog, [...packageLoreOverlays(), ...overlays], {
            readState,
            activeProfiles,
            activeOverlays,
        });
    }
    const lore = Object.freeze({
        registerCatalog(id, rawInput) {
            active();
            if (catalogs.has(id)) throw new Error('Duplicate lore catalog: ' + id);
            const catalog = createCatalog(id, rawInput);
            catalogs.set(catalog.id, catalog);
            return catalog;
        },
        getCatalog(id) {
            active();
            return catalogs.get(id);
        },
        projectCatalog,
        resolveActivation({
            catalog,
            catalogId,
            entries,
            identity,
            turnIndex,
            messages = [],
            overlays = [],
            activeProfiles,
            activeOverlays,
            vectorHits = [],
            branchTriggerState,
            chatId,
            branchRevision,
            swipeId = '',
            ...options
        } = {}) {
            active();
            let projection = null;
            let sourceEntries = entries;
            if (!sourceEntries) {
                projection = projectCatalog(catalog ?? catalogId, { identity, overlays, activeProfiles, activeOverlays });
                sourceEntries = projection.entries;
            }
            const id = identity ? identityOf(identity) : null;
            const resolvedRevision = id ? runtime.simulationRevision(id) : branchRevision;
            if (id) runtime.read(id, 'swipe');
            const priorState = branchTriggerState !== undefined
                ? branchTriggerState
                : (id ? readTrigger(id) : null);

            const result = runLoreActivation({
                entries: sourceEntries,
                chatId: id ? id.chatId : chatId,
                branchRevision: resolvedRevision,
                turnIndex,
                swipeId: id ? id.swipeId : swipeId,
                messages,
                branchTriggerState: priorState,
                vectorHits,
                ...options,
            });
            const preview = { ...result, nextTriggerState: { ...result.branchTriggerState,
                ...(id ? { messageId: id.messageId } : {}) } };
            if (!projection) return freezeData(preview);
            return freezeData({
                ...preview,
                overlays: {
                    appliedOverlays: projection.appliedOverlays,
                    skippedOverlays: projection.skippedOverlays,
                    provenance: projection.provenance,
                },
            });
        },
        commitTriggerState(identity, simulationRevision, nextTriggerState) {
            active();
            return runtime.commitTriggerState(identity, simulationRevision, nextTriggerState);
        },
        registerRuleProfile(profile) {
            active();
            const validated = validateRuleProfile(profile);
            resolveRuleProfiles([...ruleProfiles.values(), validated]);
            ruleProfiles.set(validated.id, validated);
            return validated;
        },
        listRuleProfiles() {
            active();
            return resolveRuleProfiles([...ruleProfiles.values()]);
        },
        applyDisplayPipeline(text, options = {}) {
            active();
            return runDisplayPipeline(text, {
                profiles: options.profiles ?? [...ruleProfiles.values()],
                ...options,
            });
        },
        applyPromptPipeline(text, options = {}) {
            active();
            return runPromptPipeline(text, {
                profiles: options.profiles ?? [...ruleProfiles.values()],
                ...options,
            });
        },
        getScopeVar(identity, scope, path = '', fallback = undefined, options = {}) {
            active();
            return projectScopeVar((s, p) => runtime.read(identity, s, p), scope, path, fallback, {
                registry,
                ...options,
            });
        },
        summarizeDiffs(options = {}) {
            active();
            return summarizeJournalDiffs(runtime.exportJournal(options.chatId), { registry, ...options });
        },
        formatDiffs: formatJournalDiffs,
        formatState(identity, scope = 'resolved', options = {}) {
            active();
            const state = runtime.read(identity, scope, options.path ?? '');
            return formatVisibleState(state, { registry, scope, ...options });
        },
        projectPrompt({
            identity,
            entries = [],
            scope = 'resolved',
            visibleState,
            stateFormat = 'yaml',
            includeDiffs = false,
            diffOptions = {},
            allowHidden = false,
            authorizedPaths = null,
            diffSummaries,
            ...options
        } = {}) {
            active();
            const resolvedState = visibleState !== undefined
                ? visibleState
                : (identity ? runtime.read(identity, scope) : undefined);
            const resolvedDiffs = diffSummaries !== undefined
                ? diffSummaries
                : (includeDiffs
                    ? summarizeJournalDiffs(runtime.exportJournal(identity?.chatId), {
                        registry,
                        ...(identity ? {
                            chatId: identity.chatId,
                            messageId: identity.messageId,
                            swipeId: identity.swipeId,
                        } : {}),
                        allowHidden,
                        authorizedPaths,
                        ...diffOptions,
                    })
                    : []);
            return buildPromptProjection({
                entries,
                visibleState: resolvedState,
                stateFormat,
                diffSummaries: resolvedDiffs,
                registry,
                allowHidden,
                authorizedPaths,
                ...options,
            });
        },
    });
    let activeChatId;
    const generation = createGeneration({ runtime, writer: generationWriter, active, lore, readTrigger,
        isSelected: identity => {
            const selected = activeSwipeByMessage.get(JSON.stringify([identity.chatId, identity.messageId]));
            return (!activeChatId || identity.chatId === activeChatId) && (!selected || selected === identity.swipeId);
        },
    });
    const widgetRelay = createWidgetRevisionRelay({ runtime, writer: generationWriter });
    const hasHostGrant = (owner, capability) => Boolean(
        permitted(owner, capability) || permitted(owner, toManifestCapability(capability)),
    );
    const widgetPreferences = createWidgetPreferences(widgetConfig.preferences);
    const mediaBroker = createMediaBroker(widgetConfig.media);
    const widgetBridge = createWidgetBridge({
        registry,
        readState: read,
        proposeState: proposal => widgetRelay.propose(propose, proposal),
        getHistory: options => summarizeJournalDiffs(runtime.exportJournal(options.chatId), { registry, ...options }),
        subscribeState: subscribe,
        getCurrentRevision: widgetRelay.currentRevision,
        getActiveSwipe: identity => activeSwipeByMessage.get(JSON.stringify([identity.chatId, identity.messageId])),
        preferences: widgetPreferences,
        mediaBroker,
        hasHostGrant,
        onResize: widgetConfig.onResize,
        onRequestSurface: widgetConfig.onRequestSurface,
        onStageInput: widgetConfig.onStageInput,
        onSubmitInput: widgetConfig.onSubmitInput,
        onToast: widgetConfig.onToast,
        onExportClipboard: widgetConfig.onExportClipboard,
        onExportDownload: widgetConfig.onExportDownload,
        rateLimits: widgetConfig.rateLimits,
        requireBoundSource: widgetConfig.requireBoundSource ?? Boolean(widgetConfig.domAdapter),
        requireConfirmation: widgetConfig.requireConfirmation,
        now: widgetConfig.now,
    });
    const widgetHost = createWidgetAppHost({
        bridge: widgetBridge,
        preferences: widgetPreferences,
        maxInlineFrames: widgetConfig.maxInlineFrames,
        domAdapter: widgetConfig.domAdapter,
        hasHostGrant,
        now: widgetConfig.now,
    });

    bus.on('CHAT_LOADED', event => {
        const nextChatId = event?.identity?.chatId;
        activeChatId = nextChatId;
        generation.invalidate('CHAT_LOADED', event?.identity);
        for (const m of widgetHost.listMounts()) {
            if (!nextChatId || m.chatId !== nextChatId) {
                widgetHost.unmount(m.mountId, 'chat-changed');
            }
        }
    });
    for (const type of ['MESSAGE_RECEIVED', 'MESSAGE_SWIPED']) {
        bus.on(type, event => {
            const id = event?.identity;
            if (!id) return;
            activeSwipeByMessage.set(JSON.stringify([id.chatId, id.messageId]), id.swipeId);
            generation.invalidate(type, id);
            widgetHost.unmountBySwipe(id.chatId, id.messageId, id.swipeId);
        });
    }
    bus.on('MESSAGE_EDITED', event => generation.invalidate('MESSAGE_EDITED', event.identity));
    bus.on('MESSAGE_DELETED', event => {
        const id = event?.identity;
        if (!id) return;
        generation.invalidate('MESSAGE_DELETED', id);
        for (const m of widgetHost.listMounts()) {
            if (m.chatId === id.chatId && m.swipeId === id.swipeId) {
                widgetHost.unmount(m.mountId, 'message-deleted');
            }
        }
    });

    const widgets = freezeData({
        registerWidget: widgetHost.registerWidget,
        listWidgets: widgetHost.listWidgets,
        mount(options = {}) {
            active();
            const branchRevision = options.branchRevision ?? (options.identity ? runtime.revision(options.identity) : 0);
            const initialState = options.initialState ?? (options.identity
                ? read(options.identity, 'resolved', '')
                : {});
            const route = { identity: options.identity };
            const mounted = widgetHost.mount({ ...options, branchRevision, initialState,
                postToWidget: widgetRelay.transport(route, options.postToWidget) });
            widgetRelay.prune(widgetBridge);
            widgetRelay.track(mounted, route);
            return mounted;
        },
        unmount: widgetHost.unmount,
        unmountAll: widgetHost.unmountAll,
        listMounts: widgetHost.listMounts,
        touchMount: widgetHost.touchMount,
        handleRpc: (envelope, context) => widgetRelay.handle(widgetBridge, envelope, context),
        bindSource(sessionId, source, postToWidget) {
            const route = widgetRelay.routeFor(sessionId);
            widgetBridge.bindSource(sessionId, source, route ? widgetRelay.transport(route, postToWidget) : postToWidget);
        },
        buildFrameDocument: widgetHost.buildFrameDocument,
        resolveMedia: mediaBroker.resolve,
        resolveMediaAsync: mediaBroker.resolveAsync,
        resolveMediaBytes: mediaBroker.resolveMediaBytes,
        preferences: widgetPreferences,
        capabilities: freezeData({
            SANDBOX_ATTR,
            WIDGET_CAPABILITIES,
            WIDGET_SURFACES,
            toManifestCapability,
            createCapabilityPolicy,
            checkCapability,
            buildWidgetCsp,
            validateSandboxAttribute,
            validateMediaSource,
        }),
        revokeSession: widgetBridge.revokeSession,
    });

    const api = Object.freeze({
        version: 2, engineVersion: ENGINE_VERSION,
        open: runtime.open, ancestry: runtime.ancestry, revision: runtime.revision,
        simulationRevision: runtime.simulationRevision, scopeRevision: runtime.scopeRevision, read, propose, subscribe,
        checkpoint: runtime.checkpoint, rollback: runtime.rollback, tombstone: runtime.tombstone,
        on: bus.on, createDice, registerPackage, registerSchema, packageDigest,
        lore,
        widgets,
        generation: generation.api,
        async exportPackage(owner, { manifest, data }) {
            active();
            if (!permitted(owner, 'package.export')) throw new Error('Missing package.export grant');
            const detached = JSON.parse(canonicalJSON({ manifest, data }));
            detached.manifest.digest = await packageDigest(detached);
            const text = canonicalJSON(detached);
            await importPackage(text);
            return text;
        },
        async importPackage(text) {
            const bundle = await importPackage(text);
            registerPackage(bundle.manifest);
            return bundle;
        },
        grant(id, capability) {
            active();
            grants.grant(installed.get(id), capability);
            savePermissions();
        },
        revoke(id, capability) {
            active();
            const changed = grants.revoke(id, capability);
            if (changed) {
                if (capability === undefined) widgetHost.unmountByPackage(id, 'grants-revoked');
                else if (capability === 'state.read') widgetBridge.revokeRead(id);
                savePermissions();
            }
            return changed;
        },
        lockfile: () => createLockfile([...installed.values()], grants),
        migrateSchema: registry.migrate, importV1Journal,
    });
    return Object.freeze({ api, lifecycle, activateChat: runtime.activateChat, dispose() { disposed = true; widgetHost.unmountAll('host-disposed'); bus.dispose(); } });
}
