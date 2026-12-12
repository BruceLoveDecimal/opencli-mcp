import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
// @ts-expect-error Adapters are runtime JavaScript modules.
import { probeMedia } from '../adapters/dreamface/_generation.js';

const CHROME = process.env.CHROME_PATH ?? [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const PAGE = `<!doctype html><title>Sign up</title>
<form id="f"><label>Name <input name="name"></label> <button style="cursor:pointer">Submit</button></form>
<p id="out"></p><a href="https://example.com/">Leave</a>
<section role="group" aria-label="Image editor"><button type="button" onclick="document.getElementById('out').textContent='Image selected'">Run</button></section>
<section role="group" aria-label="Video editor"><button type="button" onclick="document.getElementById('out').textContent='Video selected'">Run</button></section>
<script>
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/api/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: e.target.name.value }) });
  document.getElementById('out').textContent = (await r.json()).message;
  console.error('signup done');
});
</script>`;

/** A logged-in page: the token lives in localStorage, as many single-page apps keep it. */
const APP = `<!doctype html><title>App</title><p>Home</p>
<script>localStorage.setItem('auth', JSON.stringify({ token: 'tok-123' })); console.warn('app ready');</script>`;

const UPLOAD = `<!doctype html><title>Uploads</title>
<form><input id="files" aria-label="Files" type="file" accept="image/png" multiple hidden>
<input aria-label="Single" id="single" type="file" hidden>
<input aria-label="Disabled" id="disabled" type="file" disabled hidden></form><p id="out">waiting</p>
<script>
let events = 0;
const input = document.getElementById('files');
input.addEventListener('input', () => events++);
input.addEventListener('change', async () => {
 const files = [...input.files];
 if (location.hash === '#clear') input.value = '';
 const texts = await Promise.all(files.map(file => file.text()));
 document.getElementById('out').textContent = 'handled events=' + events + ' bytes=' + texts.join('|');
});
</script>`;

const RESPONSIVE = `<!doctype html><title>Responsive editor</title>
<section id="history">${Array.from({ length: 900 }, (_, n) => `<p>Historical record ${n}: ${'previous work '.repeat(12)}</p>`).join('')}</section>
<section id="composer"></section>
<style>#composer { position:fixed; bottom:10px; left:5%; width:90%; background:white; } input,textarea { width:95%; } dialog { position:fixed; top:10px; } </style>
<script>
const media = matchMedia('(max-width:700px)');
function editor(parent) {
 const input = document.createElement(media.matches ? 'textarea' : 'input');
 input.placeholder = 'Describe a scene'; parent.append(input); input.focus();
}
function render() {
 const root = document.getElementById('composer'); root.replaceChildren();
 if (!media.matches) { editor(root); return; }
 const entry = document.createElement('div'); entry.textContent='Describe a scene'; entry.tabIndex=0;
 entry.onclick=()=>{ const dialog=document.createElement('dialog'); root.replaceChildren(dialog); dialog.showModal(); editor(dialog); };
 root.append(entry);
}
media.addEventListener('change',render); render();
</script>`;

/** Only the fixture's viewport changes through CDP; every page interaction still uses typed MCP tools. */
async function resizePage(endpoint: string, url: string, width: number, height: number, existing?: WebSocket): Promise<WebSocket> {
  const pages = await (await fetch(`${endpoint}/json/list`)).json() as Array<{ url: string; webSocketDebuggerUrl: string }>;
  const page = pages.find((p) => p.url === url)!;
  const socket = existing ?? new WebSocket(page.webSocketDebuggerUrl);
  try {
    if (!existing) await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('viewport resize timed out')), 3000);
      const receive = (raw: WebSocket.RawData) => {
        const response = JSON.parse(String(raw));
        if (response.id !== 1) return;
        clearTimeout(timer);
        socket.off('message', receive);
        if (response.error) reject(new Error(JSON.stringify(response.error))); else resolve();
      };
      socket.on('message', receive);
      socket.send(JSON.stringify({ id: 1, method: 'Emulation.setDeviceMetricsOverride', params: { width, height, deviceScaleFactor: 1, mobile: false } }));
    });
    // Disconnecting the controlling session resets Chrome's emulation; retain it across the whole flow.
    return socket;
  } catch (error) { socket.close(); throw error; }
}

async function startSite(): Promise<{ url: string; close: () => Promise<void> }> {
  let flaky = 0;
  let visits = 0;
  let pending: http.ServerResponse | undefined;
  const server = http.createServer((req, res) => {
    if (req.url === '/pending') { pending = res; res.writeHead(200, { 'content-type': 'text/html' }); res.write('<!doctype html><html><head><title>Loading</title>'); return; }
    if (req.url === '/release') { pending?.end('</head><body><h1>Ready now</h1></body></html>'); res.end('released'); return; }
    if (req.url === '/file') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=sample.txt' }).end('download evidence'); return; }
    if (req.url === '/download') { res.writeHead(200, { 'content-type': 'text/html' }).end('<a href="/file">Download</a>'); return; }
    if (req.url === '/pixel.gif') {
      res.writeHead(200, { 'content-type': 'image/gif' }).end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'));
      return;
    }
    if (req.url === '/api/signup' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ message: `Welcome, ${JSON.parse(body).name}` })); });
      return;
    }
    if (req.url?.startsWith('/api/me')) {
      if (req.headers.token !== 'tok-123') { res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"login"}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ user: 'ada', echo: req.headers.token }));
      return;
    }
    if (req.url === '/api/flaky') {
      flaky += 1;
      res.writeHead(flaky === 1 ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ try: flaky }));
      return;
    }
    if (req.url === '/visits') { visits += 1; res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Visits</title><p>document loads=${visits}</p><input aria-label="Prompt" oninput="document.getElementById('send').disabled = !this.value.trim()"><button id="send" disabled>Send</button><div role="button" aria-label="Fake">Fake</div>`); return; }
    if (req.url === '/app') { res.writeHead(200, { 'content-type': 'text/html' }).end(APP); return; }
    if (req.url === '/responsive') { res.writeHead(200, { 'content-type': 'text/html' }).end(RESPONSIVE); return; }
    if (req.url === '/upload') { res.writeHead(200, { 'content-type': 'text/html' }).end(UPLOAD); return; }
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function startChrome(): Promise<{ endpoint: string; proc: ChildProcess; profile: string }> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-cdp-chrome-'));
  const proc = spawn(CHROME!, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,800', 'about:blank'], {
    stdio: 'ignore',
    // vitest points HOME at an empty directory; headless Chrome on macOS stalls without the real one (keychain)
    env: { ...process.env, HOME: os.userInfo().homedir },
  });
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 50));
  const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
  return { endpoint: `http://127.0.0.1:${port}`, proc, profile };
}

/** A user adapter in the test HOME: reports the page it runs on. */
function writeDemoAdapter(): void {
  const dir = path.join(os.homedir(), '.opencli-mcp', 'adapters', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'page.js'), `import { defineAdapter } from 'opencli-mcp/adapter-sdk';
export default defineAdapter({
  description: 'The page this command runs on',
  access: 'read',
  args: [{ name: 'timeout_sec', type: 'int', default: 5 }],
  async run({ tab }) { return { title: await tab.title(), url: await tab.url() }; },
});
`);
}

function parse(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const first = (result.content as Array<{ type: string; text?: string }>)[0];
  return JSON.parse(first.text ?? '{}') as Record<string, unknown>;
}

describe.skipIf(!CHROME)('cdp backend', () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  it.each(['browser', 'page'])('confirms saved downloads through a %s endpoint', async (endpointKind) => {
    const site = await startSite(); cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'download-test-'));
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const pages = await (await fetch(`${chrome.endpoint}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
    const endpoint = endpointKind === 'page' ? pages.find((page) => page.type === 'page')!.webSocketDebuggerUrl : chrome.endpoint;
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', endpoint], env: { ...process.env as Record<string, string>, OPENCLI_MCP_DOWNLOAD_DIR: directory }, stderr: 'inherit' });
    const client = new Client({ name: 'download-test', version: '1' }, { capabilities: {} });
    await client.connect(transport); cleanup.push(() => client.close());
    await client.callTool({ name: 'tab_open', arguments: { url: `${site.url}/download` } });
    const action = parse(await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { text: 'Download' } } }));
    const result = parse(await client.callTool({ name: 'tab_download_wait', arguments: { afterSequence: (action.download as { afterSequence: number }).afterSequence, timeoutMs: 5000 } }));
    expect(result, JSON.stringify(result)).toMatchObject({ downloaded: true, state: 'complete' });
    expect(fs.readFileSync(String(result.filename), 'utf8')).toBe('download evidence');
    expect(parse(await client.callTool({ name: 'tab_download_wait', arguments: { afterSequence: 999999, timeoutMs: 10 } }))).toMatchObject({ downloaded: false, state: 'cursor_expired' });
  }, 60_000);

  it.each(['browser', 'page'])('uploads hidden file controls through a %s endpoint', async (endpointKind) => {
    const site = await startSite(); cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });
    const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-fixtures-'));
    cleanup.push(() => fs.rmSync(filesDir, { recursive: true, force: true }));
    const files = [path.join(filesDir, 'one.txt'), path.join(filesDir, 'two.txt')];
    files.forEach((file, index) => fs.writeFileSync(file, `data${index}`));
    const pages = await (await fetch(`${chrome.endpoint}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
    const endpoint = endpointKind === 'page' ? pages.find((p) => p.type === 'page')!.webSocketDebuggerUrl : chrome.endpoint;
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', endpoint, '--allow-origin', site.url], stderr: 'ignore' });
    const client = new Client({ name: 'upload-test', version: '1' }, { capabilities: {} });
    await client.connect(transport); cleanup.push(() => client.close());
    const opened = parse(await client.callTool({ name: 'tab_open', arguments: { url: `${site.url}/upload` } }));
    const ref = /file-input "Files" \[ref=(e\d+)\]/.exec(String(opened.state))![1];
    const act = async (target: Record<string, unknown>, paths: string[]) => parse(await client.callTool({ name: 'tab_act', arguments: { action: 'upload', target, files: paths, observe: true } }));
    const uploaded = await act({ ref }, files);
    expect(uploaded, JSON.stringify(uploaded)).toMatchObject({ ok: true, delivery: 'applied', controlState: 'verified', files: 2,
      fileSelection: [{ name: 'one.txt', size: 5, type: 'text/plain' }, { name: 'two.txt', size: 5, type: 'text/plain' }] });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'handled events=1 bytes=data0|data1', timeout: 3 } })).ok).toBe(true);
    expect(await act({ selector: '#single' }, files)).toMatchObject({ ok: false, error: { code: 'invalid_args' } });
    expect(await act({ selector: '#disabled' }, [files[0]])).toMatchObject({ ok: false, error: { code: 'not_enabled' } });
    expect(await act({ selector: 'input[type=file]' }, [files[0]])).toMatchObject({ ok: false, error: { code: 'selector_ambiguous' } });
    expect(await act({ ref }, [path.join(filesDir, 'missing.txt')])).toMatchObject({ ok: false, error: { code: 'upload_file_unavailable' } });
    expect(await act({ ref }, ['relative.txt'])).toMatchObject({ ok: false, error: { code: 'invalid_args' } });
    await client.callTool({ name: 'tab_goto', arguments: { url: `${site.url}/upload#clear` } });
    const cleared = await act({ selector: '#files' }, [files[0]]);
    expect(cleared).toMatchObject({ ok: true, delivery: 'applied', controlState: 'unverified', files: 0, fileSelection: [] });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'handled events=2 bytes=data0', timeout: 3 } })).ok).toBe(true);
  }, 60_000);

  it('discovers the live editor across viewport changes without guessing coordinates', async () => {
    const site = await startSite(); cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', chrome.endpoint, '--allow-origin', site.url], stderr: 'ignore' });
    const client = new Client({ name: 'responsive-test', version: '1' }, { capabilities: {} });
    await client.connect(transport); cleanup.push(() => client.close());
    const url = `${site.url}/responsive`;
    expect(parse(await client.callTool({ name: 'tab_open', arguments: { url } })).ok).toBe(true);
    let previousRef: string | undefined;
    let viewport: WebSocket | undefined;
    cleanup.push(() => { viewport?.close(); });
    for (const [width, height] of [[1280, 900], [360, 740], [1650, 960], [604, 856]]) {
      viewport = await resizePage(chrome.endpoint, url, width, height, viewport);
      // Wait for the fixture's responsive transition, rather than sleeping or assuming the old DOM survived.
      const settled = parse(await client.callTool({ name: 'tab_expect', arguments: { selector: width <= 700 ? '#composer > div' : '#composer > input', timeout: 3 } }));
      expect(settled.ok, JSON.stringify({ width, settled })).toBe(true);
      if (width <= 700) {
        const found = parse(await client.callTool({ name: 'tab_find', arguments: { target: { text: 'Describe a scene' } } }));
        const entries = (found.result as { entries: Array<{ ref: string; tag: string; visible: boolean; editable: boolean | null }> }).entries;
        const entry = entries.find((e) => e.visible && e.tag === 'div')!;
        expect(entry, JSON.stringify(found)).toBeDefined();
        expect(entry.editable).not.toBe(true);
        expect(parse(await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { ref: entry.ref }, observe: true } })).ok).toBe(true);
      }
      const fields = parse(await client.callTool({ name: 'tab_find', arguments: { target: { selector: 'input, textarea, [contenteditable]' } } }));
      const entries = (fields.result as { entries: Array<{ ref: string; visible: boolean; editable: boolean }> }).entries;
      const field = entries.find((e) => e.visible && e.editable)!;
      expect(field).toBeDefined();
      if (previousRef) expect(parse(await client.callTool({ name: 'tab_act', arguments: { action: 'fill', target: { ref: previousRef }, value: 'must not land' } })).ok).toBe(false);
      const filled = parse(await client.callTool({ name: 'tab_act', arguments: { action: 'fill', target: { ref: field.ref }, value: `scene ${width}`, observe: true } }));
      expect(filled, JSON.stringify(filled)).toMatchObject({ ok: true, verified: true, actual: `scene ${width}` });
      expect(String((filled.after as Record<string, unknown>).state)).toContain(`ref=${field.ref}`);
      previousRef = field.ref;
    }
  }, 60_000);

  it('reports an unfinished document and recovers by observing without replaying navigation', async () => {
    const site = await startSite(); cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', chrome.endpoint], stderr: 'ignore' });
    const client = new Client({ name: 'loading-test', version: '1' }, { capabilities: {} });
    await client.connect(transport); cleanup.push(() => client.close());
    const loading = parse(await client.callTool({ name: 'tab_open', arguments: { url: `${site.url}/pending` } }));
    expect(loading).toMatchObject({ ok: false, error: { code: 'page_not_ready' } });
    await fetch(`${site.url}/release`);
    expect(parse(await client.callTool({ name: 'tab_observe', arguments: {} }))).toMatchObject({ ok: true, state: expect.stringContaining('Ready now') });
  }, 45_000);

  it('exposes viewport, IME and bounded network faults as typed MCP tools', async () => {
    const site = await startSite(); cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', chrome.endpoint, '--allow-origin', site.url], stderr: 'ignore' });
    const client = new Client({ name: 'network-tools-test', version: '1' }, { capabilities: {} });
    await client.connect(transport); cleanup.push(() => client.close());
    expect(parse(await client.callTool({ name: 'tab_open', arguments: { url: site.url } })).ok).toBe(true);
    const resized = parse(await client.callTool({ name: 'browser_viewport', arguments: { width: 360, height: 740, mobile: true } }));
    // the reported mobile flag is the applied emulation, and touch emulation makes the page see a coarse pointer
    expect(resized).toMatchObject({ ok: true, requested: { width: 360, height: 740, mobile: true }, mobile: true, pointerCoarse: true });
    expect(resized.maxTouchPoints).toBeGreaterThan(0);
    expect(resized.touchEmulation).toBeUndefined();
    const inspected = parse(await client.callTool({ name: 'browser_viewport', arguments: { action: 'inspect' } }));
    expect(inspected).toMatchObject({ ok: true, width: resized.width, height: resized.height });
    expect(inspected.width).toBeGreaterThan(0);
    expect(inspected.height).toBeGreaterThan(0);
    expect(parse(await client.callTool({ name: 'browser_viewport', arguments: { action: 'inspect' } }))).toMatchObject({ width: inspected.width, height: inspected.height });
    expect(parse(await client.callTool({ name: 'browser_viewport', arguments: { action: 'reset' } }))).toMatchObject({ ok: true, pointerCoarse: false });
    expect(parse(await client.callTool({ name: 'browser_ime', arguments: { target: { label: 'Name' }, text: '拼', action: 'compose' } }))).toMatchObject({ ok: true, delivered: true, action: 'compose', state: { value: '拼' } });
    expect(parse(await client.callTool({ name: 'browser_ime', arguments: { target: { label: 'Name' }, text: '音', action: 'commit' } }))).toMatchObject({ ok: true, delivered: true, action: 'commit' });
    expect(parse(await client.callTool({ name: 'network_mock', arguments: { url: '/api/signup', status: 503 } }))).toMatchObject({ ok: true, active: true });
    await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { role: 'button', name: 'Submit' } } });
    const failed = parse(await client.callTool({ name: 'network_inspect', arguments: { action: 'list', filter: '/api/signup' } }));
    expect(JSON.stringify(failed)).toContain('503');
    expect(parse(await client.callTool({ name: 'network_mock', arguments: { action: 'clear' } }))).toMatchObject({ ok: true, active: false });
    // every act names its element by meaning, so a host can replay it later without snapshot refs
    const named = parse(await client.callTool({ name: 'tab_act', arguments: { action: 'fill', target: { label: 'Name' }, value: 'Ada' } }));
    expect(named.stableLocator, JSON.stringify(named)).toBeTruthy();
    expect(Object.keys(named.stableLocator as object).every((k) => ['role', 'name', 'testid', 'label', 'text', 'nth'].includes(k))).toBe(true);
    const clicked = parse(await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { role: 'button', name: 'Submit' } } }));
    expect(clicked.stableLocator).toEqual({ role: 'button', name: 'Submit' });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'Welcome, Ada', timeout: 3 } })).ok).toBe(true);
    expect(parse(await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { role: 'link', name: 'Leave' } } })).ok).toBe(true);
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { url: site.url } })).ok).toBe(true);
  }, 60_000);
  it('reloads on tab_goto to the current URL and asserts enabled state in tab_expect', async () => {
    const site = await startSite(); cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', chrome.endpoint, '--allow-origin', site.url], stderr: 'ignore' });
    const client = new Client({ name: 'goto-expect-test', version: '1' }, { capabilities: {} });
    await client.connect(transport); cleanup.push(() => client.close());
    const url = `${site.url}/visits`;
    expect(parse(await client.callTool({ name: 'tab_open', arguments: { url } })).ok).toBe(true);
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'document loads=1' } })).ok).toBe(true);
    // same URL: a real reload, flagged in the result (observe:false and observe:true)
    expect(parse(await client.callTool({ name: 'tab_goto', arguments: { url, observe: false } }))).toMatchObject({ ok: true, reloaded: true });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'document loads=2', timeout: 3 } })).ok).toBe(true);
    expect(parse(await client.callTool({ name: 'tab_goto', arguments: { url } }))).toMatchObject({ ok: true, reloaded: true });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'document loads=3', timeout: 3 } })).ok).toBe(true);
    // reload:false keeps the old no-op
    expect(parse(await client.callTool({ name: 'tab_goto', arguments: { url, observe: false, reload: false } })).reloaded).toBeUndefined();
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'document loads=3', timeout: 1 } })).ok).toBe(true);

    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { selector: '#send', enabled: false, timeout: 1 } })).ok).toBe(true);
    const wrong = parse(await client.callTool({ name: 'tab_expect', arguments: { selector: '#send', enabled: true, timeout: 1 } }));
    expect(wrong).toMatchObject({ ok: false, error: { code: 'expectation_failed' } });
    expect(JSON.stringify(wrong)).toContain('is disabled, expected enabled');
    await client.callTool({ name: 'tab_act', arguments: { action: 'fill', target: { label: 'Prompt' }, value: 'hi' } });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { selector: '#send', enabled: true, timeout: 2 } })).ok).toBe(true);
    const invalid = parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'document', enabled: true } }));
    expect(invalid).toMatchObject({ ok: false, error: { code: 'invalid_args' } });
  }, 60_000);
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

  it('lists and claims tabs it did not open, masks credential headers and releases claimed tabs on finalize', async () => {
    const site = await startSite(); cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });
    // a tab the user (or an earlier server process) opened before this session
    await fetch(`${chrome.endpoint}/json/new?${site.url}/app`, { method: 'PUT' });
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', chrome.endpoint], stderr: 'ignore' });
    const client = new Client({ name: 'claim-test', version: '1' }, { capabilities: {} });
    await client.connect(transport); cleanup.push(() => client.close());

    const listed = parse(await client.callTool({ name: 'tab_list', arguments: { user: true } }));
    const userTabs = listed.userTabs as Array<{ tabId: number; url: string }>;
    const mine = userTabs.find((t) => t.url === `${site.url}/app`);
    expect(mine, JSON.stringify(listed)).toBeDefined();
    expect(parse(await client.callTool({ name: 'tab_claim', arguments: { active: true } }))).toMatchObject({ ok: false, error: { code: 'not_supported' } });
    expect(parse(await client.callTool({ name: 'tab_claim', arguments: { tabId: mine!.tabId, expectedUrl: `${site.url}/other` } }))).toMatchObject({ ok: false, error: { code: 'claim_identity_mismatch' } });
    const claimed = parse(await client.callTool({ name: 'tab_claim', arguments: { tabId: mine!.tabId, observe: true } }));
    expect(claimed, JSON.stringify(claimed)).toMatchObject({ ok: true });
    expect(String(claimed.state)).toContain('Home');
    expect((parse(await client.callTool({ name: 'tab_list', arguments: { user: true } })).userTabs as unknown[]).some((t) => (t as { tabId: number }).tabId === mine!.tabId)).toBe(false);

    // a request carrying a credential header: the name stays visible, the value never reaches the agent
    await client.callTool({ name: 'js', arguments: { code: `const t = await browser.tabs.selected(); await t.evaluate("fetch('/api/me', { headers: { token: JSON.parse(localStorage.getItem('auth')).token } }).then((r) => r.status)", { allowWrite: true })` } });
    // the page's fetch can settle before the browser reports the request finished; poll the capture briefly
    let meEntries: Array<{ seq: number }> = [];
    for (let i = 0; i < 20 && meEntries.length === 0; i++) {
      meEntries = parse(await client.callTool({ name: 'network_inspect', arguments: { action: 'list', filter: '/api/me' } })).entries as Array<{ seq: number }>;
      if (meEntries.length === 0) await new Promise((r) => setTimeout(r, 100));
    }
    const meSeq = meEntries[0].seq;
    const meDetail = parse(await client.callTool({ name: 'network_inspect', arguments: { action: 'detail', seq: meSeq, part: 'request' } }));
    expect(meDetail.requestHeaders, JSON.stringify(meDetail)).toMatchObject({ token: '******' });
    expect(JSON.stringify(meDetail)).not.toContain('tok-123');
    await client.callTool({ name: 'tab_goto', arguments: { url: `${site.url}/`, observe: false } });
    await client.callTool({ name: 'tab_act', arguments: { action: 'fill', target: { label: 'Name' }, value: 'Ada' } });
    await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { role: 'button', name: 'Submit' } } });
    await client.callTool({ name: 'tab_expect', arguments: { text: 'Welcome, Ada' } });
    const list = parse(await client.callTool({ name: 'network_inspect', arguments: { action: 'list', filter: '/api/signup' } }));
    const seq = (list.entries as Array<{ seq: number }>)[0].seq;
    const detail = parse(await client.callTool({ name: 'network_inspect', arguments: { action: 'detail', seq, part: 'request' } }));
    expect(detail.requestHeaders).toMatchObject({ 'content-type': 'application/json' });

    const finalized = parse(await client.callTool({ name: 'session_finalize', arguments: {} }));
    expect(finalized, JSON.stringify(finalized)).toMatchObject({ ok: true });
    const pages = await (await fetch(`${chrome.endpoint}/json/list`)).json() as Array<{ url: string }>;
    expect(pages.some((p) => p.url === `${site.url}/`)).toBe(true);
  }, 60_000);

  it('drives a headless Chrome through the MCP tools, captures its requests and keeps it on allowed origins', async () => {
    const site = await startSite();
    cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', chrome.endpoint, '--allow-origin', site.url],
      stderr: 'ignore',
    });
    const client = new Client({ name: 'cdp-test', version: '1' }, { capabilities: {} });
    await client.connect(transport);
    cleanup.push(() => client.close());

    const opened = parse(await client.callTool({ name: 'tab_open', arguments: { url: `${site.url}/` } }));
    expect(opened.ok).toBe(true);
    expect(String(opened.state)).toContain('button "Submit"');

    const filled = parse(await client.callTool({ name: 'tab_act', arguments: { action: 'fill', target: { label: 'Name' }, value: 'Ada' } }));
    expect(filled).toMatchObject({ ok: true, verified: true });
    const state = parse(await client.callTool({ name: 'tab_observe', arguments: {} }));
    const submit = /button \"Submit\".*?\[ref=(e\d+)\]/.exec(String(state.state));
    expect(submit).not.toBeNull();
    expect(parse(await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { ref: submit![1] } } })).ok).toBe(true);
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'Welcome, Ada' } })).ok).toBe(true);

    // Stable refs used as a scope must resolve in the same identity space as direct targets.
    await client.callTool({ name: 'js', arguments: { code: `const t = await browser.tabs.selected(); await t.evaluate('document.querySelectorAll(\'[role=group]\').forEach(el => el.replaceWith(el.cloneNode(true)))', { allowWrite: true })` } });
    await client.callTool({ name: 'tab_find', arguments: { target: { selector: 'section[aria-label="Video editor"]' } } });
    const scoped = parse(await client.callTool({ name: 'tab_observe', arguments: {} }));
    const imageGroup = /group "Image editor".*?\[ref=(e\d+)\]/.exec(String(scoped.state));
    expect(imageGroup).not.toBeNull();
    const selected = parse(await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { role: 'button', name: 'Run', within: imageGroup![1] }, observe: true } }));
    expect(selected.ok, JSON.stringify(selected)).toBe(true);
    expect(String((selected.after as Record<string, unknown>).state)).toContain('Image selected');
    const missingScope = parse(await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { role: 'button', name: 'Run', within: 'e999999' } } }));
    expect(missingScope).toMatchObject({ ok: false, error: { code: 'stale_ref' } });

    const failedExpect = await client.callTool({ name: 'tab_expect', arguments: { text: 'Goodbye', timeout: 1 } });
    expect(failedExpect.isError).toBe(true);
    expect(JSON.stringify(failedExpect.content)).toContain('expectation_failed');

    const requests = parse(await client.callTool({ name: 'network_inspect', arguments: { action: 'list', filter: '/api/signup' } }));
    expect(JSON.stringify(requests)).toContain('POST');

    const logs = parse(await client.callTool({ name: 'js', arguments: { code: 'const t = await browser.tabs.selected(); (await t.console.read()).entries.map((e) => e.message)' } }));
    expect(JSON.stringify(logs)).toContain('signup done');

    const mediaTab = { evaluate: async (code: string) => {
      const result = parse(await client.callTool({ name: 'js', arguments: { code: `const mediaTab = await browser.tabs.selected(); await mediaTab.evaluate(${JSON.stringify(code)})` } }));
      if (!result.ok) throw new Error(JSON.stringify(result));
      return result.value;
    } };
    expect(await probeMedia(mediaTab, `${site.url}/pixel.gif`, 'image', 2000)).toMatchObject({ readable: true, verification: 'image_decoded', width: 1, height: 1 });
    expect(await probeMedia(mediaTab, `${site.url}/`, 'image', 2000)).toMatchObject({ readable: false });
    expect(await probeMedia(mediaTab, `${site.url}/pixel.gif`, 'video', 2000)).toMatchObject({ readable: false });

    // links and tab_open to other origins are blocked in the browser itself
    await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { role: 'link', name: 'Leave' } } });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { url: site.url } })).ok).toBe(true);
    const outside = await client.callTool({ name: 'tab_open', arguments: { url: 'https://example.com/' } });
    expect(outside.isError).toBe(true);
    expect(JSON.stringify(outside.content)).toContain('not an allowed origin');

    const finalized = parse(await client.callTool({ name: 'session_finalize', arguments: {} }));
    expect(finalized.ok).toBe(true);
  }, 60_000);

  it('launches its own headless Chrome, navigates, reads the console and sends requests with the page session', async () => {
    const site = await startSite();
    cleanup.push(site.close);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--launch', '--chrome', CHROME!, '--allow-origin', site.url],
      // vitest points HOME at an empty directory; headless Chrome on macOS stalls without the real one (keychain)
      env: { ...process.env, HOME: os.userInfo().homedir } as Record<string, string>,
      stderr: 'ignore',
    });
    const client = new Client({ name: 'cdp-launch-test', version: '1' }, { capabilities: {} });
    await client.connect(transport);
    cleanup.push(() => client.close());

    const opened = parse(await client.callTool({ name: 'tab_open', arguments: { url: `${site.url}/` } }));
    expect(opened.ok).toBe(true);

    // before login: the value is missing
    const loggedOut = await client.callTool({ name: 'page_request', arguments: { values: { token: 'localStorage:auth#token' } } });
    expect(loggedOut.isError).toBe(true);
    expect(parse(loggedOut)).toMatchObject({ ok: false, error: { code: 'session_missing', missing: ['token'] } });

    const moved = parse(await client.callTool({ name: 'tab_goto', arguments: { url: `${site.url}/app` } }));
    expect(moved).toMatchObject({ ok: true, title: 'App' });
    expect(String(moved.state)).toContain('Home');
    const outside = await client.callTool({ name: 'tab_goto', arguments: { url: 'https://example.com/' } });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { url: `${site.url}/app` } })).ok, JSON.stringify(outside.content)).toBe(true);

    const logs = parse(await client.callTool({ name: 'console_read', arguments: { levels: ['warn'] } }));
    expect(JSON.stringify(logs.entries)).toContain('app ready');

    expect(parse(await client.callTool({ name: 'page_request', arguments: { values: { token: 'localStorage:auth#token' } } }))).toMatchObject({ ok: true, ready: true, origin: site.url });
    const me = parse(await client.callTool({ name: 'page_request', arguments: {
      values: { token: 'localStorage:auth#token' }, secrets: ['token'], path: '/api/me?t=${token}', headers: { token: '${token}' },
    } }));
    expect(me).toMatchObject({ ok: true, status: 200, contentType: 'application/json', url: '/api/me?t=******', attempts: 1 });
    expect(JSON.parse(String(me.text))).toEqual({ user: 'ada', echo: '******' });

    const unknown = await client.callTool({ name: 'page_request', arguments: { path: '/api/me', headers: { token: '${nope}' } } });
    expect(parse(unknown)).toMatchObject({ ok: false, error: { code: 'invalid_args', names: ['nope'] } });

    const retried = parse(await client.callTool({ name: 'page_request', arguments: { method: 'POST', path: '/api/flaky', body: { a: 1 }, attempts: 2 } }));
    expect(retried).toMatchObject({ ok: true, status: 200, attempts: 2 });
  }, 60_000);

  // An app relaying one embedded view exposes a single page's socket, like Chrome's /devtools/page/<id>.
  it('drives a single page endpoint without opening or closing tabs', async () => {
    const site = await startSite();
    cleanup.push(site.close);
    const chrome = await startChrome();
    cleanup.push(async () => { chrome.proc.kill(); await new Promise((r) => chrome.proc.once('exit', r)); fs.rmSync(chrome.profile, { recursive: true, force: true, maxRetries: 5 }); });
    const pages = await (await fetch(`${chrome.endpoint}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
    const page = pages.find((p) => p.type === 'page')!;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.resolve('src/main.ts'), 'cdp', '--endpoint', page.webSocketDebuggerUrl],
      stderr: 'ignore',
    });
    const client = new Client({ name: 'cdp-page-test', version: '1' }, { capabilities: {} });
    await client.connect(transport);
    cleanup.push(() => client.close());

    const first = parse(await client.callTool({ name: 'tab_open', arguments: { url: `${site.url}/` } }));
    expect(first.ok).toBe(true);
    await client.callTool({ name: 'tab_act', arguments: { action: 'fill', target: { label: 'Name' }, value: 'Lin' } });
    await client.callTool({ name: 'tab_act', arguments: { action: 'click', target: { role: 'button', name: 'Submit' } } });
    expect(parse(await client.callTool({ name: 'tab_expect', arguments: { text: 'Welcome, Lin' } })).ok).toBe(true);

    // site commands borrow the agent's page instead of failing on a page they do not own
    writeDemoAdapter();
    const borrowed = parse(await client.callTool({ name: 'site_run', arguments: { site: 'demo', command: 'page', args: {} } }));
    expect(borrowed).toMatchObject({ ok: true, value: { title: 'Sign up', url: `${site.url}/` } });

    const captured = await client.callTool({ name: 'tab_observe', arguments: { mode: 'both' } });
    expect(captured.isError).not.toBe(true);
    expect((captured.content as Array<{ type: string }>).some((block) => block.type === 'image')).toBe(true);

    // a second tab_open reuses the one page
    const second = parse(await client.callTool({ name: 'tab_open', arguments: { url: `${site.url}/?again` } }));
    expect(second.tab).toBe(first.tab);
    expect(parse(await client.callTool({ name: 'tab_list', arguments: {} })).tabs).toHaveLength(1);

    // finalize releases the page instead of closing it: it belongs to the embedding app
    expect(parse(await client.callTool({ name: 'session_finalize', arguments: {} })).ok).toBe(true);
    const after = await (await fetch(`${chrome.endpoint}/json/list`)).json() as Array<{ type: string; url: string }>;
    expect(after.filter((p) => p.type === 'page').map((p) => p.url)).toContain(`${site.url}/?again`);
  }, 60_000);
});
