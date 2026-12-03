# LPE Card Authoring & Legacy Migration Kit

Use Node.js 22+ and a browser. The kit uses Node built-ins, plain HTML, CSS, and JavaScript.

## Mode A · Author a new LPE card UI

1. Edit `src/panel.html`, `src/panel.css`, and `src/panel.js`. Keep the `LPE_STYLES` and `LPE_SCRIPT` HTML comments. Use `src/tokens.css` for the glass palette and `types/lpe-card.d.ts` for editor checks.
2. From the repository root, build the sample and open `templates/lpe-card-template/preview/index.html` in a browser.

   ```sh
   node templates/lpe-card-template/build.mjs
   ```

   The preview opens directly from disk. The build writes `dist/card-panel.html` and a companion script that lets the preview load the default panel under `file://`. Select any other built panel with the file picker. When serving this directory over local HTTP, use `preview/index.html?panel=../dist/scout.html` for an alternate same-origin file. Each mount starts with fresh mock data.
3. Roll the die and check `stat_data.lastRoll` in the inspector. Queue the scouting action, then use **Confirm send**. The preview keeps the draft intact and records the simulated send. The sample saves a PRNG seed in `card_vars` so its roll sequence can be reproduced.
4. Copy the contents of the generated HTML into a fenced `html` block in a greeting or regex replacement. Keep the complete document and keep **External Resources** and **Auto-send** off when checking the strict CSP and confirmation flow in LPE. Drop an origin-only marker from panels meant to render outside Turn 0.

For multiple panels, copy `src/` to a directory per panel and adjust the declaration reference in each `panel.js`.

```sh
node templates/lpe-card-template/build.mjs --entry ./card-ui/scout --out ./templates/lpe-card-template/dist/scout.html
```

The renderer injects `window.LPECard` before panel code runs. Read `health`, `locations` (atlas), `custom_trackers` (trackers), and `notebook` (journal) from its gameplay snapshot. Use explicit dotted paths for writes to `card_vars`, and `submitInput(text)` to ask the host to queue an action. With Auto-send enabled, the host sends immediately. `fillInput(text)` fills the composer. `VexaCard` is the legacy alias. [Bridge guide](../../docs/card-adaptation/03-frontend-and-bridge.md)

## Mode B · Migrate a scripted legacy card

Start from a portrait PNG with embedded V2 or V3 metadata. Extract into a new workspace, fill `migration_plan.json`, and edit the parts in place. The packer writes the edited metadata into a copy of the portrait.

```sh
node templates/lpe-card-template/migration/extract-and-partition.mjs --input "./source.png" --work-dir "./card-work" --batch-kb 35
# Lock the plan and migrate the parts before packing.
node scripts/pack-card.mjs --parts --src "./source.png" --work "./card-work" --out "./migrated.png"
node scripts/audit-card.mjs "./migrated.png"
node scripts/verify-ejs-headless.mjs "./migrated.png" --json
```

Follow the six-step playbook for EJS, World Info, frontend reintegration, and the isolated live check. [Migration workflow](migration/MIGRATION_WORKFLOW.md)

## First-playable workflow for creators and agents

Keep a short blueprint in your authoring notes before expanding the card, panel, or HUD.

- [ ] Define one opening scene, one meaningful player action, and one observable state change. Use the native HUD where it meets the need, or scope the first playable to one embedded panel.
- [ ] List the required World Info entries, variable paths and owners, and observable acceptance checks for Turns 0–2. Put extra routes, panels, trackers, and polish in a backlog. Reopen agreed scope only when an acceptance requirement changes.
- [ ] Open a bounded subtask only for a concrete blocker. Record its expected result and retry limit. Return to the parent stage after it passes, or record the unresolved blocker and the decision needed when the limit is reached. Retry only with new evidence. Stop expanding the build once the agreed gates pass.

### Stage handoffs

1. **Worldbook & Variables.** Hand off the opening, focused World Info entries, and seeded `card_vars` paths with defaults. For each conditional entry, record a trigger and a nearby case that should stay quiet. Prevent further recursion where a matched entry should end the chain. In migrations, preserve entry matching flags and card metadata, and update renamed keys across seeds, lookups, writes, macros, and triggers together. [EJS and variables](../../docs/card-adaptation/02-ejs-and-variables.md)
2. **State & Clerk Contract.** Hand off a before/action/after example with one owner per changing fact. The story model emits prose and the compact `<lpe_tail>` with its `<lpe_receipt>`. LPE Clerk extracts changed JSON fields and LPE reducers apply native state for the HUD. Keep card-only mechanics in `card_vars`. [State ownership and runtime contract](../../docs/card-adaptation/01-overview-and-offloading.md)
3. **Sandboxed UI via `window.LPECard`.** Build from this template and hand off the bundled HTML, its greeting or regex placement, and preview results. Follow the UI manifest pointer when migrating. In the `sandbox="allow-scripts"` iframe, read the gameplay snapshot, write explicit `card_vars` paths, and exercise `submitInput` with host confirmation. Preview every included panel with mock data, including narrow layout and stable resizing. [Frontend bridge](../../docs/card-adaptation/03-frontend-and-bridge.md)
4. **Verification.** Run `node scripts/audit-card.mjs "<card.png>"` and `node scripts/verify-ejs-headless.mjs "<card.png>" --json` on the same final artifact. Require zero audit blockers and all checked EJS templates to pass. Record the counts and how warnings were handled. Then use only the Test-playground SillyTavern on port `8010` to verify Turn 0 seeding and sandbox rendering, Turn 1 trigger, action, Clerk and HUD behavior, and Turn 2 swipe and reload persistence. Keep External Resources and Auto-send off, record live results, and stop spawned processes afterward. [Audit and isolated live check](../../docs/card-adaptation/04-audit-and-testing.md)

External agent harnesses and skills belong in the authoring environment. Keep their hooks, configuration, and orchestration out of the card and LPE runtime. The packaged card uses LPE's native state processing and scoped iframe bridge.

Workflow inspiration from [LiarMTTT/TavernWeave](https://github.com/LiarMTTT/TavernWeave) (PolyForm Noncommercial 1.0.0).

## Credits & Inspiration

Separated source and build output, editor-facing declarations, and a fast preview loop draw architectural inspiration from StageDog’s template, distributed under the PolyForm Noncommercial License 1.0.0. The kit is an independent implementation. [StageDog/tavern_helper_template](https://github.com/StageDog/tavern_helper_template)

JS-Slash-Runner / TavernHelper panels often use host helpers to reach chat, variable, and script APIs. In LPE, each panel runs in an opaque-origin Blob iframe with `sandbox="allow-scripts"`. Its gameplay snapshot, card variable writes, resizing, and chat action requests go through the scoped `window.LPECard` bridge.
