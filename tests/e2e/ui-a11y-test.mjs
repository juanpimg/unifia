// Accessibility audit with axe-core in the real UI via CDP.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = 9342;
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
const AXE_SOURCE = fs.readFileSync(process.env.AXE_PATH || '/tmp/opencode/axe.min.js', 'utf8');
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
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-a11y-prof', 'about:blank',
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
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'sessions');
  await evaluate(AXE_SOURCE);

  const audit = async (label) => {
    const raw = await evaluate(`axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] }
    }).then((r) => JSON.stringify(r.violations.map((v) => ({
      id: v.id, impact: v.impact, help: v.help,
      nodes: v.nodes.length, targets: v.nodes.slice(0, 3).map((n) => n.target.join(' '))
    }))))`);
    const violations = JSON.parse(raw);
    const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    for (const v of violations) {
      console.log(`  [${label}] ${v.impact || 'n/a'} ${v.id}: ${v.help} (${v.nodes} nodes: ${v.targets.join(' | ')})`);
    }
    check(`${label}: no serious/critical axe violations`, serious.length === 0,
      serious.map((v) => `${v.id}(${v.nodes})`).join(', '));
    return violations;
  };

  const all = [];
  const runStates = async (prefix) => {
    all.push(...(await audit(`${prefix}home`)));
    await evaluate(`document.getElementById('menu-btn').click()`);
    await waitFor(`document.getElementById('drawer').getAttribute('aria-hidden') === 'false'`, 5000, 'drawer');
    all.push(...(await audit(`${prefix}drawer`)));
    const opened = await evaluate(`(() => {
      const item = document.querySelector('.session-item');
      if (!item) return false;
      item.click();
      return true;
    })()`);
    if (opened) {
      await waitFor(`document.getElementById('drawer').getAttribute('aria-hidden') === 'true'`, 5000, 'drawer closed');
      await sleep(1500);
      all.push(...(await audit(`${prefix}chat`)));
    }
  };

  await runStates('');
  // Second pass with the optional light theme.
  await evaluate(`localStorage.setItem('unifia.theme', 'light')`);
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'sessions (light)');
  await waitFor(`document.documentElement.dataset.theme === 'light'`, 5000, 'light theme applied');
  await evaluate(AXE_SOURCE);
  await runStates('light ');
  await evaluate(`localStorage.removeItem('unifia.theme')`);

  const total = all.length;
  const serious = all.filter((v) => v.impact === 'serious' || v.impact === 'critical').length;
  console.log(`\n${total} violation types, ${serious} serious/critical`);
  if (serious) process.exitCode = 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  chrome.kill();
}
