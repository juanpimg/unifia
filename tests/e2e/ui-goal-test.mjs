// Goal popover E2E in the real UI via CDP (dsh session).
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
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (!TOKEN || !url.startsWith(BASE)) return originalFetch(input, init);
  const withToken = url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN);
  return originalFetch(withToken, init);
};

const SESSION = process.env.E2E_SESSION || 'session-6b5f9a68-3a14-4590-b83f-fcaecd15aa68';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-goal2-prof', 'about:blank',
], { stdio: 'ignore' });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
};

const goalUrl = `${BASE}/api/sessions/dsh/${SESSION}/goal`;
const post = async (body) => {
  const res = await fetch(goalUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
};
await post({ action: 'create', objective: 'UI goal test', maxGoalRounds: 2 });
await post({ action: 'pause' });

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
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.text);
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
  const clicked = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.session-item')].find(i => i.dataset.sessionId === '${SESSION}');
    if (!item) return false;
    item.click();
    return true;
  })()`);
  if (!clicked) throw new Error('session not found in drawer');

  // 1. The Goal pill opens a popover with the paused goal.
  await waitFor(`document.getElementById('goal-toggle').hidden === false`, 15000, 'goal pill');
  await evaluate(`document.getElementById('goal-toggle').click()`);
  await waitFor(`document.getElementById('goal-popover').hidden === false`, 5000, 'goal popover');
  const bar = await evaluate(`({
    phase: document.getElementById('goal-phase').textContent,
    objective: document.getElementById('goal-objective').textContent,
    rounds: document.getElementById('goal-rounds').textContent,
    actions: [...document.querySelectorAll('#goal-actions [data-goal-action]')].filter(b => !b.hidden).map(b => b.dataset.goalAction)
  })`);
  check('goal popover shows the paused goal', bar.phase.includes('paused') && bar.objective === 'UI goal test' && bar.rounds === '0/2', JSON.stringify(bar));
  check('paused goal offers resume/complete/edit/clear, not pause',
    bar.actions.includes('resume') && !bar.actions.includes('pause'), JSON.stringify(bar.actions));

  // 2. Edit through the dialog.
  await evaluate(`document.querySelector('[data-goal-action="edit"]').click()`);
  await waitFor(`document.getElementById('goal-dialog').open === true`, 5000, 'goal dialog');
  await evaluate(`(() => {
    const input = document.getElementById('goal-objective-input');
    input.value = 'UI goal test (edited)';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('goal-form').requestSubmit();
  })()`);
  await waitFor(`document.getElementById('goal-objective').textContent === 'UI goal test (edited)'`, 15000, 'edited objective');
  check('goal objective edited from the UI', true);
  const rect = await evaluate(`(() => { const r = document.getElementById('goal-popover').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  const clipped = await send('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 3 } });
  fs.writeFileSync('/tmp/unifia-e2e/ui-60-goal-popover.png', Buffer.from(clipped.result.data, 'base64'));

  // 3. Clear closes the popover and offers a new goal.
  await evaluate(`document.querySelector('[data-goal-action="clear"]').click()`);
  await waitFor(`document.getElementById('goal-popover').hidden === true`, 15000, 'goal cleared');
  const after = await evaluate(`({ add: !document.getElementById('goal-add').hidden, goalPillHidden: document.getElementById('goal-toggle').hidden })`);
  check('clearing closes the popover and offers a new goal', after.add === true && after.goalPillHidden === true, JSON.stringify(after));

  // 4. Create dialog offers objective + rounds.
  await evaluate(`document.getElementById('goal-add').click()`);
  await waitFor(`document.getElementById('goal-dialog').open === true`, 5000, 'create dialog');
  const createDialog = await evaluate(`({
    title: document.getElementById('goal-dialog-title').textContent,
    roundsVisible: !document.getElementById('goal-rounds-field').hidden
  })`);
  check('create dialog offers objective and rounds', createDialog.title === 'New goal' && createDialog.roundsVisible, JSON.stringify(createDialog));
  await evaluate(`document.getElementById('goal-cancel').click()`);

  check('no uncaught JS exceptions', exceptions.length === 0, exceptions.join(' ; ').slice(0, 200));
  ws.close();
} catch (error) {
  check('test run', false, error.message);
} finally {
  try { await post({ action: 'clear' }); } catch {}
  chrome.kill('SIGKILL');
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
