// Touch gestures E2E (edge swipe for the drawer, pull-to-refresh) via CDP.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = 9341;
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
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-gestures-prof', 'about:blank',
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

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'sessions');

  await evaluate(`
    window.__touch = (el, type, x, y) => {
      const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
      el.dispatchEvent(new TouchEvent(type, {
        touches: type === 'touchend' ? [] : [t],
        changedTouches: [t],
        bubbles: true,
        cancelable: true,
      }));
    };
  `);

  // 1. Edge swipe right opens the drawer.
  const drawerOpen = () => evaluate(`document.getElementById('drawer').getAttribute('aria-hidden') === 'false'`);
  check('drawer starts closed', !(await drawerOpen()));
  await evaluate(`__touch(document.body, 'touchstart', 10, 400)`);
  await evaluate(`__touch(document.body, 'touchend', 150, 405)`);
  await waitFor(`document.getElementById('drawer').getAttribute('aria-hidden') === 'false'`, 5000, 'drawer opened by swipe');
  check('edge swipe opens the drawer', true);

  // 2. Pull-to-refresh on the session list (counts real /api/sessions fetches).
  await evaluate(`
    window.__sessionFetches = 0;
    const original = window.fetch;
    window.fetch = function (...args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0].url;
      if (String(url).includes('/api/sessions')) window.__sessionFetches += 1;
      return original.apply(this, args);
    };
  `);
  await evaluate(`document.getElementById('session-list').scrollTop = 0`);
  await evaluate(`__touch(document.getElementById('session-list'), 'touchstart', 190, 140)`);
  await evaluate(`__touch(document.getElementById('session-list'), 'touchmove', 190, 300)`);
  const pulled = await evaluate(`(() => {
    const el = document.querySelector('.pull-indicator:not([hidden])');
    return el ? el.textContent : '';
  })()`);
  check('pulling down shows the refresh hint', /^(Release to refresh|Suelta para actualizar)$/.test(pulled), pulled);
  await evaluate(`__touch(document.getElementById('session-list'), 'touchend', 190, 300)`);
  // The refresh is a real session reload (dsh scan included): wait for it.
  for (let i = 0; i < 40; i += 1) {
    const hidden = await evaluate(`[...document.querySelectorAll('.pull-indicator')].every((el) => el.hidden)`);
    if (hidden) break;
    await sleep(250);
  }
  const refresh = await evaluate(`({
    fetches: window.__sessionFetches,
    indicatorHidden: [...document.querySelectorAll('.pull-indicator')].every((el) => el.hidden),
  })`);
  check('releasing refreshes the session list', refresh.fetches > 0 && refresh.indicatorHidden, JSON.stringify(refresh));

  // 3. A short pull does nothing.
  const before = await evaluate(`window.__sessionFetches`);
  await evaluate(`__touch(document.getElementById('session-list'), 'touchstart', 190, 140)`);
  await evaluate(`__touch(document.getElementById('session-list'), 'touchmove', 190, 180)`);
  await evaluate(`__touch(document.getElementById('session-list'), 'touchend', 190, 180)`);
  await sleep(600);
  check('a short pull does not refresh', (await evaluate(`window.__sessionFetches`)) === before);

  // 4. Swipe left closes the drawer.
  await evaluate(`__touch(document.getElementById('drawer'), 'touchstart', 330, 400)`);
  await evaluate(`__touch(document.getElementById('drawer'), 'touchend', 190, 405)`);
  await waitFor(`document.getElementById('drawer').getAttribute('aria-hidden') === 'true'`, 5000, 'drawer closed by swipe');
  check('swipe left closes the drawer', true);

  // 5. The theme toggle (in the processes sheet) persists across reloads.
  await evaluate(`document.getElementById('power-btn').click()`);
  await waitFor(`document.getElementById('processes-dialog').open === true`, 5000, 'processes for theme');
  await evaluate(`document.getElementById('theme-toggle').click()`);
  check('the theme toggle switches to light', (await evaluate(`document.documentElement.dataset.theme`)) === 'light');
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'reload');
  check(
    'the theme choice persists after a reload',
    (await evaluate(`document.documentElement.dataset.theme`)) === 'light'
  );
  await evaluate(`localStorage.removeItem('unifia.theme')`);

  // 6. The #machines hash opens the machines panel on a fresh load (tray link).
  await send('Page.navigate', { url: 'about:blank' });
  await sleep(300);
  await send('Page.navigate', { url: `${APP_URL}#machines` });
  await waitFor(
    `(() => { const d = document.getElementById('processes-dialog'); return Boolean(d && d.open); })()`,
    30000,
    'machines dialog from the hash'
  );
  check('the #machines hash opens the machines panel', true);
  await evaluate(`document.getElementById('processes-close').click()`);

  check('no runtime exceptions', exceptions.length === 0, exceptions.join('; '));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  chrome.kill();
}
