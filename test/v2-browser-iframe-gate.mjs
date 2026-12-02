import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, copyFile, lstat, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testbed = resolve(repo, '../Test-playground/Experimental Setup/SillyTavern');
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const temp = resolve(repo, '_tmp');
const host = '127.0.0.1';
const port = 8010;
const origin = 'http://' + host + ':' + port;
const prefix = '/scripts/extensions/third-party/ST-LapisPhilosophorumEngine/';
const entrypoint = prefix + 'src/v2/sillyTavern.js';

async function reservePort(requested) {
    const server = createServer();
    await new Promise((ok, fail) => server.once('error', fail).listen({ host, port: requested, exclusive: true }, ok));
    const assigned = server.address().port;
    await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
    return assigned;
}

const excluded = name => ['.git', 'node_modules', '_tmp'].includes(name) || /^\.env(?:\.|$)/i.test(name) || name.endsWith('.log');

async function syncExtension() {
    const dest = resolve(testbed, 'data/default-user/extensions/ST-LapisPhilosophorumEngine');
    async function remove(path) {
        const info = await lstat(path);
        const actual = await realpath(path);
        assert(!info.isSymbolicLink() && actual.toLowerCase().startsWith(dest.toLowerCase() + sep),
            'Sync target escaped the testbed extension');
        await rm(actual, { recursive: info.isDirectory() });
    }
    async function copyTree(source, target) {
        await mkdir(target, { recursive: true });
        assert.equal((await realpath(target)).toLowerCase(), target.toLowerCase(), 'Linked sync destination');
        const entries = (await readdir(source, { withFileTypes: true })).filter(entry => !excluded(entry.name));
        const names = new Set(entries.map(entry => entry.name));
        const old = new Map((await readdir(target, { withFileTypes: true })).map(entry => [entry.name, entry]));
        for (const name of old.keys()) {
            if (names.has(name)) continue;
            assert(!['.git', 'node_modules'].includes(name), 'Unexpected Git or dependency directory in extension copy');
            await remove(resolve(target, name));
        }
        for (const entry of entries) {
            const from = resolve(source, entry.name);
            const to = resolve(target, entry.name);
            const present = old.get(entry.name);
            assert(!present?.isSymbolicLink(), 'Linked sync destination entry');
            if (present && present.isDirectory() !== entry.isDirectory()) await remove(to);
            if (entry.isDirectory()) await copyTree(from, to);
            else {
                assert(entry.isFile(), 'Unexpected special file in extension source');
                await copyFile(from, to);
            }
        }
    }
    await copyTree(repo, dest);
}

function launch(exe, args, options) {
    const child = spawn(exe, args, { windowsHide: true, ...options });
    const service = { child, result: null };
    service.closed = new Promise(ok => {
        child.once('error', error => { service.error = error; });
        child.once('close', (code, signal) => {
            service.result = { code, signal, error: service.error };
            ok(service.result);
        });
    });
    return service;
}

async function stop(service, shutdown) {
    if (!service) return;
    try { await shutdown(); } catch { /* The process may already be closing. */ }
    const timer = setTimeout(() => service.child.kill(), 8000);
    try {
        const { code, signal, error } = await service.closed;
        if (error) throw error;
        assert.equal(code, 0, 'Expected graceful shutdown, got code ' + code + ', signal ' + signal);
    } finally { clearTimeout(timer); }
}

async function waitForHttp(url, service, timeoutMs = 45000, followsLauncher = false) {
    const deadline = Date.now() + timeoutMs;
    // Windows Chrome may exit its launcher cleanly before the browser opens CDP.
    while (Date.now() < deadline && (!service.result || (followsLauncher && service.result.code === 0)) && !service.error) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'manual' });
            if (response.status === 200) return response;
            await response.body?.cancel();
        } catch { /* Retry until the process or deadline ends. */ }
        await sleep(250);
    }
    if (service.error) throw service.error;
    throw new Error('HTTP readiness failed for ' + url + (service.result ? ' (process exited)' : ''));
}

class CdpClient {
    constructor(url) {
        this.socket = new WebSocket(url);
        this.next = 1;
        this.pending = new Map();
        this.socket.addEventListener('message', event => {
            const message = JSON.parse(String(event.data));
            const pending = this.pending.get(message.id);
            if (pending) {
                this.pending.delete(message.id);
                if (message.error) pending.reject(new Error(message.error.message));
                else pending.resolve(message.result);
            } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'log') {
                const value = message.params.args[0]?.value;
                if (typeof value === 'string' && value.startsWith('[iframe-gate] ')) console.log(value);
            }
        });
        this.socket.addEventListener('close', () => {
            for (const pending of this.pending.values()) pending.reject(new Error('CDP socket closed'));
            this.pending.clear();
        });
    }

    async connect() {
        await new Promise((ok, fail) => {
            if (this.socket.readyState === WebSocket.OPEN) return ok();
            const timeout = setTimeout(() => fail(new Error('CDP connection timed out')), 5000);
            this.socket.addEventListener('open', () => { clearTimeout(timeout); ok(); }, { once: true });
            this.socket.addEventListener('error', () => { clearTimeout(timeout); fail(new Error('CDP connection failed')); }, { once: true });
        });
        return this;
    }

    async send(method, params = {}, timeoutMs = 10000) {
        const id = this.next++;
        const timer = setTimeout(() => {
            this.pending.get(id)?.reject(new Error('CDP timeout: ' + method));
            this.pending.delete(id);
        }, timeoutMs);
        try {
            return await new Promise((resolve, reject) => {
                this.pending.set(id, { resolve, reject });
                this.socket.send(JSON.stringify({ id, method, params }));
            });
        } finally {
            clearTimeout(timer);
            this.pending.delete(id);
        }
    }

    async evaluate(expression, timeoutMs) {
        const result = await this.send('Runtime.evaluate', {
            expression, awaitPromise: true, returnByValue: true,
        }, timeoutMs);
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
    }

    close() { this.socket.close(); }
}

function frameMain(parentOrigin) {
    const pushed = [];
    const send = (kind, payload) => parent.postMessage({ gate: 'lpe-iframe-fixture', kind, ...payload }, parentOrigin);
    const action = {
        async inspect(path) {
            let parentError;
            try { void parent.document; }
            catch (error) { parentError = error.name; }
            const csp = new Promise(resolve => {
                const timer = setTimeout(() => resolve(null), 2000);
                document.addEventListener('securitypolicyviolation', event => {
                    clearTimeout(timer);
                    resolve(event.effectiveDirective);
                }, { once: true });
            });
            await fetch(parentOrigin + '/', { credentials: 'omit' }).catch(() => {});
            return { origin: window.origin, parentError, csp: await csp, bootstrap: LPECard.getState(),
                state: await LPECard.readState('swipe', path), hidden: await LPECard.readState('swipe', path + '/hidden') };
        },
        subscribe(path) { LPECard.subscribe('swipe', path, value => pushed.push(value)); },
        report() { return { revision: LPECard.meta.branchRevision, pushed, cached: LPECard.getState() }; },
        async twice(path) {
            const receipts = [];
            for (const value of [12, 13]) {
                receipts.push(await LPECard.propose({ op: 'replace', path, value }));
            }
            return { receipts, revision: LPECard.meta.branchRevision, pushed };
        },
        async read(path) {
            try { return { result: await LPECard.readState('swipe', path) }; }
            catch (error) { return { error: error.message }; }
        },
        raw(envelope) { parent.postMessage(envelope, parentOrigin); },
    };
    addEventListener('message', async event => {
        const message = event.data;
        if (event.source !== parent || event.origin !== parentOrigin || message?.gate !== 'lpe-iframe-fixture') return;
        try { send('answer', { id: message.id, result: await action[message.action](message.arg) }); }
        catch (error) { send('answer', { id: message.id, error: error.message }); }
    });
    send('ready');
}

async function browserGate(modulePath, frameSource) {
    const { installV2 } = await import(modulePath);
    const channel = 'lpe-widget-bridge-v2';
    const gate = 'lpe-iframe-fixture';
    const checks = [];
    function verify(result, label) {
        if (!result) throw new Error('[iframe-gate] FAIL ' + label);
        checks.push(label);
        console.log('[iframe-gate] PASS ' + label);
    }
    const handlers = new Map();
    const eventSource = {
        on(type, fn) { if (!handlers.has(type)) handlers.set(type, new Set()); handlers.get(type).add(fn); },
        removeListener(type, fn) { handlers.get(type)?.delete(fn); },
        emit(type, ...args) { for (const fn of handlers.get(type) ?? []) fn(...args); },
    };
    const context = {
        eventSource, eventTypes: { CHAT_CHANGED: 'CHAT_CHANGED', MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
        chatId: 'chat-one', chatMetadata: {}, chat: [{ mes: 'Open the gate.' }], extensionSettings: {},
    };
    const surface = document.createElement('div');
    surface.hidden = true;
    document.body.append(surface);
    const frames = new Map();
    const openWindows = new Map();
    const ready = new Set();
    const answers = new Map();
    const rpcResults = new Map();
    const beforeRoute = new Map();
    const errors = [];
    let next = 1;
    const target = {};
    const stop = installV2({ target, getContext: () => context,
        saveChat() {}, saveSettings() {}, onHostError: error => errors.push(error.message),
        widgets: {
            requireBoundSource: true,
            domAdapter: {
                mountFrame(desc) {
                    const iframe = document.createElement('iframe');
                    iframe.setAttribute('sandbox', desc.sandbox);
                    iframe.srcdoc = desc.srcdoc;
                    surface.append(iframe);
                    frames.set(desc.mountId, iframe);
                    openWindows.set(desc.mountId, iframe.contentWindow);
                },
                unmountFrame(id) { frames.get(id)?.remove(); frames.delete(id); },
            },
        },
    });
    const api = target.__lpeV2Api;
    if (!api) throw new Error('v2 host could not initialize in the test page');

    function onFrameMessage(event) {
        const message = event.data;
        if (message?.gate === gate) {
            if (message.kind === 'ready') ready.add(event.source);
            if (message.kind === 'answer') answers.set(message.id, { ...message, source: event.source });
            return;
        }
        if (message?.channel !== channel || message.type !== 'LPE_WIDGET_RPC') return;
        const before = beforeRoute.get(message.id);
        before?.();
        Promise.resolve(api.widgets.handleRpc(message, { source: event.source })).then(result => {
            rpcResults.set(message.id, result);
        }, () => rpcResults.set(message.id, { ok: false, code: 'UNEXPECTED_RPC_ERROR' }));
    }
    window.addEventListener('message', onFrameMessage);

    async function until(get, label) {
        const deadline = performance.now() + 6500;
        while (performance.now() < deadline) {
            const value = get();
            if (value !== undefined && value !== false) return value;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('Timed out waiting for ' + label);
    }

    async function ask(mountId, action, arg) {
        const id = 'fixture:' + next++;
        const source = openWindows.get(mountId);
        await until(() => ready.has(source), mountId + ' bootstrap');
        source.postMessage({ gate, action, arg, id }, '*');
        const answer = await until(() => answers.get(id), mountId + ' ' + action);
        answers.delete(id);
        if (answer.source !== source) throw new Error('Unexpected fixture reply source');
        if (answer.error) throw new Error(mountId + ' ' + action + ' failed: ' + answer.error);
        return answer.result;
    }

    function register(id, path, initial) {
        const capabilities = ['state.read', 'state.write', 'state.propose'];
        api.registerPackage({
            id, version: '1.0.0', engine: '*', digest: 'sha256:' + (id === 'pkg-a' ? 'a' : 'b').repeat(64),
            provides: [], requires: {}, conflicts: [], capabilities, scopes: ['swipe'], overlays: [], uiMounts: [],
            schemas: [{ version: 1, paths: {
                [path]: { scope: 'swipe', type: 'object' },
                [path + '/visible']: { scope: 'swipe', type: 'integer', default: initial },
                [path + '/_secret']: { scope: 'swipe', type: 'string', default: 'private-underscore' },
                [path + '/hidden']: { scope: 'swipe', type: 'string', hidden: true, default: 'private-schema' },
            } }],
        });
        for (const cap of capabilities) api.grant(id, cap);
        api.widgets.registerWidget({ id: id + '-widget', packageId: id, entryType: 'bundle',
            bundleScript: '(' + frameSource + ')(' + JSON.stringify(location.origin) + ');',
            capabilities: ['state.read', 'state.propose'], readPaths: [path], proposePaths: [path + '/visible'] });
    }

    function bind(mount) {
        const source = openWindows.get(mount.mountId);
        api.widgets.bindSource(mount.sessionId, source, message => source.postMessage(message, '*'));
    }

    function mount(id, name, identity, bindNow = true) {
        const entry = api.widgets.mount({ widgetId: id + '-widget', mountId: name, identity, hostOrigin: location.origin });
        verify(frames.get(name)?.isConnected === true, name + ' mounted by the installV2 DOM adapter');
        if (bindNow) bind(entry);
        return entry;
    }

    async function raw(frame, mount, id, before) {
        const envelope = { type: 'LPE_WIDGET_RPC', channel, token: mount.token, id, method: 'state.read',
            payload: { scope: 'swipe', path: '' } };
        if (before) beforeRoute.set(id, before);
        // The real frame sends the message. Teardown for late RPCs runs in the
        // parent after receipt and before routing the already queued event.
        if (before) {
            const source = openWindows.get(frame);
            await until(() => ready.has(source), frame + ' bootstrap');
            source.postMessage({ gate, action: 'raw', arg: envelope, id: 'unobserved' }, '*');
        } else await ask(frame, 'raw', envelope);
        const result = await until(() => rpcResults.get(id), id);
        beforeRoute.delete(id);
        rpcResults.delete(id);
        return result;
    }

    try {
        register('pkg-a', '/a', 10);
        register('pkg-b', '/b', 20);
        eventSource.emit('CHAT_CHANGED');
        const chat1 = api.bindMessage(0);
        const a = mount('pkg-a', 'Frame A', chat1);
        const b = mount('pkg-b', 'Frame B', chat1, false);
        verify((await raw('Frame B', b, 'unbound')).code === 'SOURCE_MISMATCH',
            'unbound real WindowProxy is rejected with requireBoundSource');
        bind(b);
        for (const [frame, path, initial] of [['Frame A', '/a', 10], ['Frame B', '/b', 20]]) {
            const result = await ask(frame, 'inspect', path);
            const desc = frames.get(frame);
            verify(desc.getAttribute('sandbox') === 'allow-scripts' && result.origin === 'null' &&
                result.parentError === 'SecurityError', frame + ' has an opaque sandbox and cannot read parent DOM');
            verify(result.csp === 'connect-src', frame + ' enforces CSP connect-src in Chromium');
            verify(result.bootstrap[path.slice(1)]?.visible === initial && result.state.visible === initial &&
                result.hidden === null && !JSON.stringify(result).includes('private-'),
            frame + ' bootstrap and RPC redact protected and schema-hidden fields');
        }
        verify(frames.size === 2 && openWindows.get('Frame A') !== openWindows.get('Frame B'),
            'two independent frames coexist in Chat 1');
        verify((await raw('Frame B', a, 'cross-frame')).code === 'SOURCE_MISMATCH',
            'Frame B cannot route a request using Frame A session credentials');

        await ask('Frame A', 'subscribe', '/a');
        api.generation.registerAuthority({ scope: 'swipe', prefix: '/a/visible', producerId: 'inline_lpe' });
        const attempt = api.generation.beginGeneration({ identity: chat1, generationId: 'browser-generation' });
        const reply = api.generation.processOutput({ generationId: attempt.generationId,
            text: 'Proceed.<lpe_tail><lpe_receipt>delta: {"a":{"visible":11}}</lpe_receipt></lpe_tail>' });
        const accepted = api.generation.acceptGeneration(attempt.generationId, { textHash: reply.textHash });
        verify(accepted.ok && accepted.revision === 1 && accepted.simulationRevision === 1,
            'accepted generation commits one revision before iframe writes');
        const first = await ask('Frame A', 'report');
        verify(first.revision === 1 && JSON.stringify(first.pushed) === '[{"visible":11}]',
            'Frame A receives projected generation push and refreshed revision');
        const written = await ask('Frame A', 'twice', '/a/visible');
        verify(written.receipts.every(receipt => receipt.ok) && written.revision === 3 &&
            api.read(chat1, 'swipe', '/a/visible') === 13 &&
            JSON.stringify(written.pushed) === '[{"visible":11},{"visible":12},{"visible":13}]',
        'two consecutive LPECard.propose writes succeed with redacted subscription pushes');

        verify(api.revoke('pkg-a', 'state.read'), 'granular read grant is revoked');
        const cache = await ask('Frame A', 'report');
        const denied = await ask('Frame A', 'read', '/a');
        verify(Object.keys(cache.cached).length === 0 && typeof denied.error === 'string',
            'read revocation clears the live iframe cache and rejects reads');
        const revoked = await raw('Frame A', a, 'fully-revoked', () => api.revoke('pkg-a'));
        verify(!frames.has('Frame A') && frames.has('Frame B') && revoked.code === 'SESSION_REVOKED',
            'full package revocation unmounts Frame A and rejects its queued RPC');

        const late = await raw('Frame B', b, 'late-chat-one', () => {
            Object.assign(context, { chatId: 'chat-two', chatMetadata: {}, chat: [{ mes: 'A different gate.' }] });
            eventSource.emit('CHAT_CHANGED');
        });
        verify(frames.size === 0 && late.code === 'SESSION_REVOKED',
            'CHAT_LOADED unmounts remaining Chat 1 frames and rejects a queued late RPC');
        const chat2 = api.bindMessage(0);
        mount('pkg-b', 'Chat 2 Frame', chat2);
        const fresh = await ask('Chat 2 Frame', 'inspect', '/b');
        verify(chat2.chatId !== chat1.chatId && fresh.state.visible === 20 && fresh.bootstrap.b.visible === 20 &&
            api.read(chat1, 'swipe', '/a/visible') === 13 && api.read(chat1, 'swipe', '/b/visible') === 20,
        'Chat 2 receives isolated defaults and Chat 1 state is unchanged');
        verify(errors.length === 0, 'mock SillyTavern lifecycle reported no host exceptions');
        return checks.length;
    } finally {
        window.removeEventListener('message', onFrameMessage);
        stop();
        surface.remove();
    }
}

let server;
let browser;
let cdp;
let browserCdp;
let ownsTemp = false;
let ownsPort = false;
let debugPort;
let debug;
const cleanupErrors = [];

try {
    assert.equal(Number(process.versions.node.split('.')[0]), 24, 'Run this gate with Node v24');
    await access(chrome);
    await reservePort(port);
    ownsPort = true;
    const config = await readFile(resolve(testbed, 'config.yaml'), 'utf8');
    assert.match(config, /^port:\s*8010\s*$/m);
    assert.match(config, /^listen:\s*false\s*$/m);
    assert.match(config, /^browserLaunch:\s*\r?\n\s+enabled:\s*false\s*$/m);
    await mkdir(temp);
    ownsTemp = true;
    await syncExtension();
    const shutdown = 'data:text/javascript,' + encodeURIComponent(
        "process.on('message', message => { if (message === 'shutdown') process.emit('SIGINT'); });");
    server = launch(process.execPath, ['--import', shutdown, 'server.js', '--port', String(port)], {
        cwd: testbed, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    await (await waitForHttp(origin + '/', server)).body?.cancel();
    const served = await waitForHttp(origin + entrypoint, server);
    assert(Buffer.from(await served.arrayBuffer()).equals(await readFile(resolve(repo, 'src/v2/sillyTavern.js'))));
    console.log('PASS SillyTavern HTTP 200 / and byte-identical v2 adapter');

    debugPort = await reservePort(0);
    assert(![8000, 8001, port].includes(debugPort), 'Unexpected debugging port');
    debug = 'http://' + host + ':' + debugPort;
    browser = launch(chrome, ['--headless=new', '--disable-background-networking', '--disable-component-update',
        '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--remote-debugging-address=' + host,
        '--remote-debugging-port=' + debugPort, '--user-data-dir=' + resolve(temp, 'chrome-gate'), 'about:blank'],
    { cwd: repo, stdio: 'ignore' });
    const version = await (await waitForHttp(debug + '/json/version', browser, 45000, true)).json();
    browserCdp = await new CdpClient(version.webSocketDebuggerUrl).connect();
    const pages = await (await waitForHttp(debug + '/json/list', browser, 10000, true)).json();
    const page = pages.find(target => target.type === 'page');
    assert(page?.webSocketDebuggerUrl, 'Chrome has no page target');
    cdp = await new CdpClient(page.webSocketDebuggerUrl).connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urls: ['*://*:8000/*', '*://*:8001/*'] });
    const navigation = await cdp.send('Page.navigate', { url: origin + '/' });
    assert(!navigation.errorText, 'Chrome could not navigate to the testbed');
    for (let i = 0; ; i++) {
        try {
            if (await cdp.evaluate('location.origin === ' + JSON.stringify(origin) + ' && Boolean(document.body)')) break;
        } catch { /* Navigation can discard the old execution context. */ }
        assert(i < 160, 'Chrome did not load the testbed origin');
        await sleep(125);
    }
    console.log('PASS Chrome loaded the SillyTavern page at ' + origin);
    const count = await cdp.evaluate('(' + browserGate.toString() + ')(' +
        JSON.stringify(entrypoint) + ',' + JSON.stringify(frameMain.toString()) + ')', 90000);
    console.log('PASS browser assertions: ' + count);
} catch (error) {
    process.exitCode = 1;
    console.error(error.message);
} finally {
    for (const [name, service, shutdown] of [
        ['Chrome', browser, async () => {
            if (!browserCdp && debug) {
                const status = await fetch(debug + '/json/version', { signal: AbortSignal.timeout(1500) });
                browserCdp = await new CdpClient((await status.json()).webSocketDebuggerUrl).connect();
            }
            await browserCdp?.send('Browser.close', {}, 4000);
        }],
        ['SillyTavern', server, () => {
            if (server.child.connected) server.child.send('shutdown', () => {});
        }],
    ]) {
        if (!service) continue;
        try {
            await stop(service, shutdown);
            if (name === 'Chrome') {
                for (let i = 0; ; i++) {
                    try { await reservePort(debugPort); break; }
                    catch (error) { if (i >= 39) throw error; }
                    await sleep(200);
                }
            }
            console.log('PASS ' + name + ' exited cleanly (code 0)');
        } catch (error) { cleanupErrors.push(name + ': ' + error.message); }
    }
    cdp?.close();
    browserCdp?.close();
    if (ownsPort) {
        try {
            await reservePort(port);
            console.log('PASS 127.0.0.1:8010 closed and bindable');
        } catch (error) { cleanupErrors.push('Port 8010: ' + error.message); }
    }
    if (ownsTemp) {
        try {
            const target = await realpath(temp);
            assert.equal(target.toLowerCase(), resolve(repo, '_tmp').toLowerCase());
            await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
            await assert.rejects(lstat(temp), { code: 'ENOENT' });
            console.log('PASS _tmp removed');
        } catch (error) { cleanupErrors.push('Temporary profile: ' + error.message); }
    }
    for (const error of cleanupErrors) console.error(error);
    if (cleanupErrors.length) process.exitCode = 1;
}
