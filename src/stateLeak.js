// Recognize the unstyled console and the engine's line-oriented fallback state.
// Keep offsets so the HUD can hide the same spans without recreating message DOM.
const consoleTitle = /POEM OF DESTINY[ \t]*(?:Â?·|&middot;|&#183;)[ \t]*LILITH CORE CONSOLE\b/i;
const worldKey = /^(ct|time|day|date|loc|location|weather|room|user_pos|entries|obstacles|audio|pacing)(?:\*\*)?[ \t]*:[ \t]*/i;
const indexKey = /\b(active_map_id|active_level|map_index|loc_rend|loc_load)(?:\*\*)?[ \t]*:/gi;
const color = /(?:hex[ \t]*color|fontcolor)(?:\*\*)?[ \t]*:[ \t]*#[a-f0-9]{3,6}(?![a-f0-9])/i;
const detail = /^(?:id|room_id|map_id|name|room_name|features|occupants|exits|dim|bbox|anchor|adj|grid|style|elev|objects|look|voice|persona|private)(?:\*\*)?[ \t]*:/i;
const roomLine = /^[a-z0-9_-]+[ \t]*(?:\||\([^()\r\n]{1,128}\)$|(?:features|occupants|exits)[ \t]*:)/i;
const compactNames = /^\p{Lu}\p{Ll}+(?:\p{Lu}\p{Ll}+)+$/u;
const separateNames = /^\p{L}+(?:[ \t]+\p{L}+){0,2}(?:[ \t]*\/[ \t]*\p{L}+(?:[ \t]+\p{L}+){0,2})+$/u;
const nameHeading = /^\p{Lu}[\p{L}'’-]{1,39}(?:[ \t]+\p{Lu}[\p{L}'’-]{1,39}){0,3}$/u;
const consoleHeading = /^(?:world(?: state)?|entity state|character(?:s| state| roster)|locations?|atlas(?: index)?|[-─━═]{3,})$/i;
const receipt = /^(?:world_sim|chekhov|arc|ooc|tracker_propose)(?:\*\*)?[ \t]*:/i;
const fenceLine = /^[ \t]{0,3}(~~~+|\x60\x60\x60+)/;
const protectedTag = /<(\/?)(pre|code|iframe|think|thinking|reasoning|lpe_tail|vexa_tail|lpe_receipt|vexa_receipt)(?=[ \t/>])[^<>]*>/gi;

function scanStateLines(text, { display = false, includeReceipts = false } = {}) {
    const ranges = [];
    let cluster = [];
    let fence = '';
    let protectedBlock = '';
    let pendingName;

    function flush() {
        if (!cluster.length) return;
        const found = new Set(cluster.flatMap(line => line.keys));
        const hasAtlas = ['active_map_id', 'active_level', 'map_index', 'loc_rend', 'loc_load'].some(key => found.has(key));
        const state = (found.has('ct') && (hasAtlas || found.has('time') || found.has('loc') || found.has('color')))
            || (found.has('active_map_id') && ['map_index', 'loc_rend', 'loc_load'].some(key => found.has(key)));
        if (state || (display && (found.has('console') || found.has('loc_rend') || found.has('loc_load') ||
            found.has('active_map_id') || found.has('map_index') || (hasAtlas && cluster.length >= 2) ||
            found.has('color') || found.has('receipt')))) {
            // Tentative detail lines only belong to the leak when there is a state cluster.
            const lines = state || found.has('console') || found.has('loc_rend') || found.has('loc_load')
                ? cluster
                : cluster.filter(line => line.keys.some(key => !['detail', 'ct', 'world'].includes(key)));
            for (const line of lines) {
                const prev = ranges.at(-1);
                if (prev && !text.slice(prev.end, line.start).trim()) prev.end = line.end;
                else ranges.push({ start: line.start, end: line.end });
            }
        }
        cluster = [];
    }

    for (const match of text.matchAll(/[^\r\n]+(?:\r\n|\r|\n)?|\r\n|\r|\n/g)) {
        const line = match[0].replace(/\u2800/g, ' ');
        const fenceMatch = fenceLine.exec(line);
        if (fenceMatch) {
            flush();
            pendingName = undefined;
            const mark = fenceMatch[1];
            if (!fence) fence = mark;
            else if (mark[0] === fence[0] && mark.length >= fence.length && !line.slice(fenceMatch[0].length).trim()) fence = '';
            continue;
        }
        if (fence) continue;
        const wasProtected = Boolean(protectedBlock);
        let hasProtectedTag = false;
        for (const [, close, name] of line.matchAll(protectedTag)) {
            hasProtectedTag = true;
            if (!close && !protectedBlock) protectedBlock = name.toLowerCase();
            else if (close && protectedBlock === name.toLowerCase()) protectedBlock = '';
        }
        if (wasProtected || hasProtectedTag) {
            flush();
            pendingName = undefined;
            continue;
        }
        if (!line.trim()) continue;

        const heading = consoleTitle.exec(line);
        const prefix = /^[ \t]*(?:(?:#{1,6}|[-*+>|])[ \t]+)?(?:\*\*)?/.exec(line)[0];
        const content = line.slice(prefix.length).trimEnd();
        const keys = [];
        let start = match.index;
        if (heading) {
            keys.push('console');
            if (heading.index > prefix.length) start += heading.index;
        }
        const world = worldKey.exec(content);
        if (world) {
            const key = world[1].toLowerCase();
            if (key === 'ct') {
                if (/^\d+\b/.test(content.slice(world[0].length))) keys.push('ct');
            } else keys.push(key === 'location' ? 'loc' : ['time', 'loc'].includes(key) ? key : 'world');
        }
        const atlas = [...content.matchAll(indexKey)];
        if (atlas[0]?.index === 0 || heading || world || /^[\w.-]+\s*\(-?\d+\)\s*[|,;]/.test(content)) {
            keys.push(...atlas.map(([, field]) => field.toLowerCase()));
        }
        const hex = color.exec(content);
        if (hex && /^[\p{L}\p{N}_.\s*:/-]{0,96}$/u.test(content.slice(0, hex.index))) {
            if (hex.index === 0 && pendingName) cluster.push(pendingName);
            keys.push('color');
        } else if (pendingName) flush();
        pendingName = undefined;
        if (detail.test(content) || roomLine.test(content) || compactNames.test(content) || separateNames.test(content)) {
            keys.push('detail');
        }
        if (cluster[0]?.keys.includes('console') && consoleHeading.test(content)) keys.push('detail');
        if (includeReceipts && receipt.test(content)) keys.push('receipt');
        if (keys.length) cluster.push({ start, end: match.index + match[0].length, keys });
        else if (nameHeading.test(content.replace(/\*\*$/, ''))) {
            pendingName = { start, end: match.index + match[0].length, keys: ['color'] };
        } else flush();
    }
    flush();
    return ranges;
}

export function findLeakedStateBlocks(text, { includeReceipts = false } = {}) {
    return scanStateLines(text, { display: true, includeReceipts });
}

export function getLeakedState(text) {
    return scanStateLines(text).map(({ start, end }) => text.slice(start, end)).join('\n');
}

const controlTag = /^(?:internal_states|state:[a-z_][\w-]*|state_bar|action_info|(?:lpe|vexa)_(?:tail|receipt|choices)|updatevariable)$/i;

export function isStateControlTag(name) {
    return controlTag.test(name);
}

export function findStateControlBlocks(text, isControl = isStateControlTag) {
    const ranges = [];
    const stack = [];
    let start = 0;
    let fence = '';
    for (const lineMatch of text.matchAll(/[^\r\n]+(?:\r\n|\r|\n)?|\r\n|\r|\n/g)) {
        const line = lineMatch[0];
        if (!stack.length) {
            const fenceMatch = fenceLine.exec(line);
            if (fenceMatch) {
                const mark = fenceMatch[1];
                if (!fence) fence = mark;
                else if (mark[0] === fence[0] && mark.length >= fence.length && !line.slice(fenceMatch[0].length).trim()) fence = '';
                continue;
            }
            if (fence) continue;
        }
        for (const match of line.matchAll(/<(\/?)([a-z_][\w:-]*)(?=[ \t\r\n/>])[^<>]*>/gi)) {
            const name = match[2].toLowerCase();
            if (!isControl(name)) continue;
            const matchIndex = lineMatch.index + match.index;
            const end = matchIndex + match[0].length;
            if (!stack.length) start = matchIndex;
            if (match[1]) {
                const opener = stack.lastIndexOf(name);
                if (opener >= 0) stack.length = opener;
            } else if (!match[0].endsWith('/>')) {
                stack.push(name);
                continue;
            }
            if (!stack.length) ranges.push({ start, end });
        }
    }
    if (stack.length) ranges.push({ start, end: text.length });
    return ranges;
}

export function stripTextRanges(text, ranges) {
    const parts = [];
    let offset = 0;
    for (const { start, end } of ranges) {
        parts.push(text.slice(offset, start));
        offset = end;
    }
    parts.push(text.slice(offset));
    return parts.join('');
}

export function stripLeakedStateBlocks(text) {
    return stripTextRanges(text, findLeakedStateBlocks(text));
}
