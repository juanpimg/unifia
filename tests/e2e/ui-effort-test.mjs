// Effort selector E2E in the real UI via CDP.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = 9344;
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

const SESSION = process.env.E2E_SESSION || 'ses_df201e5caffe07N2Fwu6EwXYg2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-effort-prof', 'about:blank',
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
  const exceptions = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params?.exceptionDetails?.exception?.description || 'exception');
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
  const screenshot = async (path) => {
    const res = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path, Buffer.from(res.result.data, 'base64'));
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'sessions');

  await evaluate(`document.getElementById('menu-btn').click()`);
  await waitFor(`document.getElementById('drawer').getAttribute('aria-hidden') === 'false'`, 5000, 'drawer');
  // The drawer collapses projects by default: expand everything before
  // looking for a specific session.
  for (let i = 0; i < 12; i += 1) {
    const more = await evaluate(`(() => {
      const toggle = [...document.querySelectorAll('.session-more')].find((b) => b.textContent.startsWith('Show all'));
      if (!toggle) return false;
      toggle.click();
      return true;
    })()`);
    if (!more) break;
    await sleep(200);
  }
  await evaluate(`(() => {
    const item = [...document.querySelectorAll('.session-item')].find(i => i.dataset.sessionId === '${SESSION}');
    if (item) item.click();
  })()`);
  await waitFor(`document.getElementById('effort-toggle').hidden === false`, 30000, 'effort pill');
  const initial = await evaluate(`document.getElementById('effort-label').textContent`);
  check('effort pill shows the current effort', initial.length > 0, `effort=${initial}`);

  await evaluate(`document.getElementById('effort-toggle').click()`);
  await waitFor(`document.getElementById('effort-popover').hidden === false`, 5000, 'effort popover');
  const options = await evaluate(`({
    count: document.querySelectorAll('#effort-list .effort-item').length,
    labels: [...document.querySelectorAll('#effort-list .effort-item')].map(b => b.textContent.trim()),
    current: document.querySelectorAll('#effort-list .effort-item.is-current').length
  })`);
  check('effort popover lists the model efforts with the current one marked',
    options.count >= 3 && options.current === 1 && options.labels.includes('Default'), JSON.stringify(options));
  await screenshot('/tmp/unifia-e2e/ui-80-effort.png');

  // Switch to another effort and back.
  const other = options.labels.find((l) => l !== initial && l !== 'Default');
  await evaluate(`(() => {
    const button = [...document.querySelectorAll('#effort-list .effort-item')].find(b => b.textContent.trim() === '${other}');
    if (button) button.click();
  })()`);
  await waitFor(`document.getElementById('effort-label').textContent === '${other}'`, 15000, 'effort changed');
  check('selecting an effort applies it', true, `now=${other}`);
  await evaluate(`document.getElementById('effort-toggle').click()`);
  await waitFor(`document.getElementById('effort-popover').hidden === false`, 5000, 'effort popover again');
  await evaluate(`(() => {
    const button = [...document.querySelectorAll('#effort-list .effort-item')].find(b => b.textContent.trim() === '${initial}');
    if (button) button.click();
  })()`);
  await waitFor(`document.getElementById('effort-label').textContent === '${initial}'`, 15000, 'effort restored');
  check('the effort can be restored', true);

  // Gray background: the body must not be near-black.
  const bg = await evaluate(`getComputedStyle(document.body).backgroundColor`);
  const [r, g, b] = bg.match(/\d+/g).map(Number);
  check('background is a soft gray, not black', r >= 16 && r === g && g === b, bg);

  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 800, deviceScaleFactor: 2, mobile: true });
  await sleep(500);
  const overflow = await evaluate(`({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, width: window.innerWidth })`);
  check('no horizontal overflow at 320px', overflow.doc <= 320 && overflow.body <= 320, JSON.stringify(overflow));
  await screenshot('/tmp/unifia-e2e/ui-81-gray.png');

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
