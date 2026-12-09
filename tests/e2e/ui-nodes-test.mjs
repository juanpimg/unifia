// Merged multi-machine drawer: sessions of every registered node in one list.
// Skips cleanly when no node is registered on the master.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 9351);
const BASE = process.env.UNIFIA_BASE || 'http://127.0.0.1:3000';
const TOKEN =
  process.env.UNIFIA_TOKEN ||
  (() => {
    try {
      return fs.readFileSync(`${process.env.HOME || ''}/.local/state/unifia/token`, 'utf8').trim();
    } catch {
      return '';
    }
  })();
const APP_URL = TOKEN ? `${BASE}/?token=${encodeURIComponent(TOKEN)}` : BASE;
const AUTH = TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const nodes = await (await fetch(`${BASE}/api/nodes${AUTH}`)).json().catch(() => ({ nodes: [] }));
if (!nodes.nodes || nodes.nodes.length === 0) {
  console.log('SKIP: no nodes registered on this master (see docs/connect-machines.md)');
  process.exit(0);
}

const chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-nodes-e2e-prof', 'about:blank',
], { stdio: 'ignore' });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
};

try {
  let targets = null;
  for (let i = 0; i < 50 && !targets?.length; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    } catch {}
    await sleep(200);
  }
  const page = targets.find((t) => t.type === 'page') || targets[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const pending = new Map(); const exceptions = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params?.exceptionDetails?.exception?.description || 'exception');
  };
  const send = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  const waitFor = async (expr, timeout = 30000) => {
    const t = Date.now();
    while (Date.now() - t < timeout) {
      if (await evaluate(expr)) return true;
      await sleep(300);
    }
    return false;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`);
  await sleep(3000);
  await evaluate(`document.getElementById('menu-btn').click()`);
  await sleep(800);

  const merged = await evaluate(`(() => {
    const items = [...document.querySelectorAll('.session-item')];
    const byServer = {};
    for (const item of items) {
      const server = item.dataset.server || 'local';
      byServer[server] = (byServer[server] || 0) + 1;
    }
    const groupServers = [...new Set([...document.querySelectorAll('.session-group__server')].map((el) => el.textContent))];
    return { items: items.length, byServer, groupServers };
  })()`);
  check('the drawer merges every server', Boolean(merged.byServer.local) && nodes.nodes.some((n) => merged.byServer[n.name] > 0), JSON.stringify(merged.byServer));
  // Groups only exist in the Projects view; Recents is the flat default.
  await evaluate(`document.querySelector('[data-drawer-view="projects"]').click()`);
  await sleep(600);
  const groupServers = await evaluate(`[...new Set([...document.querySelectorAll('.session-group__server')].map((el) => el.textContent))]`);
  check('project groups are labelled per machine', groupServers.length >= 2, JSON.stringify(groupServers));
  await evaluate(`document.querySelector('[data-drawer-view="recents"]').click()`);
  await sleep(400);

  const nodeName = nodes.nodes[0].name;
  const opened = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.session-item')].find((i) => (i.dataset.server || 'local') === '${nodeName}');
    if (!item) return null;
    const title = item.querySelector('.session-item__title')?.textContent;
    item.click();
    return title;
  })()`);
  await sleep(4000);
  const view = await evaluate(`({
    badge: document.getElementById('server-badge').hidden ? null : document.getElementById('server-badge').textContent,
    messages: document.querySelectorAll('#messages .message').length
  })`);
  check(`a node session opens and streams from ${nodeName}`, opened !== null && view.badge === nodeName && view.messages > 0, JSON.stringify({ opened, ...view }));

  await evaluate(`document.getElementById('menu-btn').click()`);
  await sleep(500);
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.session-item')].find((i) => (i.dataset.server || 'local') === 'local');
    if (item) item.click();
  })()`);
  await sleep(2500);
  const back = await evaluate(`({ badgeHidden: document.getElementById('server-badge').hidden })`);
  check('local sessions still open without a server badge', back.badgeHidden === true, JSON.stringify(back));

  check('no uncaught JS exceptions', exceptions.length === 0, exceptions.join(' ; ').slice(0, 200));
  ws.close();
} catch (error) {
  check('test run', false, error.message);
} finally {
  chrome.kill('SIGKILL');
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
