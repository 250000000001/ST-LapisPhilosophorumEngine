import { segments, pointer, copyJson, normalizeCommands } from '../schema/paths.js';
import { isHiddenPath } from '../lore/promptProjection.js';
import { freezeData } from '../packages/manifest.js';
import {
    checkCapability,
    isPathUnderPrefix,
    validateRpcEnvelope,
    createRateLimiter,
    DEFAULT_RPC_LIMITS,
} from './capabilities.js';

export const WIDGET_BRIDGE_CHANNEL = 'lpe-widget-bridge-v2';
export const LEGACY_CARD_CHANNELS = Object.freeze(['lpe-card-bridge', 'vexa-card-bridge']);

const SUPPORTED_CHANNELS = new Set([WIDGET_BRIDGE_CHANNEL, ...LEGACY_CARD_CHANNELS]);
const boundedCount = (value, cap) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, cap) : cap;
const MIN_FRAME_HEIGHT = 60;
const MAX_FRAME_HEIGHT = 2400;

export function generateSessionNonce() {
    if (typeof globalThis.crypto?.getRandomValues !== 'function') {
        throw new Error('Cryptographic RNG unavailable for widget session token');
    }
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function safeInlineJson(value) {
    return JSON.stringify(value ?? null)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function defaultThemeVars(themeVars = {}) {
    return {
        scheme: themeVars.scheme || 'dark',
        bg: themeVars.bg || '#11131a',
        mantle: themeVars.mantle || '#161923',
        surface: themeVars.surface || '#1e2230',
        border: themeVars.border || 'rgba(255,255,255,0.12)',
        text: themeVars.text || '#eef1f8',
        subtext: themeVars.subtext || '#b5bdd0',
        muted: themeVars.muted || '#7f889e',
        accent: themeVars.accent || '#7aa2f7',
        green: themeVars.green || '#9ece6a',
        red: themeVars.red || '#f7768e',
        yellow: themeVars.yellow || '#e0af68',
    };
}

export function buildWidgetBridgeBootstrap({
    sessionId,
    token,
    packageId,
    mountId,
    chatId,
    messageUid = '',
    swipeId,
    branchRevision = 0,
    surface = 'inline',
    initialState = {},
    initialVars = {},
    initialPrefs = {},
    themeVars = {},
    hostOrigin = '',
} = {}) {
    const vars = defaultThemeVars(themeVars);
    const cssText = `:root{color-scheme:${vars.scheme};--lpe-vh:600px;--lpe-bg:${vars.bg};--lpe-mantle:${vars.mantle};--lpe-surface:${vars.surface};--lpe-border:${vars.border};--lpe-text:${vars.text};--lpe-subtext:${vars.subtext};--lpe-muted:${vars.muted};--lpe-accent:${vars.accent};--lpe-accent-1:${vars.accent};--lpe-accent-2:${vars.yellow};--lpe-green:${vars.green};--lpe-red:${vars.red};--lpe-yellow:${vars.yellow};--vse-vh:var(--lpe-vh);--vse-bg:var(--lpe-bg);--vse-mantle:var(--lpe-mantle);--vse-surface:var(--lpe-surface);--vse-border:var(--lpe-border);--vse-text:var(--lpe-text);--vse-subtext:var(--lpe-subtext);--vse-muted:var(--lpe-muted);--vse-accent:var(--lpe-accent);--vse-green:var(--lpe-green);--vse-red:var(--lpe-red);--vse-yellow:var(--lpe-yellow);}html,body{margin:0;padding:0;overflow-x:hidden;color:var(--lpe-text);font-family:system-ui,-apple-system,Segoe UI,sans-serif;}`;
    const targetOrigin = hostOrigin && hostOrigin !== 'null' ? hostOrigin : '*';
    const meta = {
        sessionId,
        packageId,
        mountId,
        chatId,
        messageUid,
        swipeId,
        branchRevision,
        surface,
    };

    return `<style data-lpe-widget-css="1">${cssText}</style><script data-lpe-widget-js="1">(function(){
"use strict";
var TOKEN=${safeInlineJson(token)};
var CHANNEL=${safeInlineJson(WIDGET_BRIDGE_CHANNEL)};
var LEGACY_CHANNELS=${safeInlineJson(LEGACY_CARD_CHANNELS)};
var TARGET_ORIGIN=${safeInlineJson(targetOrigin)};
var META=${safeInlineJson(meta)};
var cachedState=${safeInlineJson(initialState)};
var cachedVars=${safeInlineJson(initialVars)};
var cachedPrefs=${safeInlineJson(initialPrefs)};
var pending=new Map();
var stateListeners=new Set();
var varListeners=new Set();
var pathListeners=new Set();
var rpcSeq=1;
var lastHeight=0;
var resizeTimer=null;

function post(method,payload){
  return new Promise(function(resolve,reject){
    var id="r_"+(rpcSeq++);
    var timer=setTimeout(function(){pending.delete(id);reject(new Error("Widget bridge timeout: "+method));},5000);
    pending.set(id,{resolve:resolve,reject:reject,timer:timer});
    try{
      window.parent.postMessage({type:"LPE_WIDGET_RPC",channel:CHANNEL,token:TOKEN,id:id,method:method,payload:payload===undefined?null:payload},TARGET_ORIGIN);
    }catch(err){clearTimeout(timer);pending.delete(id);reject(err);}
  });
}

function postResize(h){
  var num=Math.max(${MIN_FRAME_HEIGHT},Math.min(${MAX_FRAME_HEIGHT},Math.ceil(Number(h)||0)));
  if(Math.abs(num-lastHeight)<2)return;
  lastHeight=num;
  try{
    window.parent.postMessage({type:"LPE_WIDGET_RPC",channel:CHANNEL,token:TOKEN,id:"resize",method:"ui.resize",payload:{height:num}},TARGET_ORIGIN);
  }catch(_e){}
}

function measureAndResize(){
  if(resizeTimer)clearTimeout(resizeTimer);
  resizeTimer=setTimeout(function(){
    resizeTimer=null;
    var b=document.body,d=document.documentElement;
    var h=Math.max(b?b.scrollHeight:0,d?d.scrollHeight:0,b?b.offsetHeight:0);
    if(h>0)postResize(h);
  },80);
}

window.addEventListener("message",function(ev){
  if(!ev||ev.source!==window.parent)return;
  if(TARGET_ORIGIN!=="*"&&ev.origin!==TARGET_ORIGIN)return;
  var msg=ev.data;
  if(!msg||(msg.channel!==CHANNEL&&LEGACY_CHANNELS.indexOf(msg.channel)===-1)||msg.token!==TOKEN)return;
  if(Number.isSafeInteger(msg.branchRevision)&&msg.branchRevision>=META.branchRevision)META.branchRevision=msg.branchRevision;
  if(msg.event==="read-revoked"){cachedState={};cachedVars={};return;}
  if(msg.replyTo&&pending.has(msg.replyTo)){
    var p=pending.get(msg.replyTo);
    pending.delete(msg.replyTo);
    clearTimeout(p.timer);
    if(msg.ok)p.resolve(msg.result);
    else p.reject(new Error(msg.error||"Widget bridge error"));
    return;
  }
  if(msg.event==="state"){
    if(msg.path===undefined||msg.path===""){
      cachedState=msg.payload||{};
      stateListeners.forEach(function(fn){try{fn(cachedState,msg);}catch(_e){}});
    }
    pathListeners.forEach(function(entry){
      if(entry.scope===(msg.scope||"resolved")&&entry.path===(msg.path||"")){
        try{entry.fn(msg.payload,msg);}catch(_e){}
      }
    });
  }else if(msg.event==="vars"&&msg.payload){
    cachedVars=msg.payload;
    varListeners.forEach(function(fn){try{fn(cachedVars);}catch(_e){}});
  }else if(msg.event==="prefs"&&msg.payload){
    cachedPrefs=msg.payload;
  }
});

function readDot(obj,path){
  if(!obj||typeof path!=="string")return undefined;
  var parts=path.trim().split("."),cur=obj;
  for(var i=0;i<parts.length;i++){
    var k=parts[i];
    if(!k||k==="__proto__"||k==="constructor"||k==="prototype"||!cur||typeof cur!=="object")return undefined;
    if(!Object.prototype.hasOwnProperty.call(cur,k))return undefined;
    cur=cur[k];
  }
  return cur;
}

var api={
  version:2,
  get meta(){return Object.freeze(Object.assign({},META));},
  readState:function(scope,path){return post("state.read",{scope:scope||"resolved",path:path||""});},
  propose:function(commands,opts){return post("state.propose",Object.assign({commands:commands,swipeId:META.swipeId,branchRevision:META.branchRevision},opts||{}));},
  getHistory:function(opts){return post("state.history",opts||{});},
  subscribe:function(scope,path,fn){
    var entry={scope:scope||"resolved",path:path||"",fn:fn};
    if(typeof fn==="function")pathListeners.add(entry);
    post("state.subscribe",{scope:entry.scope,path:entry.path}).catch(function(){});
    return function(){pathListeners.delete(entry);};
  },
  prefs:Object.freeze({
    get:function(path,opts){return post("prefs.get",Object.assign({path:path||""},opts||{}));},
    set:function(path,value,opts){return post("prefs.set",Object.assign({path:path||"",value:value},opts||{}));},
    remove:function(path,opts){return post("prefs.remove",Object.assign({path:path||""},opts||{}));}
  }),
  resolveMedia:function(ref){return post("media.resolve",typeof ref==="string"?{configuredSrc:ref}:(ref||{}));},
  resize:postResize,
  requestSurface:function(surface,opts){return post("ui.requestSurface",Object.assign({surface:surface},opts||{}));},
  stageInput:function(text){return post("host.stageInput",{text:String(text||"")});},
  submitInput:function(text,opts){return post("host.submitInput",Object.assign({text:String(text||"")},opts||{}));},
  exportClipboard:function(text){return post("export.clipboard",{text:String(text||"")});},
  exportDownload:function(filename,content,mime){return post("export.download",{filename:String(filename||"export.txt"),content:String(content||""),mime:String(mime||"text/plain")});},
  toast:function(message,level){return post("ui.toast",{message:String(message||""),level:String(level||"info")});},
  getState:function(){return JSON.parse(JSON.stringify(cachedState||{}));},
  refreshState:function(){return post("state.read",{scope:"resolved",path:""}).then(function(s){if(s!==undefined)cachedState=s;return s;});},
  getPath:function(path,fallback){var v=readDot(cachedState,path);return v===undefined?fallback:v;},
  getVars:function(){return JSON.parse(JSON.stringify(cachedVars||{}));},
  getVar:function(path,fallback){
    var p=String(path||"").trim();
    var v=readDot(cachedVars,p);
    if(v===undefined&&p.indexOf("stat_data.")!==0)v=readDot(cachedVars,"stat_data."+p);
    if(v===undefined&&p.indexOf("stat_data.")===0)v=readDot(cachedVars,p.slice(10));
    return v===undefined?fallback:v;
  },
  setVar:function(path,value){return post("setVar",{path:String(path||""),value:value,swipeId:META.swipeId,branchRevision:META.branchRevision});},
  patchVars:function(patch){return post("patchVars",{patch:patch,swipeId:META.swipeId,branchRevision:META.branchRevision});},
  fillInput:function(text){return post("fillInput",{text:String(text||"")});},
  onStateChange:function(fn){if(typeof fn==="function")stateListeners.add(fn);return function(){stateListeners.delete(fn);};},
  onVarsChange:function(fn){if(typeof fn==="function")varListeners.add(fn);return function(){varListeners.delete(fn);};}
};
var frozenApi=Object.freeze(api);
Object.defineProperty(window,"LPECard",{value:frozenApi,writable:false,configurable:false});
Object.defineProperty(window,"VexaCard",{value:frozenApi,writable:false,configurable:false});

if(typeof ResizeObserver==="function"){
  try{new ResizeObserver(measureAndResize).observe(document.documentElement);}catch(_e){}
}
window.addEventListener("load",measureAndResize);
if(document.readyState==="complete"||document.readyState==="interactive")measureAndResize();
else document.addEventListener("DOMContentLoaded",measureAndResize);
})();</script>`;
}

// All data delivered to a frame goes through this projection, including cached
// bootstrap data and the values inside history records.
export function projectWidgetRead(policy, { scope = 'resolved', path = '', value, hasHostGrant = () => false, registry } = {}) {
    const cap = checkCapability(policy, 'state.read', { hasHostGrant });
    if (!cap.ok) return cap;
    if (!['resolved', 'swipe', 'chat', 'character', 'global', 'ephemeral'].includes(scope)) {
        return { ok: false, code: 'INVALID_SCOPE', message: 'Unknown state scope' };
    }
    const canonicalPath = pointer(path);
    const intersects = p => policy.readPaths.some(prefix =>
        isPathUnderPrefix(p, prefix) || isPathUnderPrefix(prefix, p));
    if (!intersects(canonicalPath)) return { ok: false, code: 'PATH_DENIED', message: 'Read path denied' };

    function walk(node, keys) {
        const p = pointer(keys);
        if (!intersects(p) || isHiddenPath(keys, { scope, registry })) return undefined;
        const allowed = policy.readPaths.some(prefix => isPathUnderPrefix(p, prefix));
        if (node === null || typeof node !== 'object') return allowed ? node : undefined;
        const pairs = Object.entries(node)
            .map(([key, child]) => [key, walk(child, [...keys, key])])
            .filter(([, child]) => child !== undefined);
        if (!allowed && !pairs.length) return undefined;
        if (!Array.isArray(node)) return Object.fromEntries(pairs);
        const array = [];
        for (const [index, child] of pairs) array[Number(index)] = child;
        return Array.from(array, child => child ?? null);
    }
    const projected = value === undefined ? undefined : walk(copyJson(value), segments(canonicalPath));
    return { ok: true, value: freezeData(projected) };
}

export function createWidgetBridge({
    readState,
    proposeState,
    getHistory,
    subscribeState,
    getCurrentRevision,
    getActiveSwipe,
    preferences,
    mediaBroker,
    hasHostGrant = () => false,
    onResize,
    onRequestSurface,
    onStageInput,
    onSubmitInput,
    onToast,
    onExportClipboard,
    onExportDownload,
    rateLimits = DEFAULT_RPC_LIMITS,
    registry,
    requireBoundSource = false,
    requireConfirmation = () => true,
    now = Date.now,
} = {}) {
    const sessionsById = new Map();
    const sessionsByToken = new Map();

    function identityOfSession(session) {
        return {
            chatId: session.chatId,
            messageId: session.messageUid || session.mountId,
            swipeId: session.swipeId,
            ...(session.characterId ? { characterId: session.characterId } : {}),
        };
    }

    function createSession({
        sessionId,
        packageId,
        mountId,
        chatId,
        messageUid = '',
        swipeId,
        characterId,
        branchRevision = 0,
        surface = 'inline',
        varsPathPrefix = '/card_vars',
        policy,
        source,
        postToWidget,
    } = {}) {
        if (!policy || policy.packageId !== packageId || policy.mountId !== mountId || policy.chatId !== chatId) {
            throw new TypeError('Widget capability policy mismatch');
        }
        if (typeof swipeId !== 'string' || !swipeId.trim()) {
            throw new TypeError('Invalid swipeId for widget session');
        }
        if (source === null) throw new TypeError('Invalid bound frame source');
        const sid = sessionId ?? generateSessionNonce();
        if (sessionsById.has(sid)) throw new Error('Duplicate widget sessionId: ' + sid);
        const token = generateSessionNonce();
        const session = {
            sessionId: sid,
            token,
            packageId,
            mountId,
            chatId,
            messageUid: String(messageUid || ''),
            swipeId,
            characterId: characterId || undefined,
            branchRevision,
            surface,
            varsPathPrefix: pointer(varsPathPrefix),
            policy,
            source,
            postToWidget: typeof postToWidget === 'function' ? postToWidget : null,
            limiter: createRateLimiter(rateLimits, now),
            unsubscribers: new Set(),
            proposeSeq: 0,
            revoked: false,
            revokeReason: null,
        };
        sessionsById.set(sid, session);
        sessionsByToken.set(token, session);
        return freezeData({
            sessionId: sid,
            token,
            packageId,
            mountId,
            chatId,
            messageUid: session.messageUid,
            swipeId,
            ...(characterId ? { characterId } : {}),
            branchRevision,
            surface,
            varsPathPrefix: session.varsPathPrefix,
        });
    }

    function revokeSession(sessionId, reason = 'unmounted') {
        const session = sessionsById.get(sessionId);
        if (!session || session.revoked) return false;
        session.revoked = true;
        session.revokeReason = reason;
        sessionsByToken.delete(session.token);
        sessionsById.delete(sessionId);
        for (const off of session.unsubscribers) {
            try { off(); } catch { /* Ignore teardown listener errors. */ }
        }
        session.unsubscribers.clear();
        session.source = null;
        session.postToWidget = null;
        preferences?.clearSession?.(sessionId);
        return true;
    }

    function revokeByPackage(packageId, reason = 'package-revoked') {
        let count = 0;
        for (const session of sessionsById.values()) {
            if (!session.revoked && session.packageId === packageId && revokeSession(session.sessionId, reason)) {
                count++;
            }
        }
        return count;
    }

    function revokeByChat(chatId, reason = 'chat-changed') {
        let count = 0;
        for (const session of sessionsById.values()) {
            if (!session.revoked && session.chatId === chatId && revokeSession(session.sessionId, reason)) {
                count++;
            }
        }
        return count;
    }

    function revokeBySwipe(chatId, messageUid, activeSwipeId, reason = 'swipe-changed') {
        let count = 0;
        for (const session of sessionsById.values()) {
            if (session.revoked || session.chatId !== chatId) continue;
            if (messageUid && session.messageUid && session.messageUid !== messageUid) continue;
            if (session.swipeId !== activeSwipeId && revokeSession(session.sessionId, reason)) {
                count++;
            }
        }
        return count;
    }

    function revokeAll(reason = 'disposed') {
        let count = 0;
        for (const session of sessionsById.values()) {
            if (!session.revoked && revokeSession(session.sessionId, reason)) count++;
        }
        return count;
    }

    function getSession(sessionId) {
        const s = sessionsById.get(sessionId);
        if (!s) return undefined;
        return freezeData({
            sessionId: s.sessionId,
            packageId: s.packageId,
            mountId: s.mountId,
            chatId: s.chatId,
            messageUid: s.messageUid,
            swipeId: s.swipeId,
            branchRevision: s.branchRevision,
            surface: s.surface,
            revoked: s.revoked,
            revokeReason: s.revokeReason,
        });
    }

    function listSessions() {
        return freezeData([...sessionsById.values()].filter(s => !s.revoked).map(s => ({
            sessionId: s.sessionId,
            packageId: s.packageId,
            mountId: s.mountId,
            chatId: s.chatId,
            messageUid: s.messageUid,
            swipeId: s.swipeId,
            branchRevision: s.branchRevision,
            surface: s.surface,
        })));
    }

    function bindSource(sessionId, source, postToWidget) {
        const session = sessionsById.get(sessionId);
        if (!session || !source || (session.source !== undefined && session.source !== source)) {
            throw new Error('Cannot bind widget frame source');
        }
        session.source = source;
        if (typeof postToWidget === 'function') session.postToWidget = postToWidget;
    }

    function project(policy, options) {
        return projectWidgetRead(policy, { ...options, registry, hasHostGrant });
    }

    function push(session, event, payload) {
        try {
            session.postToWidget?.(freezeData({
                type: 'LPE_WIDGET_EVENT', channel: WIDGET_BRIDGE_CHANNEL,
                token: session.token, branchRevision: session.branchRevision, event, ...payload,
            }));
        } catch { /* The frame can detach between authorization and delivery. */ }
    }

    function revokeRead(packageId) {
        for (const session of sessionsById.values()) {
            if (session.packageId !== packageId) continue;
            for (const off of session.unsubscribers) off();
            session.unsubscribers.clear();
            push(session, 'read-revoked');
        }
    }

    function respond(session, envelope, ok, result = null, code = null, error = null) {
        const reply = freezeData({
            ok,
            ...(ok ? { result } : { code, error }),
        });
        if (session?.postToWidget && envelope?.id !== undefined && envelope?.id !== null) {
            try {
                session.postToWidget(freezeData({
                    type: 'LPE_WIDGET_REPLY',
                    channel: envelope.channel,
                    token: session.token,
                    replyTo: envelope.id,
                    branchRevision: session.branchRevision,
                    ok,
                    result,
                    code,
                    error,
                }));
            } catch { /* Ignore postMessage failures on detached frames. */ }
        }
        return reply;
    }

    function normalizeLegacyVarCommands(session, identity, scope, method, payload) {
        const prefixSegs = segments(session.varsPathPrefix);
        const cmds = [];
        const ensured = new Set();

        function ensureAncestors(varSegs) {
            if (typeof readState !== 'function') return;
            for (let i = 1; i < varSegs.length; i++) {
                const midPath = pointer([...prefixSegs, ...varSegs.slice(0, i)]);
                if (ensured.has(midPath)) continue;
                ensured.add(midPath);
                if (readState(identity, scope, midPath) === undefined) {
                    cmds.push({ op: 'set', path: midPath, value: {} });
                }
            }
        }

        if (method === 'setVar') {
            if (typeof payload?.path !== 'string' || !payload.path.trim()) {
                throw new TypeError('Invalid variable path');
            }
            const varSegs = segments(payload.path);
            ensureAncestors(varSegs);
            cmds.push({ op: 'set', path: pointer([...prefixSegs, ...varSegs]), value: payload.value });
            return cmds;
        }
        const patch = payload?.patch;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new TypeError('Expected plain patch object');
        }
        for (const [k, v] of Object.entries(patch)) {
            const varSegs = segments(k);
            ensureAncestors(varSegs);
            cmds.push({ op: 'set', path: pointer([...prefixSegs, ...varSegs]), value: v });
        }
        return cmds;
    }

    function handleRpc(envelope, context) {
        try { return routeRpc(envelope, context); }
        catch { return respond(null, envelope, false, null, 'RPC_FAILED', 'Widget request failed'); }
    }

    function routeRpc(envelope, { source, userGesture = false, confirmed = false } = {}) {
        const validEnv = validateRpcEnvelope(envelope, rateLimits);
        if (!validEnv.ok) {
            return respond(null, envelope, false, null, validEnv.code, validEnv.message);
        }
        if (!SUPPORTED_CHANNELS.has(envelope.channel)) {
            return respond(null, envelope, false, null, 'INVALID_CHANNEL', 'Unsupported widget bridge channel');
        }
        const session = sessionsByToken.get(envelope.token);
        if (!session || session.revoked) {
            return respond(null, envelope, false, null, 'SESSION_REVOKED', 'Widget session is unknown or revoked');
        }
        if ((requireBoundSource || session.source !== undefined) && (!session.source || source !== session.source)) {
            return respond(null, envelope, false, null, 'SOURCE_MISMATCH', 'RPC source does not match bound frame');
        }
        const rateCheck = session.limiter.allow(envelope.method);
        if (!rateCheck.ok) {
            return respond(session, envelope, false, null, rateCheck.code, rateCheck.message);
        }

        const payload = envelope.payload ?? {};
        const method = envelope.method;
        const identity = identityOfSession(session);

        switch (method) {
            case 'state.read':
            case 'getState':
            case 'getPath':
            case 'getVars':
            case 'getVar': {
                let scope = payload.scope ?? 'resolved';
                let targetPath = '';
                try {
                    if (method === 'getState') {
                        scope = 'resolved';
                        targetPath = '';
                    } else if (method === 'getPath' || method === 'state.read') {
                        targetPath = pointer(payload.path ?? '');
                    } else if (method === 'getVars') {
                        scope = payload.scope ?? 'resolved';
                        targetPath = session.varsPathPrefix;
                    } else {
                        scope = payload.scope ?? 'resolved';
                        const varSegs = segments(String(payload.path ?? ''));
                        targetPath = pointer([...segments(session.varsPathPrefix), ...varSegs]);
                    }
                } catch (error) {
                    return respond(session, envelope, false, null, 'INVALID_PATH', error.message);
                }

                const cap = project(session.policy, { scope, path: targetPath });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (typeof readState !== 'function') {
                    return respond(session, envelope, false, null, 'UNAVAILABLE', 'State reader unavailable');
                }
                let value = project(session.policy, { scope, path: targetPath,
                    value: readState(identity, scope, targetPath) }).value;
                if (method === 'getVar' && value === undefined && typeof payload.path === 'string') {
                    const rawKey = payload.path.trim();
                    const altKey = rawKey.startsWith('stat_data.') ? rawKey.slice(10) : `stat_data.${rawKey}`;
                    const altPath = pointer([...segments(session.varsPathPrefix), ...segments(altKey)]);
                    if (project(session.policy, { scope, path: altPath }).ok) {
                        value = project(session.policy, { scope, path: altPath,
                            value: readState(identity, scope, altPath) }).value;
                    }
                }
                return respond(session, envelope, true, value === undefined ? payload.fallback ?? null : value);
            }

            case 'state.history': {
                const cap = checkCapability(session.policy, 'state.read', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (typeof getHistory !== 'function') {
                    return respond(session, envelope, false, null, 'UNAVAILABLE', 'State history unavailable');
                }
                const history = getHistory({
                    maxTurns: boundedCount(payload.maxTurns, 16),
                    maxChanges: boundedCount(payload.maxChanges, 64),
                    chatId: identity.chatId,
                    branchId: identity.messageId,
                    messageId: identity.messageId,
                    swipeId: identity.swipeId,
                });
                const projected = history.flatMap(record => {
                    const changes = record.changes.flatMap(change => {
                        const { scope, path, op } = change;
                        const before = project(session.policy, { scope, path, value: change.before }).value;
                        const after = project(session.policy, { scope, path, value: change.after }).value;
                        if (JSON.stringify(before) === JSON.stringify(after)) return [];
                        return [{ scope, path, op, ...(before === undefined ? {} : { before }),
                            ...(after === undefined ? {} : { after }) }];
                    });
                    return changes.length ? [{ sequence: record.sequence, revision: record.revision,
                        kind: record.kind, changes }] : [];
                });
                return respond(session, envelope, true, projected);
            }

            case 'state.subscribe': {
                let targetPath = '';
                try { targetPath = pointer(payload.path ?? ''); } catch (error) {
                    return respond(session, envelope, false, null, 'INVALID_PATH', error.message);
                }
                const scope = payload.scope ?? 'resolved';
                const cap = project(session.policy, { scope, path: targetPath });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (typeof subscribeState !== 'function') {
                    return respond(session, envelope, false, null, 'UNAVAILABLE', 'State subscription unavailable');
                }
                let last = JSON.stringify(project(session.policy, { scope, path: targetPath,
                    value: readState?.(identity, scope, targetPath) }).value);
                const off = subscribeState(identity, scope, targetPath, (value, event) => {
                    if (session.revoked) return;
                    const result = project(session.policy, { scope, path: targetPath, value });
                    if (!result.ok) {
                        revokeRead(session.packageId);
                        return;
                    }
                    const current = JSON.stringify(result.value);
                    if (current === last) return;
                    last = current;
                    push(session, 'state', { scope, path: targetPath, payload: result.value ?? null,
                        revision: event?.revision ?? session.branchRevision });
                });
                if (typeof off === 'function') session.unsubscribers.add(off);
                return respond(session, envelope, true, { subscribed: true, scope, path: targetPath });
            }

            case 'state.propose':
            case 'setVar':
            case 'patchVars': {
                const cap = checkCapability(session.policy, 'state.propose', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);

                if (payload.swipeId !== undefined && payload.swipeId !== session.swipeId) {
                    return respond(session, envelope, false, null, 'STALE_SWIPE', 'Widget session swipe does not match proposal swipeId');
                }
                if (typeof getActiveSwipe === 'function') {
                    const liveSwipe = getActiveSwipe(identity);
                    if (liveSwipe !== undefined && liveSwipe !== session.swipeId) {
                        return respond(session, envelope, false, null, 'STALE_SWIPE', 'Active swipe has changed');
                    }
                }
                const expectedRev = payload.branchRevision ?? payload.expectedRevision ?? session.branchRevision;
                if (expectedRev !== session.branchRevision) {
                    return respond(session, envelope, false, null, 'STALE_REVISION', 'Widget branchRevision mismatch');
                }
                if (typeof getCurrentRevision === 'function') {
                    const liveRevision = getCurrentRevision(identity);
                    if (liveRevision !== session.branchRevision) {
                        return respond(session, envelope, false, null, 'STALE_REVISION', 'Live branch revision has advanced');
                    }
                }

                let commands;
                try {
                    const rawCommands = method === 'state.propose'
                        ? payload.commands
                        : normalizeLegacyVarCommands(session, identity, payload.scope ?? 'swipe', method, payload);
                    commands = normalizeCommands(rawCommands);
                } catch (error) {
                    return respond(session, envelope, false, null, 'INVALID_COMMANDS', error.message);
                }

                for (const cmd of commands) {
                    const scope = cmd.scope ?? payload.scope ?? 'swipe';
                    for (const path of [cmd.from, cmd.op === 'test' ? cmd.path : undefined]) {
                        if (path === undefined) continue;
                        if (!checkCapability(session.policy, 'state.read', { path, hasHostGrant }).ok ||
                            isHiddenPath(path, { scope, registry })) {
                            return respond(session, envelope, false, null, 'PATH_DENIED', 'Command source is not readable');
                        }
                        const source = readState?.(identity, scope, path);
                        if (JSON.stringify(project(session.policy, { scope, path, value: source }).value) !== JSON.stringify(source)) {
                            return respond(session, envelope, false, null, 'PATH_DENIED', 'Command source contains hidden data');
                        }
                    }
                    const pathCheck = checkCapability(session.policy, 'state.propose', { path: cmd.path, hasHostGrant });
                    if (!pathCheck.ok) return respond(session, envelope, false, null, pathCheck.code, pathCheck.message);
                    if (cmd.from !== undefined) {
                        const fromCheck = checkCapability(session.policy, 'state.propose', { path: cmd.from, hasHostGrant });
                        if (!fromCheck.ok) return respond(session, envelope, false, null, fromCheck.code, fromCheck.message);
                    }
                }

                if (typeof proposeState !== 'function') {
                    return respond(session, envelope, false, null, 'UNAVAILABLE', 'State proposer unavailable');
                }
                const key = typeof payload.key === 'string' && payload.key.trim()
                    ? payload.key.trim()
                    : `widget:${session.sessionId}:${expectedRev}:${++session.proposeSeq}`;
                const receipt = proposeState({
                    identity,
                    owner: session.packageId,
                    key,
                    expectedRevision: expectedRev,
                    ...(payload.scope !== undefined ? { scope: payload.scope } : {}),
                    ...(payload.expectedScopeRevision !== undefined ? { expectedScopeRevision: payload.expectedScopeRevision } : {}),
                    ...(payload.expectedScopeRevisions !== undefined ? { expectedScopeRevisions: payload.expectedScopeRevisions } : {}),
                    commands,
                });
                if (!receipt?.ok) {
                    return respond(session, envelope, false, null, receipt?.code ?? 'PROPOSE_FAILED', receipt?.message ?? 'Proposal failed');
                }
                session.branchRevision = receipt.revision;
                push(session, 'revision');
                return respond(session, envelope, true, { ...receipt, branchRevision: session.branchRevision });
            }

            case 'prefs.get': {
                const cap = checkCapability(session.policy, 'prefs.read', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (!preferences) return respond(session, envelope, false, null, 'UNAVAILABLE', 'Preferences unavailable');
                try {
                    const value = preferences.get(
                        {
                            scope: payload.scope ?? 'draft',
                            packageId: session.packageId,
                            sessionId: session.sessionId,
                            chatId: session.chatId,
                            swipeId: session.swipeId,
                        },
                        payload.path ?? '',
                        payload.fallback,
                    );
                    return respond(session, envelope, true, value === undefined ? null : value);
                } catch (error) {
                    return respond(session, envelope, false, null, 'INVALID_PREF', error.message);
                }
            }

            case 'prefs.set':
            case 'prefs.remove': {
                const cap = checkCapability(session.policy, 'prefs.write', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (!preferences) return respond(session, envelope, false, null, 'UNAVAILABLE', 'Preferences unavailable');
                const ctx = {
                    scope: payload.scope ?? 'draft',
                    packageId: session.packageId,
                    sessionId: session.sessionId,
                    chatId: session.chatId,
                    swipeId: session.swipeId,
                };
                try {
                    const res = method === 'prefs.set'
                        ? preferences.set(ctx, payload.path ?? '', payload.value)
                        : preferences.remove(ctx, payload.path ?? '');
                    if (!res.ok) return respond(session, envelope, false, null, res.code, res.message);
                    return respond(session, envelope, true, res);
                } catch (error) {
                    return respond(session, envelope, false, null, 'INVALID_PREF', error.message);
                }
            }

            case 'media.resolve': {
                const cap = checkCapability(session.policy, 'media.resolve', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (!mediaBroker) return respond(session, envelope, false, null, 'UNAVAILABLE', 'Media broker unavailable');
                const { runtimeOverride, configuredSrc, packageLocalFallback, placeholder, expectedDigest } = payload;
                return mediaBroker.resolveMediaBytes({ runtimeOverride, configuredSrc, packageLocalFallback,
                    placeholder, expectedDigest, packageId: session.packageId,
                    allowedOrigins: session.policy.mediaOrigins,
                }).then(resolved => {
                    const live = checkCapability(session.policy, 'media.resolve', { hasHostGrant });
                    if (session.revoked || !live.ok) return respond(null, envelope, false, null, 'CAPABILITY_DENIED', 'Media grant expired');
                    if (!resolved.ok) return respond(session, envelope, false, null, resolved.code, resolved.message);
                    return respond(session, envelope, true, resolved);
                }, () => respond(session, envelope, false, null, 'MEDIA_UNAVAILABLE', 'Raster request failed'));
            }

            case 'resize':
            case 'ui.resize': {
                const rawH = Number(payload.height);
                if (!Number.isFinite(rawH)) {
                    return respond(session, envelope, false, null, 'INVALID_PAYLOAD', 'Expected finite resize height');
                }
                const clamped = Math.max(MIN_FRAME_HEIGHT, Math.min(MAX_FRAME_HEIGHT, Math.ceil(rawH)));
                onResize?.(session, clamped);
                return respond(session, envelope, true, { height: clamped });
            }

            case 'ui.requestSurface': {
                const surface = payload.surface;
                const cap = checkCapability(session.policy, 'ui.surface', { surface, hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                session.surface = surface;
                onRequestSurface?.(session, surface, copyJson(payload));
                return respond(session, envelope, true, { surface });
            }

            case 'toast':
            case 'ui.toast': {
                const message = String(payload.message ?? '').slice(0, 300);
                const level = ['info', 'success', 'warning', 'error'].includes(payload.level) ? payload.level : 'info';
                onToast?.(session, { message, level });
                return respond(session, envelope, true, { ok: true, level });
            }

            case 'fillInput':
            case 'host.stageInput': {
                const cap = checkCapability(session.policy, 'host.stageInput', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                const text = String(payload.text ?? '').slice(0, 16000);
                onStageInput?.(session, text);
                return respond(session, envelope, true, { staged: true, length: text.length });
            }

            case 'submitInput':
            case 'host.submitInput': {
                const cap = checkCapability(session.policy, 'host.submitInput', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (requireConfirmation(method) && !(userGesture === true && confirmed === true)) {
                    session.limiter.resetSubmitCooldown();
                    return respond(
                        session,
                        envelope,
                        false,
                        null,
                        'CONFIRMATION_REQUIRED',
                        'host.submitInput requires explicit user gesture and confirmation',
                    );
                }
                const text = String(payload.text ?? '').slice(0, 16000);
                onSubmitInput?.(session, text, { userGesture, confirmed });
                return respond(session, envelope, true, { submitted: true, length: text.length });
            }

            case 'export.clipboard': {
                const cap = checkCapability(session.policy, 'export.clipboard', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (requireConfirmation(method) && !(userGesture === true && confirmed === true)) {
                    return respond(session, envelope, false, null, 'CONFIRMATION_REQUIRED', 'Export requires host confirmation');
                }
                const text = String(payload.text ?? '').slice(0, 65536);
                onExportClipboard?.(session, text);
                return respond(session, envelope, true, { copied: true, length: text.length });
            }

            case 'export.download': {
                const cap = checkCapability(session.policy, 'export.download', { hasHostGrant });
                if (!cap.ok) return respond(session, envelope, false, null, cap.code, cap.message);
                if (requireConfirmation(method) && !(userGesture === true && confirmed === true)) {
                    return respond(session, envelope, false, null, 'CONFIRMATION_REQUIRED', 'Export requires host confirmation');
                }
                const rawName = String(payload.filename ?? 'export.txt').trim() || 'export.txt';
                const filename = rawName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 128);
                const content = String(payload.content ?? '');
                const mime = String(payload.mime ?? 'text/plain').slice(0, 64);
                onExportDownload?.(session, { filename, content, mime });
                return respond(session, envelope, true, { downloaded: true, filename });
            }

            default:
                return respond(session, envelope, false, null, 'DISALLOWED_METHOD', 'Disallowed widget RPC method: ' + method);
        }
    }

    return freezeData({
        createSession,
        bindSource,
        project,
        revokeRead,
        revokeSession,
        revokeByPackage,
        revokeByChat,
        revokeBySwipe,
        revokeAll,
        getSession,
        listSessions,
        handleRpc,
    });
}
