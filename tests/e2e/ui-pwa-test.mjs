// PWA E2E: the service worker caches the shell and serves it offline.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = 9346;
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
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (!TOKEN || !url.startsWith(BASE)) return originalFetch(input, init);
  const withToken = url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN);
  return originalFetch(withToken, init);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-pwa-prof', 'about:blank',
], { stdio: 'ignore' });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
};

try {
  let targets = null;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      targets = await res.json();
      if (targets.length) break;
    } catch {}
    await sleep(200);
  }
  const page = targets.find((t) => t.type === 'page') || targets[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.text + ' ' + (res.result.exceptionDetails.exception?.description || ''));
    return res.result?.result?.value;
  };
  const waitFor = async (expression, timeout = 20000, label = expression) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await evaluate(expression)) return true;
      await sleep(250);
    }
    throw new Error(`timeout waiting for ${label}`);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'sessions');
  await waitFor(`navigator.serviceWorker.ready.then((r) => Boolean(r.active && r.active.state === 'activated'))`, 30000, 'service worker');

  const cached = await evaluate(`(async () => {
    const keys = await caches.keys();
    const shell = await caches.open('unifia-shell-v1');
    const entries = await shell.keys();
    return { keys, urls: entries.map((request) => new URL(request.url).pathname).sort() };
  })()`);
  check('the service worker is active', true);
  check(
    'the shell is cached',
    cached.keys.includes('unifia-shell-v1') && cached.urls.includes('/app.js') && cached.urls.includes('/'),
    JSON.stringify(cached.urls)
  );

  // Offline: the shell must still load from the cache.
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`Boolean(document.querySelector('.app-bar'))`, 15000, 'offline shell');
  const offline = await evaluate(`({
    title: document.title,
    lib: Boolean(window.UnifiaLib),
    i18n: Boolean(window.UnifiaI18n),
    css: getComputedStyle(document.body).backgroundColor,
  })`);
  check(
    'the app shell loads offline',
    offline.lib && offline.i18n && offline.css === 'rgb(21, 21, 21)',
    JSON.stringify(offline)
  );

  // Back online: normal loading resumes.
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'sessions back online');
  check('the hub loads again when the network returns', true);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  chrome.kill();
}
