/**
 * Full lossless parser and serializer for LPE <internal_states> XML across all 16 sections,
 * plus Smart Scoping for main-model prompt injection and compact worker state projection.
 *
 * Pure ES module with zero DOM dependencies.
 */

import {
    SECTIONS,
    PALETTE,
    COLOR_TO_HEX,
    normalizeBraille,
    decodeXmlEntities,
    encodeXmlText,
    emptyState,
    emptyHealth,
    cloneState,
    isEmptySentinel,
} from './schema.js';
import { normalizeHealthState, hasExplicitHealthData } from './healthDoll.js';
import { findStateControlBlocks, getLeakedState, stripTextRanges } from './stateLeak.js';

const stateSectionNames = new Set([...SECTIONS, 'custom_trackers', 'health'].map(name => name.toLowerCase()));
const worldFields = ['loc', 'time', 'date', 'weather', 'room', 'user_pos', 'entries', 'obstacles', 'audio', 'pacing', 'day'];

function getStateSections(body) {
    const sections = new Map();
    let section;
    const finish = end => {
        if (section && !sections.has(section.name)) sections.set(section.name, body.slice(section.start, end));
        section = undefined;
    };
    const controls = /<(\/?)state:([a-z_][a-z0-9_]*)(?=[\s/>])[^<>]*>/gi;
    for (const match of body.matchAll(controls)) {
        const closing = Boolean(match[1]);
        const key = match[2].toLowerCase();
        if (!closing || section?.name === key) finish(match.index);
        if (!closing && stateSectionNames.has(key)) {
            if (match[0].endsWith('/>')) {
                if (!sections.has(key)) sections.set(key, '');
            } else section = { name: key, start: match.index + match[0].length };
        }
    }
    finish(body.length);
    return sections;
}

function getAllBlocks(text, tagName) {
    const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}\\s*>`, 'gi');
    const out = [];
    let m;
    while ((m = re.exec(text)) !== null) {
        out.push(m[1]);
    }
    return out;
}

function getField(block, tagName) {
    const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}\\s*>`, 'i');
    const m = block.match(re);
    if (!m) return '';
    return decodeXmlEntities(m[1].trim());
}

function getKvField(raw, keys) {
    const aliases = keys.join('|');
    const re = new RegExp(`^[ \\t]*(?:[-*][ \\t]+)?(?:\\*\\*(?:${aliases})\\*\\*|(?:${aliases}))[ \\t]*:[ \\t]*([^\\r\\n]*)`, 'im');
    return decodeXmlEntities(re.exec(raw)?.[1].trim() ?? '');
}

function getStateField(raw, name, aliases = []) {
    for (const key of [name, ...aliases]) {
        const value = getField(raw, key);
        if (value) return value;
    }
    return getKvField(raw, [name, ...aliases]);
}

function parseWorld(raw, partial = false) {
    const w = partial ? {} : emptyState().world;
    if (!raw) return w;
    const ct = Number.parseInt(getStateField(raw, 'ct'), 10);
    if (Number.isSafeInteger(ct)) w.ct = ct;
    for (const key of worldFields) {
        const value = getStateField(raw, key, key === 'loc' ? ['location'] : []);
        if (value) w[key] = value;
    }
    return w;
}

function parseOnscreen(raw) {
    if (!raw) return [];
    return getAllBlocks(raw, 'ent_on').map((blk) => {
        const status = getField(blk, 'status');
        return {
            name: getField(blk, 'name'),
            parrott: getField(blk, 'parrott'),
            residualMood: getField(blk, 'residualMood'),
            tfdy: getField(blk, 'tfdy'),
            salience: getField(blk, 'salience'),
            agenda: getField(blk, 'agenda'),
            why: getField(blk, 'why'),
            end: getField(blk, 'end'),
            move: getField(blk, 'move'),
            ...(status ? { status } : {}),
        };
    }).filter((e) => !isEmptySentinel(e.name));
}

function parseOffscreen(raw) {
    if (!raw) return [];
    return getAllBlocks(raw, 'ent_off').map((blk) => {
        const status = getField(blk, 'status');
        const staged = /^true$/i.test(getField(blk, 'staged'));
        const manual = /^true$/i.test(getField(blk, 'manual'));
        const pinned = /^true$/i.test(getField(blk, 'pinned'));
        return {
            name: getField(blk, 'name'),
            loc: getField(blk, 'loc'),
            agenda: getField(blk, 'agenda'),
            why: getField(blk, 'why'),
            goal: getField(blk, 'goal'),
            end: getField(blk, 'end'),
            mood: getField(blk, 'mood'),
            tfdy: getField(blk, 'tfdy'),
            salience: getField(blk, 'salience'),
            ...(status ? { status } : {}),
            ...(staged ? { preGameStaged: true } : {}),
            ...(manual ? { manual: true } : {}),
            ...(pinned ? { pinned: true } : {}),
        };
    }).filter((e) => !isEmptySentinel(e.name));
}

function humanizeId(id) {
    return id.replace(/[_-]+/g, ' ').replace(/(^|\s)\p{L}/gu, letter => letter.toUpperCase());
}

function splitInlineFields(raw, keys) {
    const separator = new RegExp(`(?:[|;/,][ \\t]{0,32}|[ \\t])(?=(?:\\*\\*)?(?:${keys})[ \\t]*(?:\\*\\*)?[ \\t]*:)`, 'gi');
    return raw.replace(separator, '\n');
}

function parseRoom(raw, kind, { lineBased = false, activeMap = '∅' } = {}) {
    const roomKeys = 'id|room_id|map_id|name|room_name|dim|bbox|anchor|features|adj|grid|occupants|exits|style|elev|objects';
    const body = lineBased ? splitInlineFields(raw, roomKeys) : raw;
    const field = (key, aliases) => getStateField(body, key, aliases);
    let id = field('id', ['room_id']);
    let name = field('name', ['room_name']);
    if (lineBased) {
        const header = body.trim().split(/\r?\n/, 1)[0].replace(/^[-*][ \t]+/, '').trimEnd();
        // Compact room records can supply an ID followed by a parenthesized or delimited name.
        const parts = /^\[?([\w-]+)\]?[ \t]*(?:\(([^()]*)\)|[|—:][ \t]*(.+))$/u.exec(header);
        const labeled = new RegExp(`^(?:\\*\\*)?(?:${roomKeys})(?:\\*\\*)?[ \\t]*:`, 'i').test(header);
        if (parts && !labeled) {
            id ||= parts[1];
            name ||= (parts[2] ?? parts[3]).trim();
        } else if (header && !labeled && !/[<>:={\[]/.test(header) && !isEmptySentinel(header)) {
            if (/^[a-z0-9_-]+$/.test(header)) id ||= header;
            else name ||= header;
        }
        if (isEmptySentinel(id) && !isEmptySentinel(name)) {
            id = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '');
        }
        if (isEmptySentinel(name) && !isEmptySentinel(id)) name = humanizeId(id);
    }
    if (isEmptySentinel(id)) return null;
    let objects = [];
    const rawObjects = field('objects');
    if (!isEmptySentinel(rawObjects)) {
        try {
            const parsed = JSON.parse(rawObjects);
            if (Array.isArray(parsed)) objects = parsed;
        } catch { /* Keep an empty list if an object record was truncated. */ }
    }
    const elev = Number(field('elev'));
    return {
        id, kind, name,
        map_id: field('map_id') || activeMap,
        dim: field('dim'),
        bbox: field('bbox'),
        anchor: field('anchor') || '∅',
        features: field('features') || '∅',
        adj: field('adj') || '∅',
        grid: field('grid'),
        occupants: field('occupants') || '∅',
        exits: field('exits') || '∅',
        style: field('style'),
        elev: Number.isFinite(elev) ? elev : 0,
        objects,
    };
}

function parseLocations(raw) {
    const out = emptyState().locations;
    if (!raw) return out;
    const mapIdxRaw = getField(raw, 'map_index');
    const lineBody = splitInlineFields(raw, 'loc_rend|loc_load|active_map_id|active_level|map_index');
    const index = out.map_index;
    const compactMaps = new Map();
    const compactIndex = getKvField(lineBody, ['map_index']) || mapIdxRaw;
    for (const [, id, level] of compactIndex.matchAll(/\b([a-z][a-z0-9_-]*)[ \t]*\([ \t]*(-?\d+)[ \t]*\)/gi)) {
        if (!compactMaps.has(id)) compactMaps.set(id, new Set());
        compactMaps.get(id).add(level);
    }
    const activeMap = getStateField(mapIdxRaw, 'active_map_id') || getStateField(lineBody, 'active_map_id');
    const activeLevel = getStateField(mapIdxRaw, 'active_level') || getStateField(lineBody, 'active_level');
    if (activeMap) index.active_map_id = activeMap;
    else if (compactMaps.size) index.active_map_id = compactMaps.keys().next().value;
    index.active_level = activeLevel || compactMaps.get(index.active_map_id)?.values().next().value || '0';
    if (mapIdxRaw) {
        index.maps = getAllBlocks(mapIdxRaw, 'map').map((mBlk) => ({
            id: getField(mBlk, 'id'),
            name: getField(mBlk, 'name'),
            levels: getAllBlocks(mBlk, 'level').map((lBlk) => ({
                z: getField(lBlk, 'z'),
                name: getField(lBlk, 'name'),
            })),
            main_exit: getField(mBlk, 'main_exit') || '∅',
        })).filter((m) => !isEmptySentinel(m.id));
    }
    if (!index.maps.length && (compactMaps.size || getKvField(lineBody, ['active_map_id']))) {
        if (!isEmptySentinel(index.active_map_id)) {
            if (!compactMaps.has(index.active_map_id)) compactMaps.set(index.active_map_id, new Set());
            compactMaps.get(index.active_map_id).add(index.active_level);
        }
        index.maps = [...compactMaps].map(([id, levels]) => ({
            id, name: humanizeId(id), levels: [...levels].map(z => ({ z, name: '' })), main_exit: '∅',
        }));
    }

    for (const [, kind, body] of raw.matchAll(/<loc_(rend|load)\b[^>]*>([\s\S]*?)<\/loc_\1\s*>/gi)) {
        const room = parseRoom(body, kind.toLowerCase());
        if (room) out.rooms.push(room);
    }
    const lineMarkers = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(?:loc_(rend|load)|active_map_id|active_level|map_index)(?:\*\*)?[ \t]*:[ \t]*/gim;
    const markers = [...lineBody.matchAll(lineMarkers)];
    const roomIds = new Set(out.rooms.map(room => room.id));
    for (const [i, marker] of markers.entries()) {
        if (!marker[1]) continue;
        const block = lineBody.slice(marker.index + marker[0].length, markers[i + 1]?.index);
        for (const body of block.split(/\r?\n(?=[ \t]*[-*][ \t]+(?:id|room_id)[ \t]*:)/i)) {
            const room = parseRoom(body, marker[1].toLowerCase(), { lineBased: true, activeMap: index.active_map_id });
            if (room && !roomIds.has(room.id)) {
                out.rooms.push(room);
                roomIds.add(room.id);
            }
        }
    }
    return out;
}

function parseEntityMem(raw) {
    if (!raw) return [];
    const byName = new Map();
    for (const blk of getAllBlocks(raw, 'ent_mem')) {
        const name = getField(blk, 'name');
        if (isEmptySentinel(name)) continue;
        const mems = getAllBlocks(blk, 'mem').map((m) => decodeXmlEntities(m.trim())).filter((m) => !isEmptySentinel(m));
        if (!byName.has(name)) byName.set(name, []);
        const list = byName.get(name);
        for (const entry of mems) {
            if (!list.includes(entry)) list.push(entry);
        }
    }
    return [...byName.entries()].map(([name, entries]) => ({ name, entries }));
}

const entityFields = ['fontColor', 'look', 'voice', 'persona', 'private'];
const lineEntityKeys = 'name|hex[ \\t]*color|fontcolor|look|voice|persona|private';

function parseLineEntities(raw) {
    const entities = new Map();
    const colorLabel = /(?:\*\*)?(?:hex[ \t]*color|fontcolor)(?:\*\*)?[ \t]*:[ \t]*/i;
    const colorField = /#[0-9a-f]{6}(?![0-9a-f])|#[0-9a-f]{3}(?![0-9a-f])/i;
    const fields = new RegExp(`^(?:\\*\\*)?(${lineEntityKeys})(?:\\*\\*)?[ \\t]*:[ \\t]*(.*)$`, 'i');
    const names = /^(?:\p{L}[\p{L}\p{M}'’.-]{0,47})(?:[ \t]+\p{L}[\p{L}\p{M}'’.-]{0,47}){0,5}$/u;
    let current;
    let inRooms = false;

    function select(label, splitCompact = false) {
        const split = label.split(/\s*\/\s*/);
        const compact = label.split(/(?<=\p{Ll})(?=\p{Lu})/u);
        const items = splitCompact && compact.length > 1 && compact.every(name => /^\p{L}{3,}$/u.test(name)) ? compact : split;
        if (items.some(name => !names.test(name) || isEmptySentinel(name))) return undefined;
        const records = items.map(name => {
            const key = name.toLowerCase();
            if (!entities.has(key)) {
                entities.set(key, { name, ...Object.fromEntries(entityFields.map(field => [field, ''])) });
            }
            return entities.get(key);
        });
        return records.length === 1 ? records[0] : undefined;
    }

    const lines = raw.split(/\r?\n/);
    for (const [index, original] of lines.entries()) {
        if (/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?loc_(?:rend|load)(?:\*\*)?[ \t]*:/i.test(original)) {
            inRooms = true;
            current = undefined;
        }
        if (inRooms) {
            if (!colorLabel.test(original)) continue;
            inRooms = false;
        }

        const line = original.trim().replace(/^[-*][ \t]+/, '');
        const separated = splitInlineFields(line, lineEntityKeys)
            .replace(/(#[0-9a-f]{6}|#[0-9a-f]{3})(?=(?:look|voice|persona|private)[ \t]*:)/gi, '$1\n');
        for (const part of separated.split('\n')) {
            const segment = part.trim();
            if (!segment) continue;
            const field = fields.exec(segment);
            if (field) {
                const [, key, rawValue] = field;
                const value = decodeXmlEntities(rawValue.trim().replace(/[|;/,][ \t]*$/, '').trim());
                const label = key.toLowerCase();
                if (label === 'name') current = select(value);
                else if (current) {
                    if (colorLabel.test(segment)) current.fontColor = colorField.exec(value)?.[0] ?? value;
                    else current[label] = value;
                }
                continue;
            }
            const color = colorLabel.exec(segment);
            if (color) {
                const label = segment.slice(0, color.index).replace(/[|;/,][ \t]*$/, '').trim();
                current = select(label);
                if (current) current.fontColor = colorField.exec(segment.slice(color.index + color[0].length))?.[0] ?? '';
            } else if (segment.includes('/') || /\p{Ll}\p{Lu}/u.test(segment) || separated.includes('\n') ||
                fields.test(lines[index + 1]?.trim() ?? '') || lines.length === 1) {
                current = select(segment.replace(/^\*\*|\*\*$/g, ''), true);
            }
        }
    }
    return [...entities.values()];
}

function parseEntityState(raw) {
    if (!raw) return [];
    const entities = [];
    const leftover = raw.replace(/<ent_col\b[^>]*>([\s\S]*?)<\/ent_col\s*>/gi, (_, block) => {
        const name = getField(block, 'name');
        if (isEmptySentinel(name)) {
            entities.push(...parseLineEntities(block));
            return '\n';
        }
        const status = getField(block, 'status');
        const staged = /^true$/i.test(getField(block, 'staged'));
        const manual = /^true$/i.test(getField(block, 'manual'));
        const pinned = /^true$/i.test(getField(block, 'pinned'));
        entities.push({
            name,
            ...Object.fromEntries(entityFields.map(key => [key, getStateField(block, key, key === 'fontColor' ? ['hex color'] : [])])),
            ...(status ? { status } : {}),
            ...(staged ? { preGameStaged: true } : {}),
            ...(manual ? { manual: true } : {}),
            ...(pinned ? { pinned: true } : {}),
        });
        return '\n';
    });
    const explicit = new Set(entities.map(entity => entity.name.toLowerCase()));
    entities.push(...parseLineEntities(leftover).filter(entity => !explicit.has(entity.name.toLowerCase())));
    return entities;
}

function parseThoughts(raw) {
    if (!raw) return [];
    return getAllBlocks(raw, 'ent_think').map((blk) => ({
        name: getField(blk, 'name'),
        tQ1: getField(blk, 'tQ1'),
        tQ2: getField(blk, 'tQ2'),
        tQ3: getField(blk, 'tQ3'),
        tQ4: getField(blk, 'tQ4'),
        tQ5: getField(blk, 'tQ5'),
    })).filter((e) => !isEmptySentinel(e.name));
}

function parseDam(raw) {
    if (!raw) return [];
    return getAllBlocks(raw, 'ent_dam').map((blk) => ({
        pair: getField(blk, 'pair'),
        sluice: getField(blk, 'sluice'),
        filters: getField(blk, 'filters'),
        misc: getField(blk, 'misc'),
        intent: getField(blk, 'intent'),
    })).filter((e) => !isEmptySentinel(e.pair));
}

function parsePair(raw) {
    if (!raw) return [];
    return getAllBlocks(raw, 'pair').map((blk) => ({
        names: getField(blk, 'names'),
        mode: getField(blk, 'mode'),
        dam: getField(blk, 'dam'),
        matrix: getField(blk, 'matrix'),
        wall: getField(blk, 'wall') || 'wall:∅',
    })).filter((e) => !isEmptySentinel(e.names));
}

function parseTracks(raw) {
    const out = emptyState().tracks;
    if (!raw) return out;
    out.main = getField(raw, 'main');
    out.tracks = getAllBlocks(raw, 'track').map((t) => decodeXmlEntities(t.trim())).filter((t) => !isEmptySentinel(t));
    out.history = getAllBlocks(raw, 'history').map((h) => decodeXmlEntities(h.trim())).filter((h) => !isEmptySentinel(h));
    return out;
}

function parseArc(raw) {
    const out = emptyState().arc;
    if (!raw) return out;
    out.info = getField(raw, 'info') || '∅';
    out.timeline = getField(raw, 'timeline') || '∅';
    for (const act of ['ki', 'sho', 'ten', 'ketsu']) {
        const actRaw = getField(raw, act);
        if (!actRaw) continue;
        out[act] = getAllBlocks(actRaw, 'beat')
            .map((b) => decodeXmlEntities(b.trim()))
            .filter((b) => !isEmptySentinel(b));
    }
    return out;
}

function parseChekhov(raw) {
    const out = emptyState().chekhov;
    if (!raw) return out;
    for (const bucket of ['chamber', 'locked', 'fired']) {
        const bRaw = getField(raw, bucket);
        if (!bRaw) continue;
        out[bucket] = getAllBlocks(bRaw, 'bullet')
            .map((b) => decodeXmlEntities(b.trim()))
            .filter((b) => !isEmptySentinel(b));
    }
    return out;
}

function parseInv(raw) {
    const out = emptyState().inv;
    if (!raw) return out;
    out.inv = getField(raw, 'inv');
    out.titles = getField(raw, 'titles');
    out.status = getField(raw, 'status');
    return out;
}

function parseStoryNotes(raw) {
    const out = emptyState().story_notes;
    if (!raw) return out;
    for (const k of ['threads', 'seeds', 'motives', 'horizon', 'GremlinNote', 'heckle']) {
        out[k] = getField(raw, k);
    }
    return out;
}

function parseNotebook(raw) {
    if (!raw) return [];
    return getAllBlocks(raw, 'ent')
        .map((e) => decodeXmlEntities(e.trim()))
        .filter((e) => !isEmptySentinel(e));
}

function parseVent(raw) {
    if (!raw) return '';
    return getField(raw, 'vent') || decodeXmlEntities(raw.trim());
}

function encodeXmlAttr(text) {
    return encodeXmlText(text).replace(/"/g, '&quot;');
}

function parseAttr(attrStr, attrName) {
    const m = String(attrStr || '').match(new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
    return m ? decodeXmlEntities((m[1] ?? m[2] ?? '').trim()) : '';
}

function parseCustomTrackers(raw) {
    if (!raw) return [];
    const out = [];
    const trRe = /<tracker\b([^>]*)>([\s\S]*?)<\/tracker\s*>/gi;
    let tm;
    while ((tm = trRe.exec(raw)) !== null) {
        const attrs = tm[1];
        const body = tm[2];
        const id = parseAttr(attrs, 'id');
        const title = parseAttr(attrs, 'title') || id;
        if (isEmptySentinel(title)) continue;
        const fields = {};
        const fRe = /<field\b([^>]*)>([\s\S]*?)<\/field\s*>/gi;
        let fm;
        while ((fm = fRe.exec(body)) !== null) {
            const fname = parseAttr(fm[1], 'name');
            if (!fname) continue;
            fields[fname] = decodeXmlEntities(fm[2].trim());
        }
        const notes = getField(body, 'notes');
        out.push({
            id: id || title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'tracker',
            title,
            fields,
            notes,
            archived: false,
        });
    }
    return out;
}

function parseBoolAttr(val) {
    return val === '1' || /^true$/i.test(String(val || '').trim());
}

function parseHealth(raw) {
    if (!raw || !raw.trim()) return emptyHealth();
    const btRaw = getField(raw, 'bodyType') || 'male';
    const blRaw = parseInt(getField(raw, 'bloodLoss'), 10);
    const painMatch = raw.match(/<pain\b[^>]*>([\s\S]*?)<\/pain\s*>/i);
    const painVal = painMatch ? parseInt(decodeXmlEntities(painMatch[1].trim()), 10) : undefined;

    const wholeBody = [];
    const wholeRe = /<whole\b([^>]*)>([\s\S]*?)<\/whole\s*>/gi;
    let wm;
    while ((wm = wholeRe.exec(raw)) !== null) {
        const attrs = wm[1];
        const label = decodeXmlEntities(wm[2].trim());
        if (!label) continue;
        wholeBody.push({
            type: parseAttr(attrs, 'type') || 'other',
            label,
            severity: parseInt(parseAttr(attrs, 'sev'), 10) || 25,
            treated: parseBoolAttr(parseAttr(attrs, 'treated')),
            note: parseAttr(attrs, 'note') || '',
        });
    }

    const parts = {};
    const partRe = /<part\b([^>]*)>([\s\S]*?)<\/part\s*>/gi;
    let pm;
    while ((pm = partRe.exec(raw)) !== null) {
        const attrs = pm[1];
        const body = pm[2];
        const id = parseAttr(attrs, 'id');
        if (!id) continue;
        const conditions = [];
        const condRe = /<cond\b([^>]*)>([\s\S]*?)<\/cond\s*>/gi;
        let cm;
        while ((cm = condRe.exec(body)) !== null) {
            const cAttrs = cm[1];
            const label = decodeXmlEntities(cm[2].trim());
            if (!label) continue;
            conditions.push({
                kind: parseAttr(cAttrs, 'kind') || 'other',
                label,
                severity: parseInt(parseAttr(cAttrs, 'sev'), 10) || 25,
                bleeding: parseBoolAttr(parseAttr(cAttrs, 'bleed')),
                treated: parseBoolAttr(parseAttr(cAttrs, 'treated')),
                scar: parseBoolAttr(parseAttr(cAttrs, 'scar')),
                note: parseAttr(cAttrs, 'note') || '',
            });
        }
        parts[id] = {
            missing: parseBoolAttr(parseAttr(attrs, 'missing')),
            prosthetic: parseAttr(attrs, 'prosthetic') || '',
            armor: parseAttr(attrs, 'armor') || '',
            conditions,
        };
    }

    return normalizeHealthState({
        bodyType: btRaw,
        bloodLoss: Number.isFinite(blRaw) ? blRaw : 0,
        ...(Number.isFinite(painVal) ? { pain: painVal } : {}),
        wholeBody,
        parts,
    });
}

const sectionParsers = {
    onscreen: parseOnscreen,
    offscreen_agendas: parseOffscreen,
    entityMem: parseEntityMem,
    thoughts: parseThoughts,
    dam: parseDam,
    pair: parsePair,
    tracks: parseTracks,
    arc: parseArc,
    chekhov: parseChekhov,
    inv: parseInv,
    story_notes: parseStoryNotes,
    notebook: parseNotebook,
    custom_trackers: parseCustomTrackers,
    health: parseHealth,
    vent: parseVent,
};

/** Parse a wrapped snapshot, bare state sections, or a recognizable untagged state dump. */
export function parseInternalStates(rawText, { partial = false } = {}) {
    if (typeof rawText !== 'string' || !rawText) return null;
    const normalized = normalizeBraille(rawText);
    const ignored = findStateControlBlocks(normalized, name => /^(?:think|thinking|reasoning|(?:lpe|vexa)_(?:tail|receipt|choices)|updatevariable|pre|code|iframe)$/.test(name));
    const clean = stripTextRanges(normalized, ignored);
    const wrapper = /<internal_states(?=[\s>])[^<>]*>([\s\S]*?)(?:<\/internal_states\s*>|$)/i.exec(clean);
    const body = wrapper?.[1] ?? clean;
    const sections = getStateSections(body);
    const leaked = ['world', 'locations', 'entity_state'].every(key => sections.has(key)) ? '' : getLeakedState(body);
    if (!sections.size && !leaked) return null;

    const state = partial ? {} : emptyState();
    const world = parseWorld(sections.get('world') ?? leaked, partial);
    if (!partial || Object.keys(world).length) state.world = world;
    if (sections.has('locations') || /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(?:active_map_id|active_level|map_index|loc_rend|loc_load)(?:\*\*)?[ \t]*:/im.test(leaked)) {
        state.locations = parseLocations(sections.get('locations') ?? leaked);
    }
    const entities = parseEntityState(sections.get('entity_state') ?? leaked);
    if (sections.has('entity_state') || entities.length) state.entity_state = entities;

    for (const [key, parse] of Object.entries(sectionParsers)) {
        const section = sections.get(key.toLowerCase());
        if (section !== undefined) state[key] = parse(section);
    }

    if (isEmptySentinel(world.loc) || /^no location$/i.test(world.loc)) {
        const room = state.locations?.rooms[0]?.name;
        const id = state.locations?.map_index.active_map_id;
        const location = !isEmptySentinel(room) ? room : !isEmptySentinel(id) ? humanizeId(id) : '';
        if (location) state.world = { ...world, loc: location };
    }
    return partial && !Object.keys(state).length ? null : state;
}

/** Parse numeric salience from strings like "sal:8" or "8". */
export function parseSalienceNumber(val) {
    const m = String(val ?? '').match(/(\d+)/);
    return m ? parseInt(m[1], 10) : 5;
}

/** Determine which entities and maps are in active scope for prompt injection. */
export function computeScope(state, recentText = '') {
    const recentLower = normalizeBraille(String(recentText || '')).toLowerCase();
    const activeMapId = String(state?.locations?.map_index?.active_map_id || '').trim();
    const activeMaps = new Set();
    if (activeMapId && activeMapId !== '∅') activeMaps.add(activeMapId);

    const STOP_LOC_WORDS = new Set(['main', 'room', 'hall', 'tower', 'floor', 'ground', 'level', 'camp', 'shore', 'island', 'north', 'south', 'east', 'west', 'upper', 'lower', 'outer', 'inner']);
    const matchesAnyTerm = (str) => {
        if (!str || !recentLower) return false;
        const low = str.toLowerCase();
        if (recentLower.includes(low)) return true;
        const tokens = low.split(/[^a-z0-9]+/).filter((t) => t.length >= 5 && !STOP_LOC_WORDS.has(t));
        return tokens.some((t) => recentLower.includes(t));
    };

    for (const m of state?.locations?.map_index?.maps || []) {
        if (!m?.id) continue;
        if (matchesAnyTerm(m.id) || matchesAnyTerm(m.name)) {
            activeMaps.add(m.id);
        }
    }
    for (const r of state?.locations?.rooms || []) {
        if (!r?.map_id) continue;
        if (
            matchesAnyTerm(r.id)
            || matchesAnyTerm(r.name)
            || (r.occupants && !isEmptySentinel(r.occupants))
        ) {
            activeMaps.add(r.map_id);
        }
    }

    const activeEntities = new Set();
    for (const e of state?.onscreen || []) if (e.name) activeEntities.add(e.name.toLowerCase());
    for (const t of state?.thoughts || []) if (t.name) activeEntities.add(t.name.toLowerCase());
    for (const e of state?.offscreen_agendas || []) {
        if (!e.name) continue;
        const sal = parseSalienceNumber(e.salience);
        const isDormant = /\bDormant\b/i.test(e.loc || '');
        if (
            e.preGameStaged
            || e.pinned
            || (!isDormant && sal > 2)
            || (recentLower && recentLower.includes(e.name.toLowerCase()))
        ) {
            activeEntities.add(e.name.toLowerCase());
        }
    }
    for (const es of state?.entity_state || []) {
        if (!es.name) continue;
        if (
            es.preGameStaged
            || es.pinned
            || (es.manual && Number(state?.world?.ct || 0) === 0)
            || recentLower.includes(es.name.toLowerCase())
        ) {
            activeEntities.add(es.name.toLowerCase());
        }
    }
    // Always keep anyone present in any onscreen/offscreen/entity_state if activeEntities is empty
    return { activeMaps, activeEntities };
}

function entityMatchesPair(pairStr, activeEntities) {
    if (!pairStr) return false;
    const parts = String(pairStr).split(/→|↔/).map((s) => s.trim().toLowerCase());
    // Include pair if at least one non-user character in it is active (or both sides active)
    return parts.some((p) => activeEntities.has(p));
}

/**
 * Serialize canonical state back into LPE's 16-section <internal_states> XML.
 * When `scoped` is true, inactive maps & dormant off-map NPCs not referenced recently
 * are collapsed to compact summary stubs while preserving full identity/color anchors.
 */
export function serializeInternalStates(state, { scoped = false, recentText = '', includeVent = false } = {}) {
    const s = state || emptyState();
    const { activeMaps, activeEntities } = scoped
        ? computeScope(s, recentText)
        : { activeMaps: null, activeEntities: null };

    const lines = ['<internal_states>'];

    // 1. world
    const w = s.world || {};
    lines.push('<state:world>');
    lines.push(`  <ct>${encodeXmlText(w.ct ?? 0)}</ct>`);
    for (const k of worldFields) {
        if (k === 'day' && !w.day) continue;
        lines.push(`  <${k}>${encodeXmlText(w[k])}</${k}>`);
    }
    lines.push('</state:world>', '');

    // 2. onscreen
    lines.push('<state:onscreen>');
    for (const e of s.onscreen || []) {
        lines.push('  <ent_on>');
        for (const k of ['name', 'parrott', 'residualMood', 'tfdy', 'salience', 'agenda', 'why', 'end', 'move']) {
            lines.push(`    <${k}>${encodeXmlText(e[k])}</${k}>`);
        }
        if (e.status && !isEmptySentinel(e.status)) {
            lines.push(`    <status>${encodeXmlText(e.status)}</status>`);
        }
        lines.push('  </ent_on>');
    }
    lines.push('</state:onscreen>', '');

    // 3. offscreen_agendas
    lines.push('<state:offscreen_agendas>');
    const omittedOffscreen = [];
    for (const e of s.offscreen_agendas || []) {
        if (scoped && !activeEntities.has((e.name || '').toLowerCase())) {
            omittedOffscreen.push(`${e.name} @ ${e.loc || 'elsewhere'}`);
            continue;
        }
        lines.push('  <ent_off>');
        for (const k of ['name', 'loc', 'agenda', 'why', 'goal', 'end', 'mood', 'tfdy', 'salience']) {
            lines.push(`    <${k}>${encodeXmlText(e[k])}</${k}>`);
        }
        if (e.status && !isEmptySentinel(e.status)) lines.push(`    <status>${encodeXmlText(e.status)}</status>`);
        if (e.preGameStaged) lines.push('    <staged>true</staged>');
        if (e.manual) lines.push('    <manual>true</manual>');
        if (e.pinned) lines.push('    <pinned>true</pinned>');
        lines.push('  </ent_off>');
    }
    if (omittedOffscreen.length) {
        lines.push(`  <!-- Dormant off-map NPCs (full records preserved in store; name them to expand): ${omittedOffscreen.join(' | ')} -->`);
    }
    lines.push('</state:offscreen_agendas>', '');

    // 4. locations
    const loc = s.locations || { map_index: { active_map_id: '∅', active_level: '0', maps: [] }, rooms: [] };
    lines.push('<state:locations>');
    lines.push('  <map_index>');
    lines.push(`    <active_map_id>${encodeXmlText(loc.map_index?.active_map_id)}</active_map_id>`);
    lines.push(`    <active_level>${encodeXmlText(loc.map_index?.active_level ?? '0')}</active_level>`);
    for (const m of loc.map_index?.maps || []) {
        lines.push('    <map>');
        lines.push(`      <id>${encodeXmlText(m.id)}</id>`);
        lines.push(`      <name>${encodeXmlText(m.name)}</name>`);
        for (const lv of m.levels || []) {
            lines.push(`      <level><z>${encodeXmlText(lv.z)}</z><name>${encodeXmlText(lv.name)}</name></level>`);
        }
        lines.push(`      <main_exit>${encodeXmlText(m.main_exit)}</main_exit>`);
        lines.push('    </map>');
    }
    lines.push('  </map_index>');

    const omittedByMap = new Map();
    for (const r of loc.rooms || []) {
        if (scoped && activeMaps.size > 0 && !activeMaps.has(r.map_id)) {
            if (!omittedByMap.has(r.map_id)) omittedByMap.set(r.map_id, []);
            omittedByMap.get(r.map_id).push(r.id);
            continue;
        }
        const tag = r.kind === 'load' ? 'loc_load' : 'loc_rend';
        lines.push(`  <${tag}>`);
        for (const k of ['id', 'map_id', 'name', 'dim', 'bbox', 'anchor', 'features', 'adj', 'grid', 'occupants', 'exits']) {
            lines.push(`    <${k}>${encodeXmlText(r[k])}</${k}>`);
        }
        if (r.style && !isEmptySentinel(r.style)) {
            lines.push(`    <style>${encodeXmlText(r.style)}</style>`);
        }
        if (Number.isFinite(Number(r.elev)) && Number(r.elev) !== 0) {
            lines.push(`    <elev>${encodeXmlText(String(Number(r.elev)))}</elev>`);
        }
        if (Array.isArray(r.objects) && r.objects.length > 0) {
            lines.push(`    <objects>${encodeXmlText(JSON.stringify(r.objects))}</objects>`);
        }
        lines.push(`  </${tag}>`);
    }
    for (const [mid, roomIds] of omittedByMap.entries()) {
        lines.push(`  <!-- Inactive map "${mid}" preserved in store (${roomIds.length} rooms: ${roomIds.join(', ')}) -->`);
    }
    lines.push('</state:locations>', '');

    // 5. entityMem
    lines.push('<state:entityMem>');
    for (const em of s.entityMem || []) {
        if (scoped && !activeEntities.has((em.name || '').toLowerCase())) continue;
        lines.push('  <ent_mem>');
        lines.push(`    <name>${encodeXmlText(em.name)}</name>`);
        for (const mem of (em.entries || []).slice(-20)) {
            lines.push(`    <mem>${encodeXmlText(mem)}</mem>`);
        }
        lines.push('  </ent_mem>');
    }
    lines.push('</state:entityMem>', '');

    // 6. entity_state
    lines.push('<state:entity_state>');
    const dormantColors = [];
    for (const es of s.entity_state || []) {
        if (scoped && !activeEntities.has((es.name || '').toLowerCase())) {
            dormantColors.push(`${es.name}: ${es.fontColor || 'unassigned'}`);
            continue;
        }
        lines.push('  <ent_col>');
        for (const k of ['name', 'fontColor', 'look', 'voice', 'persona', 'private']) {
            lines.push(`    <${k}>${encodeXmlText(es[k])}</${k}>`);
        }
        if (es.status && !isEmptySentinel(es.status)) lines.push(`    <status>${encodeXmlText(es.status)}</status>`);
        if (es.preGameStaged) lines.push('    <staged>true</staged>');
        if (es.manual) lines.push('    <manual>true</manual>');
        if (es.pinned) lines.push('    <pinned>true</pinned>');
        lines.push('  </ent_col>');
    }
    if (dormantColors.length) {
        lines.push(`  <!-- Locked colors for dormant NPCs (preserved in store): ${dormantColors.join(' | ')} -->`);
    }
    lines.push('</state:entity_state>', '');

    // 7. thoughts
    lines.push('<state:thoughts>');
    for (const th of s.thoughts || []) {
        lines.push('  <ent_think>');
        for (const k of ['name', 'tQ1', 'tQ2', 'tQ3', 'tQ4', 'tQ5']) {
            lines.push(`    <${k}>${encodeXmlText(th[k])}</${k}>`);
        }
        lines.push('  </ent_think>');
    }
    lines.push('</state:thoughts>', '');

    // 8. dam
    lines.push('<state:dam>');
    for (const d of s.dam || []) {
        if (scoped && !entityMatchesPair(d.pair, activeEntities)) continue;
        lines.push('  <ent_dam>');
        for (const k of ['pair', 'sluice', 'filters', 'misc', 'intent']) {
            lines.push(`    <${k}>${encodeXmlText(d[k])}</${k}>`);
        }
        lines.push('  </ent_dam>');
    }
    lines.push('</state:dam>', '');

    // 9. pair
    lines.push('<state:pair>');
    for (const p of s.pair || []) {
        if (scoped && !entityMatchesPair(p.names, activeEntities)) continue;
        lines.push('  <pair>');
        for (const k of ['names', 'mode', 'dam', 'matrix', 'wall']) {
            lines.push(`    <${k}>${encodeXmlText(p[k])}</${k}>`);
        }
        lines.push('  </pair>');
    }
    lines.push('</state:pair>', '');

    // 10. tracks
    const tr = s.tracks || {};
    lines.push('<state:tracks>');
    lines.push(`  <main>${encodeXmlText(tr.main)}</main>`);
    for (const t of tr.tracks || []) lines.push(`  <track>${encodeXmlText(t)}</track>`);
    for (const h of tr.history || []) lines.push(`  <history>${encodeXmlText(h)}</history>`);
    lines.push('</state:tracks>', '');

    // 11. arc
    const arc = s.arc || {};
    lines.push('<state:arc>');
    lines.push(`  <info>${encodeXmlText(arc.info)}</info>`);
    lines.push(`  <timeline>${encodeXmlText(arc.timeline)}</timeline>`);
    for (const act of ['ki', 'sho', 'ten', 'ketsu']) {
        lines.push(`  <${act}>`);
        const beats = arc[act] || [];
        if (beats.length) {
            for (const b of beats) lines.push(`    <beat>${encodeXmlText(b)}</beat>`);
        } else {
            lines.push('    <beat>∅</beat>');
        }
        lines.push(`  </${act}>`);
    }
    lines.push('</state:arc>', '');

    // 12. chekhov
    const ch = s.chekhov || {};
    lines.push('<state:chekhov>');
    for (const bucket of ['chamber', 'locked', 'fired']) {
        lines.push(`  <${bucket}>`);
        const bullets = ch[bucket] || [];
        if (bullets.length) {
            for (const b of bullets.slice(0, 20)) lines.push(`    <bullet>${encodeXmlText(b)}</bullet>`);
        } else {
            lines.push('    <bullet>∅</bullet>');
        }
        lines.push(`  </${bucket}>`);
    }
    lines.push('</state:chekhov>', '');

    // 13. inv
    const inv = s.inv || {};
    lines.push('<state:inv>');
    for (const k of ['inv', 'titles', 'status']) {
        lines.push(`  <${k}>${encodeXmlText(inv[k])}</${k}>`);
    }
    lines.push('</state:inv>', '');

    // 14. story_notes
    const sn = s.story_notes || {};
    lines.push('<state:story_notes>');
    for (const k of ['threads', 'seeds', 'motives', 'horizon', 'GremlinNote', 'heckle']) {
        lines.push(`  <${k}>${encodeXmlText(sn[k])}</${k}>`);
    }
    lines.push('</state:story_notes>', '');

    // 15. notebook
    lines.push('<state:notebook>');
    for (const ent of (s.notebook || []).slice(0, 20)) {
        lines.push(`  <ent>${encodeXmlText(ent)}</ent>`);
    }
    lines.push('</state:notebook>');

    // 15b. custom_trackers (emitted only when active trackers exist -> 0 token overhead otherwise)
    const activeTrackers = (s.custom_trackers || []).filter((t) => t && !t.archived && t.title);
    if (activeTrackers.length > 0) {
        lines.push('', '<state:custom_trackers>');
        for (const t of activeTrackers) {
            lines.push(`  <tracker id="${encodeXmlAttr(t.id)}" title="${encodeXmlAttr(t.title)}">`);
            for (const [fk, fv] of Object.entries(t.fields || {})) {
                lines.push(`    <field name="${encodeXmlAttr(fk)}">${encodeXmlText(fv)}</field>`);
            }
            if (t.notes && !isEmptySentinel(t.notes)) {
                lines.push(`    <notes>${encodeXmlText(t.notes)}</notes>`);
            }
            lines.push('  </tracker>');
        }
        lines.push('</state:custom_trackers>');
    }

    // 15c. health (emitted only when persona has explicit injuries/conditions/bodyType -> 0 token overhead otherwise)
    const normHealth = normalizeHealthState(s.health);
    if (hasExplicitHealthData(normHealth)) {
        lines.push('', '<state:health>');
        lines.push(`  <bodyType>${encodeXmlText(normHealth.bodyType)}</bodyType>`);
        lines.push(`  <bloodLoss>${encodeXmlText(normHealth.bloodLoss)}</bloodLoss>`);
        lines.push(`  <pain>${encodeXmlText(normHealth.pain)}</pain>`);
        for (const wb of normHealth.wholeBody) {
            const wAttrs = [
                `type="${encodeXmlAttr(wb.type)}"`,
                `sev="${encodeXmlAttr(wb.severity)}"`,
                wb.treated ? 'treated="1"' : '',
                wb.note ? `note="${encodeXmlAttr(wb.note)}"` : '',
            ].filter(Boolean).join(' ');
            lines.push(`  <whole ${wAttrs}>${encodeXmlText(wb.label)}</whole>`);
        }
        for (const [pid, part] of Object.entries(normHealth.parts)) {
            const pAttrs = [
                `id="${encodeXmlAttr(pid)}"`,
                `hp="${encodeXmlAttr(part.hp)}"`,
                part.missing ? 'missing="1"' : '',
                part.prosthetic ? `prosthetic="${encodeXmlAttr(part.prosthetic)}"` : '',
                part.armor ? `armor="${encodeXmlAttr(part.armor)}"` : '',
            ].filter(Boolean).join(' ');
            lines.push(`  <part ${pAttrs}>`);
            for (const c of part.conditions || []) {
                const cAttrs = [
                    `kind="${encodeXmlAttr(c.kind)}"`,
                    `sev="${encodeXmlAttr(c.severity)}"`,
                    c.bleeding ? 'bleed="1"' : '',
                    c.treated ? 'treated="1"' : '',
                    c.scar ? 'scar="1"' : '',
                    c.note ? `note="${encodeXmlAttr(c.note)}"` : '',
                ].filter(Boolean).join(' ');
                lines.push(`    <cond ${cAttrs}>${encodeXmlText(c.label)}</cond>`);
            }
            lines.push('  </part>');
        }
        lines.push('</state:health>');
    }

    // 16. vent
    if (includeVent) {
        lines.push('', '<state:vent>');
        lines.push(`  <vent>${encodeXmlText(s.vent)}</vent>`);
        lines.push('</state:vent>');
    } else {
        lines.push('', '<state:vent><vent></vent></state:vent>');
    }

    lines.push('</internal_states>');
    return lines.join('\n');
}

/**
 * Compact JSON projection of canonical state for the secondary worker prompt.
 * Preserves all active IDs, coordinates, locked fontColors, and active/inactive summaries
 * so the worker emits accurate minimal deltas without paying 35KB context cost.
 */
export function serializeCompactForWorker(state) {
    const s = cloneState(state);
    const usedColors = [];
    for (const es of s.entity_state || []) {
        const m = String(es.fontColor || '').toLowerCase().match(new RegExp(`\\b(${PALETTE.map((p) => p.name).join('|')})\\b`));
        if (m && !usedColors.includes(m[1])) usedColors.push(m[1]);
    }
    const availableColors = PALETTE.filter((p) => !usedColors.includes(p.name)).map((p) => `${p.name} ${p.hex}`);

    const activeMapId = s.locations?.map_index?.active_map_id || '∅';
    const activeRooms = (s.locations?.rooms || [])
        .filter((r) => !activeMapId || activeMapId === '∅' || r.map_id === activeMapId)
        .map((r) => {
            const copy = { ...r };
            if (!copy.style) delete copy.style;
            if (!Number(copy.elev)) delete copy.elev;
            if (!Array.isArray(copy.objects) || copy.objects.length === 0) delete copy.objects;
            return copy;
        });
    const otherRooms = (s.locations?.rooms || [])
        .filter((r) => activeMapId && activeMapId !== '∅' && r.map_id !== activeMapId)
        .map((r) => ({ id: r.id, map_id: r.map_id, name: r.name, occupants: r.occupants }));

    return {
        world: s.world,
        onscreen: s.onscreen,
        offscreen_agendas: s.offscreen_agendas,
        locations: {
            map_index: s.locations.map_index,
            active_rooms: activeRooms,
            inactive_room_stubs: otherRooms,
        },
        entityMem: (s.entityMem || []).map((em) => ({
            name: em.name,
            count: em.entries.length,
            recent: em.entries.slice(-5),
        })),
        entity_state: (s.entity_state || []).map((es) => ({
            name: es.name,
            fontColor: es.fontColor,
            ...(es.look ? { look: es.look } : {}),
            ...(es.voice ? { voice: es.voice } : {}),
            persona: es.persona,
            private: es.private,
            ...(es.status ? { status: es.status } : {}),
            ...(es.preGameStaged ? { preGameStaged: true } : {}),
            ...(es.manual ? { manual: true } : {}),
            ...(es.pinned ? { pinned: true } : {}),
            hasLookAndVoice: Boolean(es.look && es.voice),
        })),
        thoughts_prev: (s.thoughts || []).map((t) => ({ name: t.name, tQ1: t.tQ1 })),
        dam: s.dam,
        pair: s.pair,
        tracks: s.tracks,
        arc: s.arc,
        chekhov: s.chekhov,
        inv: s.inv,
        health: hasExplicitHealthData(s.health) ? s.health : { healthy: true, bodyType: s.health?.bodyType || 'male' },
        story_notes: s.story_notes,
        notebook: s.notebook,
        ...(s.custom_trackers?.some((t) => t && !t.archived)
            ? {
                custom_trackers: s.custom_trackers
                    .filter((t) => t && !t.archived)
                    .map((t) => ({ id: t.id, title: t.title, fields: t.fields || {}, notes: t.notes || '' })),
            }
            : {}),
        availableColors,
    };
}

/** Validate a state object has all expected top-level sections. */
export function validateStateShape(state) {
    if (!state || typeof state !== 'object') return false;
    return SECTIONS.every((k) => k in state);
}
