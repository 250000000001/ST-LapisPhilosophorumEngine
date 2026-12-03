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
const entrypoint = prefix + 'src/v2/cutover.js';
const companions = ['ST-LPE-RPG','ST-LPE-Dynamic-Memory','ST-LPE-Custom-Panel','ST-LPE-Creator-Studio'];
const extensions = ['ST-LapisPhilosophorumEngine', ...companions];

async function reservePort(requested) {
    const server = createServer();
    await new Promise((ok, fail) => server.once('error', fail).listen({ host, port: requested, exclusive: true }, ok));
    const assigned = server.address().port;
    await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
    return assigned;
}

const excluded = name => ['.git', 'node_modules', '_tmp', 'cards'].includes(name.toLowerCase()) || /^\.env(?:\.|$)/i.test(name) || name.endsWith('.log');

async function syncExtension() {
    const destination = resolve(testbed, 'data/default-user/extensions');
    let dest;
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
    for (const name of extensions) {
        dest = resolve(destination, name);
        await copyTree(resolve(repo, '..', name), dest);
        console.log('Synced ' + name);
    }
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
        this.extensionErrors = [];
        this.socket.addEventListener('message', event => {
            const message = JSON.parse(String(event.data));
            const pending = this.pending.get(message.id);
            if (pending) {
                this.pending.delete(message.id);
                if (message.error) pending.reject(new Error(message.error.message));
                else pending.resolve(message.result);
            } else if (message.method === 'Network.responseReceived') {
                this.trackError(message.params.response.url, message.params.response.status >= 400 ? 'HTTP ' + message.params.response.status : null);
            } else if (message.method === 'Runtime.exceptionThrown') {
                const details = message.params.exceptionDetails;
                const urls = [details.url, ...(details.stackTrace?.callFrames ?? []).map(frame => frame.url)];
                for (const url of urls) this.trackError(url, 'uncaught exception');
            } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
                this.trackError(message.params.entry.url, 'browser resource error');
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

    trackError(raw, reason) {
        if (!reason || !raw) return;
        let url;
        try { url = new URL(raw); } catch { return; }
        if (url.origin === origin && extensions.some(name =>
            url.pathname.includes('/third-party/' + name + '/'))) {
            this.extensionErrors.push(reason + ' ' + url.pathname);
        }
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

async function liveGate() {
    let checks = 0;
    function verify(ok, label) {
        if (!ok) throw new Error('[iframe-gate] FAIL ' + label);
        checks++;
        console.log('[iframe-gate] PASS ' + label);
    }
    async function until(get, label, timeout = 35000) {
        const end = performance.now() + timeout;
        while (performance.now() < end) {
            const value = get();
            if (value) return value;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('Timed out: ' + label);
    }
    const names = ['__lpeApi', '__lpeV2Api', '__lpeRpgApi', '__lpeDmApi', '__lpeCustomPanelApi', '__lpeCreatorStudioApi'];
    await until(() => window.SillyTavern?.getContext && names.every(name => window[name]), 'SillyTavern and five live extension APIs');
    const api = window.__lpeV2Api;
    const dm = window.__lpeDmApi;
    verify(window.__lpeApi.version === 1 && api.version === 2 &&
        names.slice(2).every(name => window[name].v2), 'v1 and v2 Core APIs and all four live companion adapters');
    const expected = ['lpe-core', 'st-lpe-creator-studio', 'st-lpe-custom-panel', 'st-lpe-dynamic-memory', 'st-lpe-rpg'];
    verify(expected.every(id => api.lockfile().packages.some(pkg => pkg.id === id)), 'all five packages are in the live lockfile');
    const control = id => document.getElementById(id);
    await until(() => control('lpe_v2_runtime_enabled'), 'Core settings controls');
    verify(control('lpe_v2_runtime_enabled').checked === true &&
        control('lpe_v2_enable_mvu')?.checked === false && control('lpe_legacy_ejs_opt_in')?.checked === false,
        'live settings default to v2 enabled, MVU off and Legacy EJS off');

    const ctx = window.SillyTavern.getContext();
    const { eventSource, event_types: types } = ctx;
    const original = ctx.chat.slice();
    const settings = ctx.extensionSettings.lapis_philosophorum_engine;
    const previous = { transport: settings.workerTransport, model: settings.workerModel, retry: settings.retry.enabled,
        renderer: settings.rendererEnabled, fold: settings.rendererCollapseCode };
    const dmId = 'st-lpe-dynamic-memory';
    const hadGrant = api.lockfile().packages.find(pkg => pkg.id === dmId).grants.includes('state.write');
    let off;
    let messageNode;
    try {
        settings.workerTransport = 'direct';
        settings.workerModel = ''; // Fixture replies use no model or API credentials.
        settings.retry.enabled = false;
        settings.rendererEnabled = true;
        settings.rendererCollapseCode = 'frontend';
        const user = { name: 'Scout', is_user: true, is_system: false, mes: 'Describe the river ford.', extra: {} };
        ctx.chat.push(user);
        const predecessor = api.bindMessage(ctx.chat.length - 1);
        if (!hadGrant) api.grant(dmId, 'state.write');
        verify(dm.v2.commitSnapshot(predecessor, { entries: [{
            id: 'live-ford', title: 'Ford', summary: 'The north trail is dry.', category: 'lore',
            keywords: ['ford'], salience: 1, state: 'active',
        }], lastTurn: 0, branchCursor: '' }, { key: 'live-gate:memory' }).ok,
        'Dynamic Memory seed committed through its loaded adapter');
        // Freeze the fixture's memory after composition so its deferred decay
        // commit does not obscure the one-clock assertion for acceptance.
        await eventSource.emit(types.GENERATION_STARTED, 'normal', {}, false);
        const data = { chat: [
            { role: 'system', content: 'Literal marker <%= 3 + 4 %> should stay literal.' },
            { role: 'user', content: user.mes },
        ] };
        await eventSource.emit(types.CHAT_COMPLETION_PROMPT_READY, data);
        verify(data.__lpeV2Composed === true && data.chat.filter(message =>
            String(message.content).includes('<lpe_dynamic_memory>')).length === 1,
        'live prompt-ready hook stamps the prompt and injects one Dynamic Memory block');
        verify(data.chat.some(message => String(message.content).includes('<%= 3 + 4 %>')),
            'live v2 prompt leaves Legacy EJS unevaluated by default');
        api.revoke(dmId, 'state.write');

        const raw = 'The scout arrives.<lpe_tail><lpe_receipt>delta: {"story_notes":{"vent":"Safe crossing"}}</lpe_receipt></lpe_tail><!-- GFX_END -->';
        const response = { name: 'Guide', is_user: false, is_system: false, mes: raw,
            swipe_id: 0, swipes: [raw], extra: {} };
        ctx.chat.push(response);
        const index = ctx.chat.length - 1;
        const id = api.bindMessage(index);
        const chatNode = document.getElementById('chat');
        messageNode = document.createElement('div');
        messageNode.className = 'mes';
        messageNode.setAttribute('mesid', String(index));
        const messageText = document.createElement('div');
        messageText.className = 'mes_text';
        function appendCode(rawCode) {
            const pre = document.createElement('pre');
            const code = document.createElement('code');
            code.textContent = rawCode;
            pre.append(code);
            messageText.append(pre);
            return pre;
        }
        const example = appendCode("const sample = '<div><script>example()</script></div>';");
        const source = appendCode(`<!doctype html><html><body>Ford widget<script>
            setTimeout(() => {
                if (typeof LPECard.ui?.resize === 'function') LPECard.ui.resize(246);
                else LPECard.resize(246);
            }, 150);
        </script></body></html>`);
        messageNode.append(messageText);
        chatNode.append(messageNode);
        const initialClock = api.simulationRevision(id);
        const commits = [];
        off = api.on('TRANSACTION_COMMITTED', event => {
            if (event.identity?.messageId === id.messageId && event.generationId) commits.push(event);
        });
        await eventSource.emit(types.MESSAGE_RECEIVED, index, 'normal');
        await eventSource.emit(types.GENERATION_ENDED, ctx.chat.length);
        await until(() => commits.length, 'accepted reply from live SillyTavern hooks', 12000);
        verify(commits.length === 1 && api.simulationRevision(id) === initialClock + 1 &&
            api.read(id, 'swipe', '/story_notes/vent') === 'Safe crossing',
        'live accepted reply commits the tail atomically and advances simulation exactly once');

        const hud = await until(() => messageNode.querySelector('.lpe-hud-card'), 'HUD card on the accepted reply');
        const turn = api.read(id, 'swipe', '/world/ct');
        verify(turn > 0 && [...hud.querySelectorAll('.lpe-pill')].some(pill => pill.textContent === 'ct:' + turn),
            'HUD card shows the accepted v2 story turn');
        await eventSource.emit(types.CHARACTER_MESSAGE_RENDERED, index);
        const frame = await until(() => messageText.querySelector('iframe'), 'live inline widget iframe');
        const toggle = messageText.querySelector('[data-lpe-v2-folded="1"]');
        verify(frame.getAttribute('sandbox') === 'allow-scripts' && source.hidden && !example.hidden &&
            toggle?.nextElementSibling === source && messageText.querySelectorAll('iframe').length === 1,
            'live sandbox mounts only frontend HTML and folds its source');
        await until(() => frame.style.height === '246px', 'widget ui.resize sets the live iframe height');
        verify(frame.style.height === '246px', 'live iframe auto-resizes through ui.resize');

        const reread = hud.querySelector('.lpe-reread-btn, .lpe-retry-btn, .lpe-diff-read-btn');
        if (!reread) throw new Error('Accepted HUD is missing its manual re-read control');
        reread.click();
        await until(() => commits.length === 2, 'accepted HUD manual re-read', 12000);
        verify(api.read(id, 'swipe', '/world/ct') === turn &&
            api.read(id, 'swipe', '/story_notes/vent') === 'Safe crossing',
            'live HUD manual re-read accepts a new revision without incrementing the story turn');
    } finally {
        off?.();
        messageNode?.remove();
        ctx.chat.splice(0, ctx.chat.length, ...original);
        settings.workerTransport = previous.transport;
        settings.workerModel = previous.model;
        settings.retry.enabled = previous.retry;
        settings.rendererEnabled = previous.renderer;
        settings.rendererCollapseCode = previous.fold;
        if (hadGrant) api.grant(dmId, 'state.write');
        else api.revoke(dmId, 'state.write');
    }
    return checks;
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
    assert(Buffer.from(await served.arrayBuffer()).equals(await readFile(resolve(repo, 'src/v2/cutover.js'))));
    console.log('PASS SillyTavern HTTP 200 / and byte-identical cutover coordinator');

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
    await cdp.send('Log.enable');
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
    const count = await cdp.evaluate('(' + liveGate.toString() + ')()', 90000);
    assert.deepEqual(cdp.extensionErrors, [], 'Uncaught extension runtime or module import errors');
    console.log('PASS zero uncaught extension runtime or module import errors');
    console.log('PASS live browser assertions: ' + (count + 1));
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
