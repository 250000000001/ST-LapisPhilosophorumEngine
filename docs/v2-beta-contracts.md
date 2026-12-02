# LPE `v2-beta` Architecture & Integration Contracts (Stage 1 + Stage 2a + Stage 2b + Stage 2c)

- **Engine Version:** `2.0.0-beta.1` (`ENGINE_VERSION` in [resolver.js](../src/v2/packages/resolver.js))
- **Current status** - Stage 1 kernel, Stage 2a lore, and Stage 2b widget primitives with pre-2c hardening. SillyTavern still uses the v1 renderer and prompt pipeline. Stage 2c exposes the Accepted Generation coordinator.
- **Stage 3 complete** - `ST-LPE-RPG`, `ST-LPE-Dynamic-Memory`, `ST-LPE-Custom-Panel`, and `ST-LPE-Creator-Studio` have companion adapters on their `v2-beta` branches. The importable World & Weather bundle lives in `packages/world-weather-2d/`. The five-package coexistence test and the isolated port-8010 multi-extension HTTP and byte-serving gate passed.

---

## 1. Scope & Ecosystem Split

### Core Modules Owned by `ST-LapisPhilosophorumEngine` (Stage 1 + Stage 2a + Stage 2b + Stage 2c)
| Layer | Files | Responsibility |
| :--- | :--- | :--- |
| Runtime | `src/v2/runtime/` (`revisions.js`, `scopes.js`, `journal.js`, `checkpoints.js`, `transaction.js`) | Revisioned append-only journal, immutable swipe/branch ancestry, bounded checkpoints + replay, 5-scope isolation & persistence gates, atomic single-writer transactions |
| Schema | `src/v2/schema/` (`paths.js`, `coercion.js`, `formulas.js`, `registry.js`) | RFC 6901 JSON Pointer / dot-path / segment-array paths (CJK & Unicode safe), prototype-pollution guard, forgiving coercion with warnings, protected/read-only enforcement, cycle-safe formula DAG, MVU/JSON Patch/LPE delta command normalization |
| Rules | `src/v2/rules/` (`dice.js`, `eventBus.js`) | Stream-isolated deterministic seeded PRNG (`Mulberry32` + FNV-1a) with audit receipts; bounded FIFO lifecycle bus with revision-stamped frozen payloads |
| Packages | `src/v2/packages/` (`manifest.js`, `resolver.js`, `lockfile.js`, `grants.js`, `importer.js`) | Strict JSON manifest validator, dependency/semver & conflict resolver, immutable lockfile builder, digest-pinned capability grants/revocation, SHA-256 data-only package importer |
| V1 Compat | `src/v2/compat/v1Journal.js` | Non-destructive reader for `lpe_state` / `vexa_state`, `lpe_uid` / `vexa_uid` stamps, checkpoints, orphaned entries, and `card_vars` / `cardVars` |
| Lore (Stage 2a) | `src/v2/lore/` (`catalog.js`, `activation.js`, `displayPipeline.js`, `promptProjection.js`) | Immutable lorebook catalog & package overlays, branch-scoped deterministic activation/sticky/cooldown/RNG engine, ordered streaming-safe display vs. prompt transforms, read-only state/diff prompt projections |
| Widgets (Stage 2b) | `src/v2/widgets/` (`capabilities.js`, `mediaBroker.js`, `preferences.js`, `bridge.js`, `appHost.js`) | Opaque `sandbox="allow-scripts"` widget host, strict CSP & capability policy, safe/digest-pinned media broker, package/chat/swipe-scoped preferences & drafts, revision-pinned `window.LPECard` (`window.VexaCard` alias) RPC bridge, bounded LRU mount surfaces |
| Generation (Stage 2c) | `src/v2/generation/` | Read-only prompt composition, single-pass output grammar, producer arbitration, and atomic accepted turns |
| Host & ST | `src/v2/index.js`, `src/v2/sillyTavern.js`, `index.js` | Capability-enforcing host (`createHost`) and SillyTavern adapter (`installV2`) exposing frozen `window.__lpeV2Api` alongside `window.__lpeApi` |

### Non-Breaking V1 Coexistence & Storage Slots
- `index.js` keeps `window.__lpeApi` (`version: 1`) untouched and attaches `window.__lpeV2Api` (`version: 2`).
- `window.__lpeDispose()` / `window.__vexaStateEngineDispose()` unbinds all SillyTavern v2 listeners, deletes `window.__lpeV2Api`, and disposes the host.
- If persisted `extensionSettings.lpe_v2_kernel` is corrupt or v2 initialization fails, `installV2` reports via `onHostError`, leaves the stored payload untouched, omits `window.__lpeV2Api`, and preserves full v1 behavior.
- SillyTavern persistence keys used by v2:
  - `extensionSettings.lpe_v2_kernel` holds digest grants and current `character`/`global` heads. Legacy settings event arrays migrate lazily as their chats are opened.
  - `chatMetadata.lpe_v2_kernel` holds `{ id, file, characterId?, root, journal }`. Each journal stores `{ checkpoint?, events }` with a chat-local sequence. The injectable adapter provides synchronous `read(chatId)` and `write(chatId, record, sharedHeads, expectedSequence)`. The default adapter queues SillyTavern saves. Durable atomicity across chat files and settings requires a storage adapter that provides it.
  - `message.lpe_v2_kernel` — `{ chatId, messageId, swipes, parent, characterId? }` (top-level message field so SillyTavern swipe-metadata replacements do not strip branch IDs)

### Explicitly Out of Current Core Scope
- `ST-LPE-RPG` (separate companion extension for simulation logic)
- `ST-LPE-Custom-Panel` (separate companion extension for UI/skins/drafts)
- `ST-LPE-Creator-Studio` (separate companion extension for authoring/export workbench)
- **2D World & Weather** (importable data-only v2 package; not hardcoded into core)

---

## 2. `window.__lpeV2Api` Surface & Semantics

`window.__lpeV2Api` is a deeply frozen adapter object returned by `installV2()` combining `createHost().api` and `bindMessage(index)`.

### Identity & Branching
- **Identity shape:** `{ chatId, messageId, swipeId, characterId? }`
  - Each ID must be a non-empty trimmed string (`<= 512` chars).
  - Once a branch is opened, `characterId` is immutable for that branch (`Immutable character identity`).
  - `bindMessage(index)` assigns durable `st-chat:*`, `st-message:*`, and `st-swipe:*` UUIDs and derives `characterId` from `ctx.characters[ctx.characterId].avatar` in non-group chats (`groupId == null`). Duplicate/copied messages or copied chats automatically receive new branch identities.
- **`version`**: `2`
- **`engineVersion`**: `'2.0.0-beta.1'`
- **`bindMessage(index)`** walks the transcript prefix from a stable Turn-0 branch. New messages pin the active predecessor revision. New alternatives reuse their message's pinned parent.
- **`open(identity, ancestor?)`**: Opens a branch at revision `0`. When `ancestor` (`identity` or `{ identity, revision }`) is given in the same `chatId`, forks its `swipe` projection at that revision. Idempotent if the branch is already open.
- **`ancestry(identity)`**: Returns `{ identity, revision }` or `null`.
- **`revision(identity)`** returns the transaction counter. **`simulationRevision(identity)`** is the counter used for story RNG. Durable state commits and rollbacks advance it. Ephemeral-only commits and accepted lore-trigger events leave it fixed.
- **`scopeRevision(identity, scope)`**: Returns branch revision for `'ephemeral'`/`'swipe'`, or bucket integer revision (`0` if unwritten) for `'chat'`/`'character'`/`'global'`.

### Five Scopes & Persistence Policy Gates
Ordered narrowest-to-widest (the precedence order used by `'resolved'` reads):
1. **`ephemeral`**: Branch-local (`[chatId, messageId, swipeId]`). Never serialized into journal `states` or `checkpoint()` snapshots. Suitable for UI drafts, hover state, and transient previews.
2. **`swipe`**: Branch-local (`[chatId, messageId, swipeId]`). Recorded per branch revision in `history`, restored on `rollback()`, and isolated across sibling swipes.
3. **`chat`**: Shared across all messages/swipes with the same `chatId`. Requires `expectedScopeRevision` (or `expectedScopeRevisions.chat`) on write.
4. **`character`**: Shared across chats matching `identity.characterId` (omitted when `characterId` is absent). Requires both `state.write` + `persist.character` grants and `expectedScopeRevision`.
5. **`global`**: Shared across the user session. Requires both `state.write` + `persist.global` grants and `expectedScopeRevision`.

### State Reads, Atomic Transactions, Observers & Recovery
- **`read(identity, scope, path = '')`**: Returns deeply frozen canonical JSON at `path` or `undefined`. Throws `TOMBSTONED` on deleted branches. With `scope = 'resolved'`, scalar/array values return the narrowest defined scope; plain objects merge defaults from wider scopes in order `ephemeral -> swipe -> chat -> character -> global`.
- **`propose(proposal)`**: Single authoritative atomic transaction path.
  ```js
  api.propose({
      identity,
      owner: 'pkg-id',
      key: 'unique-idempotency-key',
      expectedRevision: api.revision(identity),
      scope: 'swipe', // optional default command scope
      expectedScopeRevision: 0, // or expectedScopeRevisions: { chat: 0, global: 2 }
      commands, // single command, command array, or LPE/v1 delta envelope
  });
  ```
  - Enforces `state.write` grant on `owner` (`CAPABILITY_DENIED`), plus `persist.character` / `persist.global` (`PERSISTENCE_DENIED`).
  - Rejects duplicate keys (`DUPLICATE_KEY`), retired branches (`TOMBSTONED`), branch mismatch (`STALE_REVISION`), shared-scope mismatch (`STALE_SCOPE`), unopened branches (`UNKNOWN_BRANCH`), re-entrant writes (`BUSY`), and invalid payloads (`INVALID_PROPOSAL`).
  - Partial multi-scope failures roll back all drafts, revision bumps, scope bumps, and idempotency keys; failed `persist()` callbacks leave store state unchanged.
  - Returns frozen `{ ok: true, revision, sequence, warnings }` or `{ ok: false, code, message, revision? }`.
  - **Re-entrancy constraint:** Because transactions hold an exclusive write lock, calling `propose`, `open`, `rollback`, or `tombstone` synchronously inside `TRANSACTION_COMMITTED` or `subscribe()` fails with `BUSY`. Defer reactive follow-up writes asynchronously (e.g., `queueMicrotask` / `setTimeout`).
- **`subscribe(identity, scope, path, listener)`**: Observes `TRANSACTION_COMMITTED` and invokes `listener(value, event)` when canonical JSON at `(identity, scope, path)` changes (passes `undefined` if branch is tombstoned). Returns unsubscribe function.
- **`checkpoint(chatId?)`** returns a frozen version-2 snapshot with branch heads, the latest 32 revisions per branch, ancestry anchors referenced by descendants, and the latest 64 idempotency keys per branch. The SillyTavern adapter compacts after 64 suffix events and restores with checkpoint plus suffix. Expired, unpinned revisions are unavailable for rollback. Ephemeral values are excluded.
- **`rollback(identity, { expectedRevision, toRevision, key })`**: Appends a `rollback` event restoring `swipe` state to `toRevision` (with newly registered owner defaults merged).
- **`tombstone(identity, { expectedRevision, key })`**: Appends a `tombstone` event permanently retiring the branch/swipe ID across array reindexing and journal replay.

### Path, Command & Schema Semantics
- **Paths (`src/v2/schema/paths.js`):** Accepts RFC 6901 JSON Pointer (`/a~1b/0`), dot-path (`a.b`), or key array (`['a.b', '角色/1~0']`). Supports CJK, emoji, and empty segments (`<= 64` segments); rejects invalid `~` escapes and `__proto__`/`prototype`/`constructor`.
- **Command Normalization (`normalizeCommands`, max `256` commands):**
  - RFC 6902 ops: `add`, `replace`, `remove`, `test`, `move`, `copy`
  - MVU / LPE ops: `insert` (normalized to `add`), `delta`, `set`
  - Grouped envelope: `{ scope?, set?: {...}, delta?: {...}, insert?: {...}, unset?: [...] }`
  - Legacy v1 direct sections: `world`, `inv` (`inv`, `titles`, `status`), `story_notes` (`threads`, `seeds`, `motives`, `horizon`, `GremlinNote`, `heckle`), `tracks` (`main`, `tracks`, `history`), `arc` (`info`, `timeline`, `ki`, `sho`, `ten`, `ketsu`)
- **Coercion and protected paths** in `src/v2/schema/coercion.js` and `registry.js`.
  - Ownership uses scope and canonical pointer. Same-scope claims by different packages cannot overlap. One owner can declare typed descendants under its own container. Duplicate or ambiguous wildcard claims are rejected. Distinct scopes may reuse a prefix. Formula dependencies resolve in their declared scope.
  - Types: `number`, `integer`, `string`, `boolean`, `object`, `record`, `array`, `null`, `json`.
  - Forgiving coercions emit structured `{ code, path }` warnings: `numeric-string`, `clamped`, `boolean-string`, `enum-normalized`.
  - Writes are rejected on undeclared paths, wrong owner, wrong scope, wildcard `*` templates (when targeted directly as literal), any `_`-prefixed key, or any ancestor/descendant of a `readOnly`, `protected`, or formula-derived path.
  - Derived `formulas`: `sum`, `difference`, `product`, `ratio`, `min`, `max` (`precision` `0..12`, max `32` deps, max `256` formulas). Cyclic registrations fail atomically leaving no schema changes.

### Lifecycle Bus & SillyTavern Event Mapping
`on(type, listener)` registers listeners on `createEventBus({ limit: 256 })` and returns an idempotent unsubscribe function. Payloads are frozen canonical JSON carrying non-negative integer `revision`. Nested emits drain FIFO up to `limit` (`256`) per top-level drain.

| `LIFECYCLE_EVENTS` Name | Trigger Source in `sillyTavern.js` / Host | Payload Shape |
| :--- | :--- | :--- |
| `CHAT_LOADED` | ST `CHAT_CHANGED` | `{ type, revision, simulationRevision, branchId, identity }` with Turn-0 fallback |
| `GENERATION_BEFORE` | ST `GENERATION_STARTED` | `{ type, revision, simulationRevision, branchId, identity }` with Turn-0 fallback |
| `LORE_RESOLVE` | ST `WORLDINFO_ENTRIES_LOADED` | `{ type, revision, identity? }` |
| `MESSAGE_RECEIVED` | ST `MESSAGE_RECEIVED` (binds message) | `{ type, revision, identity? }` |
| `MESSAGE_SWIPED` | ST `MESSAGE_SWIPED` (binds swipe) | `{ type, revision, identity? }` |
| `MESSAGE_EDITED` | ST `MESSAGE_EDITED` (binds message) | `{ type, revision, identity? }` |
| `MESSAGE_DELETED` | ST `MESSAGE_DELETED` / `MESSAGE_SWIPE_DELETED` (reconciles & tombstones missing swipes) | `{ type, revision, identity? }` |
| `TRANSACTION_COMMITTED` | Host `onCommit` for non-`open` events (`commit`, `rollback`, `tombstone`, `trigger`) | `{ type, revision, identity, sequence, kind, key }` |

### Deterministic Seeded PRNG (`createDice`)
```js
const dice = api.createDice({ chatId, branchRevision, ruleId, sequence, swipeId = '' });
const roll = dice.roll(20, 'combat');
const reroll = dice.reroll(roll);
const log = dice.receipts();
```
- Uses FNV-1a seed hashing + `Mulberry32` + unbiased modulo rejection sampling (`1..sides`, `sides` integer in `1..2^32`).
- Isolated per `stream` name so auxiliary rolls on other streams never perturb main stream results.
- Every receipt is frozen: `{ chatId, branchRevision, ruleId, sequence, swipeId, stream, sides, draw, value, rerollOf }`.

### Packages, Capabilities, Digest & V1 Compat
- **Manifest Schema (exact 12 fields required by `validateManifest`):**
  - `id`: `/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/` (`<= 128` chars)
  - `version`: semver (`1.2.3`, optional `-pre` and `+build`)
  - `digest`: `'sha256:<64 lowercase hex>'`
  - `engine`: semver range (`*`, exact, `^version`, or `~version`; must match `ENGINE_VERSION` `'2.0.0-beta.1'`)
  - `provides`, `conflicts`, `capabilities`, `scopes`: unique arrays of valid identifiers (`scopes` subset of `['swipe', 'chat', 'character', 'global', 'ephemeral']`)
  - `requires`: `{ [featureId]: semverRange }`
  - `schemas`, `overlays`, `uiMounts`: arrays of plain JSON records (`schemas` allows at most `1` aggregate schema object during `registerPackage`)
- **Host Methods:**
  - `registerPackage(manifest)` / `registerSchema(owner, spec)` / `migrateSchema(owner, fromVersion, data)`
  - `packageDigest({ manifest, data })` (async SHA-256 over canonical JSON without `manifest.digest`)
  - `exportPackage(owner, { manifest, data })` (async; requires `package.export` grant)
  - `importPackage(text)` (async; `<= 4 MiB` canonical JSON `{ manifest, data }` verification + `registerPackage`)
  - `grant(id, capability)` / `revoke(id, capability?)` / `lockfile()` (`{ format: 1, engineVersion, packages }`)
  - `importV1Journal(input?, messages?, context?)` -> `{ checkpoint, swipes, active, swipe, chat: { card_vars }, warnings }`

---

## 3. Companion & Package Integration Contracts

All companion extensions and external packages interact exclusively through `window.__lpeV2Api` without importing `src/v2/` internals directly.

### A. `ST-LPE-RPG` (Simulation Companion — `loading_order: 96`)
- **Namespace & Scopes:** Registers `/rpg` paths across `swipe` (combat HP/status/turn RNG receipts), `chat` (campaign quest flags, party state), and optionally `character` (persistent sheet profile).
- **Manifest Profile:**
  ```json
  {
    "id": "st-lpe-rpg",
    "version": "1.0.0",
    "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    "engine": "^2.0.0-beta.1",
    "provides": ["sim.rpg"],
    "requires": {},
    "conflicts": [],
    "capabilities": ["state.write", "persist.character"],
    "scopes": ["swipe", "chat", "character"],
    "schemas": [{
      "version": 1,
      "paths": {
        "/rpg": { "scope": "swipe", "type": "object" },
        "/rpg/hp": { "scope": "swipe", "type": "integer", "min": 0, "default": 100 },
        "/rpg/maxHp": { "scope": "swipe", "type": "integer", "min": 1, "default": 100 },
        "/rpg/hpRatio": { "scope": "swipe", "type": "number" },
        "/rpg/receipts": { "scope": "swipe", "type": "array", "default": [] },
        "/rpg/receipts/*": { "scope": "swipe", "type": "json" },
        "/rpg/quests": { "scope": "chat", "type": "record", "default": {} },
        "/rpg/profile": { "scope": "character", "type": "object", "default": {} }
      },
      "formulas": [
        { "path": "/rpg/hpRatio", "op": "ratio", "deps": ["/rpg/hp", "/rpg/maxHp"], "precision": 3 }
      ]
    }],
    "overlays": [],
    "uiMounts": []
  }
  ```
- **Execution Rules:**
  - Deterministic checks must use `api.createDice({ chatId, branchRevision: api.simulationRevision(identity), ruleId, sequence, swipeId })` and commit resulting state changes + `receipts()` inside one atomic `api.propose(...)`.
  - Follow-up simulation rules triggered by `TRANSACTION_COMMITTED` must schedule async microtasks/tasks and pass fresh `expectedRevision` / `expectedScopeRevision` + idempotency `key`.

### B. `ST-LPE-Custom-Panel` (UI / Skins / Drafts Companion — `loading_order: 98`)
- **Namespace & Scopes:** Owns `/ui/custom-panel/*` with `ephemeral` for transient editor drafts, tab filters, and unsaved CSS/skin previews; `chat` for per-chat panel layout; `global` for user-approved saved themes (gated by `persist.global`).
- **Manifest Profile:** `id: "st-lpe-custom-panel"`, `provides: ["ui.custom-panel"]`, `scopes: ["ephemeral", "chat", "global"]`, `capabilities: ["state.write", "persist.global"]`.
- **Rendering, Mounts & Draft Hygiene:**
  - Mounts UI surfaces (`inline`, `drawer`, `modal`, `fullscreen`) through `api.widgets.registerWidget(...)` + `api.widgets.mount(...)`, keeping iframes strictly sandboxed (`sandbox="allow-scripts"`) with capability-scoped `readPaths` / `proposePaths`.
  - Transient panel drafts, tab selection, and per-swipe UI wizards use `LPECard.prefs` (`ephemeral` / `draft` scoped by `(packageId, chatId, swipeId)`) and global theme prefs use `packageGlobal` (never raw `localStorage`).
  - Reads merged state via `api.read(id, 'resolved', '')` or `LPECard.readState(...)` and listens to `api.subscribe(id, 'resolved', ...)` + `CHAT_LOADED` / `MESSAGE_SWIPED` / `MESSAGE_DELETED`; must never mutate another package's owned paths directly.

### C. `ST-LPE-Creator-Studio` (Privileged Authoring / Export Workbench — `loading_order: 96`)
- **Namespace & Scopes:** Uses `ephemeral` for workspace validation/preview buffers and `chat` for project metadata; requires explicit user grant for `package.export` (plus `state.write` for studio workspace state).
- **Workflow Contract:**
  - Uses `api.importV1Journal(metadata, messages, ctx)` and `api.migrateSchema(owner, fromVersion, data)` to preview v1/Vexa state migrations non-destructively before any commit.
  - Builds data-only `.json` bundles via `api.exportPackage('st-lpe-creator-studio', { manifest, data })` (computes canonical SHA-256 `digest` and self-verifies via `importPackage`).
  - Audits installed packages, dependency graph, and active capabilities via `api.lockfile()` and user-initiated `api.grant` / `api.revoke`.

### D. Importable `2D World & Weather` v2 Package (Data-Only Package)
Implemented strictly as an importable JSON package (`{ manifest, data }`) — **not** hardcoded into `src/v2/`.

- **Mutual Exclusion & Conflict Groups:**
  - Competing world/map datasets share `provides: ["dataset.world-2d"]` so installing a second 2D map pack fails cleanly with `Conflicting provider: dataset.world-2d`.
  - Add-on weather/biome packs that cannot coexist declare `"conflicts": ["weather.engine"]` or `"conflicts": ["dataset.world-2d"]` (checked symmetrically regardless of registration order).
- **Concrete Package Manifest:**
  ```json
  {
    "id": "world-weather-2d",
    "version": "1.0.0",
    "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    "engine": "^2.0.0-beta.1",
    "provides": ["dataset.world-2d", "weather.engine"],
    "requires": {},
    "conflicts": [],
    "capabilities": ["state.write"],
    "scopes": ["ephemeral", "swipe", "chat"],
    "schemas": [{
      "version": 1,
      "paths": {
        "/world2d": { "scope": "swipe", "type": "object" },
        "/world2d/day": { "scope": "swipe", "type": "integer", "min": 1, "default": 1 },
        "/world2d/hour": { "scope": "swipe", "type": "integer", "min": 0, "max": 23, "default": 8 },
        "/world2d/minute": { "scope": "swipe", "type": "integer", "min": 0, "max": 59, "default": 0 },
        "/world2d/x": { "scope": "swipe", "type": "integer", "default": 0 },
        "/world2d/y": { "scope": "swipe", "type": "integer", "default": 0 },
        "/world2d/weather": { "scope": "swipe", "type": "string", "enum": ["Clear", "Rain", "Storm", "Fog", "Snow"], "default": "Clear" },
        "/world2d/intensity": { "scope": "swipe", "type": "number", "min": 0, "max": 1, "default": 0 },
        "/world2d/seasonMinutes": { "scope": "swipe", "type": "integer" },
        "/world2d/map": { "scope": "chat", "type": "object" },
        "/world2d/map/datasetId": { "scope": "chat", "type": "string", "readOnly": true, "default": "world-weather-2d" },
        "/world2d/map/discovered": { "scope": "swipe", "type": "array", "default": [] },
        "/world2d/map/discovered/*": { "scope": "swipe", "type": "string" },
        "/world2d/viewport": { "scope": "ephemeral", "type": "object" },
        "/world2d/viewport/zoom": { "scope": "ephemeral", "type": "number", "min": 0.25, "max": 4, "default": 1 }
      }
    }],
    "overlays": [
      { "id": "world2d-weather-context", "target": "lore", "path": "/world2d" }
    ],
    "uiMounts": [
      { "id": "world2d-minimap", "slot": "hud-atlas", "scope": "resolved", "path": "/world2d" }
    ]
  }
  ```
- **Calendar & Weather Hook Semantics:**
  - Calendar time (`day`, `hour`, `minute`) and current `weather`/`intensity` live in `swipe` so sibling swipes explore divergent weather/travel outcomes and `rollback()` restores prior weather identically.
  - Narrative fog-of-war and `map/discovered` live in `swipe` and roll back with the story. Reserve `chat` for campaign-wide settings such as the selected dataset that intentionally survive alternative swipes.
  - Camera pan/zoom (`viewport`) lives in `ephemeral` so UI zoom never pollutes journal history or checkpoints.
  - Weather transition hooks bind to `MESSAGE_RECEIVED` / `MESSAGE_SWIPED` (async proposal after `bindMessage`), draw stochastic rolls via `api.createDice({ chatId, branchRevision, ruleId: 'world-weather-2d.forecast', sequence, swipeId })`, and write `swipe` changes atomically.

---

## 4. Stage 2a lore, Stage 2b widgets, and Stage 2c accepted generations

### Stage 2a `api.lore` Exports (`src/v2/lore/` + `src/v2/index.js`)
- `lore.registerCatalog(id, rawInput)` / `lore.getCatalog(id)` — ingests SillyTavern World Info arrays or `{ entries }` maps into deeply frozen immutable catalogs preserving `sourceIndex`, `selectiveLogic` (`0..3`), `sticky`, `cooldown`, `delay`, `probability`, `vectorized`, recursion flags, and inclusion groups.
- `lore.projectCatalog(catalogOrId, { identity?, overlays?, activeProfiles?, activeOverlays? })` — applies package-owned `manifest.overlays` (ordered deterministically via `resolvePackages`) plus explicit overlays, enforcing `conflictGroup` / `conflicts` / `requires` and declarative JSON `when` predicates against read-only scoped state.
- `lore.resolveActivation({ catalog?, catalogId?, entries?, identity?, turnIndex, messages?, overlays?, activeProfiles?, activeOverlays?, vectorHits?, branchTriggerState?, defaultScanDepth?, maxRecursionDepth?, maxTokens?, maxChars? })` — returns deeply frozen `{ entries, trace, warnings, budget, nextTriggerState, branchTriggerState, overlays? }` using `createDice` keyed by `(chatId, branchRevision, 'lore:' + entryId, turnIndex, swipeId)` with branch-isolated sticky/cooldown tracking inherited across ancestry without cross-swipe leakage.
- Lore previews return `nextTriggerState` without changing future previews. Standalone lore consumers can call `lore.commitTriggerState(identity, simulationRevision, nextTriggerState)`. Stage 2c journals the composed trigger state in its accepted transaction. The result is journaled and follows checkpoint, fork, and rollback semantics. Use `api.simulationRevision(identity)` for the RNG seed's `branchRevision` field.
- `lore.registerRuleProfile(profile)` / `lore.listRuleProfiles()` — registers validated ordered regex rule profiles with `conflictGroup`, `conflicts`, and `requires` guards.
- `lore.applyDisplayPipeline(text, options?)` / `lore.applyPromptPipeline(text, options?)` — executes ordered `display` vs. `prompt` passes with `roles`, `minDepth`/`maxDepth`, and `runOnEdit` filtering; folds or strips complete and streaming-incomplete `<UpdateVariable>`, `<update>`, `<lpe_tail>`, and `<vexa_tail>` blocks; extracts typed widget mount descriptors (`{ mountId, tag, depth, placement, payload }`) at `depth <= widgetMaxDepth` (`2`) while stripping historical widgets at `depth > widgetMaxDepth` (`>= 3`).
- V2 regex profiles and regex lore keys reject nested or ambiguous repetition, backreferences, and lookaround. User-defined regexes evaluate at most 8,192 characters per call and the display/prompt pipeline runs at most 256 rules per pass. These are conservative static limits. The v1 host-realm `src/ejsEngine.js` evaluator remains legacy compatibility only and is outside the v2 security boundary.
- `lore.getScopeVar(identity, scope, path?, fallback?, options?)` / `lore.formatState(identity, scope?, options?)` / `lore.summarizeDiffs(options?)` / `lore.formatDiffs(summaries, options?)` / `lore.projectPrompt(options?)` — read-only, CJK-safe template and prompt projections stripping `_`-prefixed and schema-marked `hidden`/`internal` paths unless explicitly authorized via `allowHidden` or `authorizedPaths`.

### Stage 2b `api.widgets` Exports (`src/v2/widgets/` + `src/v2/index.js`)
- **Sandbox & CSP Invariants:**
  - Every iframe descriptor strictly enforces `sandbox="allow-scripts"` only (forbids `allow-same-origin`, `allow-forms`, `allow-popups`, `allow-top-navigation`, `allow-modals`).
  - Default CSP is `default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; media-src 'none'; worker-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none';`. A live media grant lets frames render broker-delivered raster data URLs. Direct remote assets and fonts are blocked.
  - Iframe bootstrap exposes frozen `window.LPECard` (v2 async API + v1 `getState` / `getPath` / `getVars` / `getVar` / `setVar` / `patchVars` / `fillInput` / `onStateChange` / `onVarsChange` shims) and non-breaking alias `window.VexaCard = window.LPECard`, with zero `Math.random()`, `localStorage`, `sessionStorage`, or `window.parent` DOM access.
- **Capabilities & Manifest Mapping:** `state.read`, `state.propose`, `prefs.read`, `prefs.write`, `media.resolve`, `ui.surface` (`inline`, `drawer`, `modal`, `fullscreen`), `host.stageInput` (manifest identifier `host.stage-input`), `host.submitInput` (manifest identifier `host.submit-input`; requires explicit `userGesture && confirmed` gate), `export.clipboard`, `export.download`.
- **Frozen `api.widgets` Surface:**
  - `widgets.registerWidget(def)` / `widgets.listWidgets(packageId?)` — registers HTML or bundle widgets with declared capabilities, `readPaths` / `proposePaths` prefixes, surfaces, and origins.
  - `widgets.mount(options)` / `widgets.unmount(mountId, reason?)` / `widgets.unmountAll(reason?)` / `widgets.listMounts(filter?)` / `widgets.touchMount(mountId)` — mounts frames with bounded LRU eviction (`maxInlineFrames`, default `6`), cryptographic session tokens, accessibility metadata (`ariaLabel`, `returnFocusTarget`, `reducedMotion`), automatic teardown on `CHAT_LOADED` / `MESSAGE_DELETED` / full package grant revocation and swipe changes.
  - `widgets.bindSource(sessionId, source, postToWidget?)` binds a frame once. `widgets.handleRpc(envelope, { source, userGesture, confirmed })` requires that source for bound sessions and for hosts with `requireBoundSource`. Only the host adapter supplies confirmation and gesture flags for submit and exports.
  - Bootstrap state, reads, history and subscription pushes share the same live grant, path-prefix, and hidden-field policy. History identity is pinned to the mounted chat/message/swipe. Read revocation unsubscribes the frame and clears its compatibility caches. Successful writes refresh the bridge's transaction revision.
  - `widgets.buildFrameDocument(widgetId, options?)` / `widgets.revokeSession(sessionId, reason?)`.
  - Widget media RPC uses `widgets.resolveMediaBytes(request)` (also `resolveMediaAsync`) and returns raster data URLs from inspected bytes. The fetch adapter omits credentials, caps bytes, revalidates visible redirects against the origin policy, rejects opaque redirects, and checks MIME, byte signatures, and any configured SHA-256 pin. Use host-configured origins you control. The browser cannot independently verify a hostname's resolved address. `resolveMedia` is a descriptor lookup for trusted host callers.
  - `widgets.preferences` — quota-bounded JSON storage partitioned by `ephemeral` (session), `draft` (`packageId`, `chatId`, `swipeId`), and `packageGlobal` (`packageId`).
  - `widgets.capabilities` — `SANDBOX_ATTR`, `WIDGET_CAPABILITIES`, `WIDGET_SURFACES`, `toManifestCapability`, `createCapabilityPolicy`, `checkCapability`, `buildWidgetCsp`, `validateSandboxAttribute`, `validateMediaSource`.

### Stage 2c `api.generation`

Stage 2c is an explicit coordinator. Call it from a trusted host adapter after opening or binding a Turn-0 or message/swipe identity. The Stage 4 SillyTavern adapter uses it for live prompts and replies. Lifecycle notifications fence pending v2 attempts on edits, swipe changes, chat switches, and deletion.

| Method | Contract |
| :--- | :--- |
| `parseEnvelope(text)` | Synchronously returns frozen `{ visibleText, reasoning, inlineSnapshot, lpeTail, updateVariable, textHash, hasGfxEnd, incomplete }`. The bounded parser handles the LPE and Vexa tags, GFX markers, legacy snapshots, and MVU blocks. Incomplete blocks never produce commands. `textHash` fingerprints the exact raw code units for correlation and is not a signature. |
| `stripHistory(messages)` | Returns detached assistant projections. System and user instructions preserve literal protocol tags. |
| `registerAdapter(id, adapter, { owner })` / `listAdapters()` | Installs a synchronous trusted package adapter and lists IDs. The adapter receives `(observation, { identity, generationId, seed, enableMvu, simulationRevision })` and returns normalized commands or an empty array. Commands stay within that package's granted schema. Core adapters are `inline_snapshot`, `inline_lpe`, `inline_mvu`, `clerk`, and `user_action`. |
| `registerAuthority({ scope, prefix, producerId, priority = 0 })` | Registers a durable-scope JSON Pointer prefix. Most specific prefix wins, then higher priority, then producer ID. The authority table is captured at begin. Unclaimed paths, rejected ownership/grants, and overlaps are traced. Within a producer, batches are ordered by idempotency key and commands keep their declared order. |
| `composePrompt({ identity, messages?, contributions?, lore?, profiles?, turnIndex?, includeDiffs?, maxChars?, maxTokens? })` | Returns frozen `{ identity, branchRevision, simulationRevision, sharedRevisions, messages, blocks, stagedTriggerState, activation, trace, budget }`. It sanitizes assistant history, applies prompt rules, projects visible state and recent diffs, and previews lore. It makes no journal writes. Pass `lore: { catalogId }` or another supported catalog/entries input to stage lore. |
| `beginGeneration({ identity, generationId?, mode = 'story', prompt?, enableMvu = false })` | Captures identity, branch and simulation revisions, shared-scope stamps, seed, and attempt metadata. `prompt` is the result of `composePrompt` for the same revisions. An omitted ID receives a UUID. Explicit modes are `story`, `preview`, and `quiet_review`. `retryProposal` creates a record with mode `retry`. |
| `processOutput({ generationId, text })` | Parses the output once per attempt, returns `{ ok, envelope, textHash }`, and stages the enabled inline observations for a story/retry. A different text invalidates the attempt. Reasoning, raw observations, and visible prose stay out of the journal. |
| `stageProposal({ generationId, producerId, idempotencyKey, identity, branchRevision, simulationRevision, sharedRevisions, textHash, observation })` | Stages a correlated proposal after output. Use the begin record's stamps and the output hash. `commands` is an alias for `observation`. `submitProposal(input)` defaults the producer to Clerk. A proposal that touches a shared bucket must carry its exact captured stamp. |
| `acceptGeneration(generationId, { textHash, currentText? })` | Rechecks identity and revisions, arbitrates, and commits once. Pass the current raw reply when available so an edit invalidates the attempt even without a lifecycle notification. The successful receipt includes the generation ID, transaction and simulation revisions, sequence, and producer receipts. A failed transaction publishes no partial changes. |
| `abortGeneration(generationId)` / `retryProposal(generationId, { generationId?, identity?, prompt?, enableMvu? } = {})` | Abort invalidates pending work. Retry uses a fresh attempt ID, revision snapshot, and optional recomposed prompt. Producers must submit fresh observations. |
| `getTrace(generationId?)` / `clearTrace()` | Reads or clears the host's latest 256 diagnostic records. Trace entries contain codes, identities and paths as applicable, without raw model/worker text. |

An accepted turn stores correlation metadata, producer receipts, and optional lore trigger state in a private swipe projection in the same transaction as the winning commands. This includes turns with zero domain writes. One accepted turn advances the simulation and transaction revisions once. Replay, sibling ancestry, and swipe rollback follow the existing journal rules. Hosts using Stage 2c pass the composed prompt to `beginGeneration` and **do not call `lore.commitTriggerState` separately**. Direct trigger commits remain available to standalone lore clients. Generation IDs are retained in a rolling 64-entry acceptance window. Rejected, preview, and quiet-review attempts never write their observations.

Built-in adapters accept JSON snapshots, structured legacy `<state:...>` snapshot sections, structured receipt directives and tracker proposal records, MVU patches when enabled, and compact JSON worker deltas. Numeric coercion, protected fields, scope grants, and ownership are checked by the existing writer. Legacy domain-specific reducer actions remain v1 behavior unless a package explicitly adapts them.

#### Dynamic Memory contribution

Dynamic Memory supplies typed contributions instead of mutating the prompt array. Each entry has `{ id, source, slot, priority, order, role, depth, content, dedupeKey, maxChars }`. Supported slots are `before_char`, `after_char`, `before_an`, `after_an`, `before_em`, `after_em`, `outlet`, `state`, `diffs`, `at_depth`, and `tail`. Defaults are `tail`, priority/order/depth `0`, role `system`, a source-and-ID dedupe key, and a 65,536-character per-block cap. Higher priority selects the winner for each dedupe key. Insertion uses slot, depth, priority, order, source, and ID. Prefix slots precede history, depth counts backward through admitted history, and `tail` follows it. The combined budget accounts for history, core, and contribution text with deterministic token estimates.

#### Creator Studio quiet review

Use `beginGeneration({ identity, mode: 'quiet_review' })` and `processOutput` for a background review. The result returns the parsed envelope for the Studio. Staging or accepting it returns `MODE_EXCLUDED` and never advances a story revision or commits lore. `preview` has the same write exclusion.

#### Rollout gate

The Stage 2b/2c real-browser gate passed in headless Chrome against the isolated SillyTavern on `127.0.0.1:8010` using a mock ST context. It verified opaque-origin isolation, browser CSP enforcement, cross-frame source binding, accepted-generation revision refresh followed by two consecutive writes, live grant revocation, and cross-chat teardown. The reproducible gate command is `node test/v2-browser-iframe-gate.mjs`.

### Stage 4 live SillyTavern cutover

| Setting | Default on `v2-beta` | Behavior |
| :--- | :--- | :--- |
| `v2RuntimeEnabled` | `true` | Uses v2 prompt composition, accepted replies, and inline widgets. Turn it off to resume v1 prompt, worker, and renderer processing with the legacy store. Both `window.__lpeApi` and the available `window.__lpeV2Api` stay published. |
| `v2EnableMvu` | `false` | Admits MVU proposals for `/card_vars` through accepted-generation arbitration. |
| `legacyEjsOptIn` | `false` | Allows deprecated automatic World Info and prompt EJS under v2 when `ejsEnabled` also permits it. Host-realm evaluation can run card code in the SillyTavern page. Opt in only for trusted cards. The first evaluation under this setting warns once per page session. V1 mode uses its existing EJS settings. |

The built-in `lpe-core` package provides `core.story`. It owns the swipe-scoped story schema and `/card_vars`. Installation grants its built-in state, preferences, media, and surface capabilities. Companion package grants remain explicit. Clerk owns the story sections, with specific authorities for the inline snapshot at `/world/era` and the inline tail at `/tracker_proposals`, `/story_notes/vent`, and `/story_notes/receipt`. `inline_mvu` owns `/card_vars` when enabled. The cutover clock advances `/world/ct` in the accepted transaction. Legacy journal and `[InitVar]` seeds use separate swipe-local transactions on opening or preparing a branch. The v1 metadata remains available for rollback. A refused or cancelled reply cannot publish its staged story commands or lore triggers.

On `CHAT_COMPLETION_PROMPT_READY`, Core asks Dynamic Memory for a typed contribution, then updates the live message array and sets `data.__lpeV2Composed = true`. Companions that also listen for the legacy event should yield when this flag is set. A core inline widget uses an opaque `allow-scripts` iframe with source-bound RPCs. Card proposals are limited to `/card_vars`. A separately authorized submit request requires a click in the host confirmation bar.

Run `node test/v2-live-cutover-gate.mjs` with Node 24 and the local Chrome installation. The gate syncs Core and all four companions to the isolated SillyTavern on `127.0.0.1:8010`, loads their production entrypoints in headless Chrome, and checks the APIs, lockfile, settings defaults, prompt ownership, and one accepted turn. The gate uses local fixture replies through the SillyTavern event bus. It also verifies that Chrome and SillyTavern exit and the port can be rebound. Run the Stage 2b/2c iframe gate separately to verify isolation, source binding, revision refresh, and live revocation.

Stage 4b gives the HUD, Atlas, AppPopup and editors a v2 swipe-backed store view. Story edits and entity promotions write through the Core transaction interface.
Inline widgets resize, stage input and show notifications through host callbacks. HTML sources fold unless renderer folding is disabled.
A forced re-read publishes a new accepted revision while keeping the already-accepted story turn counter (`world.ct`) unchanged.

