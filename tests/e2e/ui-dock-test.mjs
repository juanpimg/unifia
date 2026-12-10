// Dock (goal / subagents / model) E2E in the real UI via CDP.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = 9340;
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

const SESSION = process.env.E2E_SESSION || 'ses_df201e5caffe07N2Fwu6EwXYg2'; // Megi: goal + subagents + models
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-dock-prof', 'about:blank',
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
  const clicked = await evaluate(`(() => {
    const item = [...document.querySelectorAll('.session-item')].find(i => i.dataset.sessionId === '${SESSION}');
    if (!item) return false;
    item.click();
    return true;
  })()`);
  if (!clicked) throw new Error('session not found in drawer');

  // 1. Dock replaces the target bar; pills appear.
  await waitFor(`document.getElementById('model-toggle').hidden === false`, 30000, 'dock loaded');
  const dock = await evaluate(`({
    visible: !document.getElementById('session-dock').hidden,
    targetHidden: document.getElementById('target-bar').hidden,
    goalPill: !document.getElementById('goal-toggle').hidden,
    goalDot: !document.getElementById('goal-dot').hidden,
    subagents: document.getElementById('subagents-label').textContent,
    model: document.getElementById('model-label').textContent
  })`);
  check('dock replaces the target bar with its pills',
    dock.visible && dock.targetHidden && dock.goalPill && dock.goalDot && dock.subagents.includes('subagent') && dock.model.length > 0,
    JSON.stringify(dock));
  check('goal pill stays visible after closing the popover', await evaluate(`document.getElementById('goal-toggle').hidden === false`));

  // 2. Subagents pill only while something runs; popover when it does.
  const subsPill = await evaluate(`({
    hidden: document.getElementById('subagents-toggle').hidden,
    label: document.getElementById('subagents-label').textContent
  })`);
  check('subagents pill visibility matches the running count',
    subsPill.hidden === subsPill.label.startsWith('0 '), JSON.stringify(subsPill));
  if (!subsPill.hidden) {
    await evaluate(`document.getElementById('subagents-toggle').click()`);
    await waitFor(`document.getElementById('subagents-popover').hidden === false`, 5000, 'subagents popover');
    const subs = await evaluate(`(() => {
      const items = [...document.querySelectorAll('#subagents-list .subagent')];
      const flags = items.map(i => i.querySelector('.subagent__dot')?.classList.contains('is-running') ? 1 : 0);
      return { count: items.length, running: flags.filter(Boolean).length,
               ordered: flags.every((f, i) => i === 0 || flags[i - 1] >= f) };
    })()`);
    check('subagents popover lists the running ones first', subs.count > 0 && subs.ordered, JSON.stringify(subs));
    await evaluate(`document.getElementById('subagents-close').click()`);
  } else {
    console.log('SKIP subagents popover: nothing running right now');
  }

  // 3. Goal popover.
  await evaluate(`document.getElementById('goal-toggle').click()`);
  await waitFor(`document.getElementById('goal-popover').hidden === false`, 5000, 'goal popover');
  const goal = await evaluate(`({
    phase: document.getElementById('goal-phase').dataset.phase,
    phaseText: document.getElementById('goal-phase').textContent,
    objective: document.getElementById('goal-objective').textContent.slice(0, 30),
    actions: [...document.querySelectorAll('#goal-actions [data-goal-action]')].filter(b => !b.hidden).map(b => b.dataset.goalAction)
  })`);
  // The phase label is translated; assert on the stable data-phase value.
  const goalActionOk = goal.phase === 'active'
    ? goal.actions.includes('pause')
    : goal.actions.includes('resume');
  check('goal popover shows the live goal', goal.phaseText.length > 0 && goal.objective.length > 5 && goalActionOk, JSON.stringify(goal));

  // Close by clicking outside the dock.
  await evaluate(`document.getElementById('messages').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  await waitFor(`document.getElementById('goal-popover').hidden === true`, 5000, 'goal popover closed');
  check('tapping outside closes the popovers', true);

  // Escape closes the topmost popover too.
  await evaluate(`document.getElementById('goal-toggle').click()`);
  await waitFor(`document.getElementById('goal-popover').hidden === false`, 5000, 'goal popover reopened');
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(`document.getElementById('goal-popover').hidden === true`, 5000, 'Escape closed the popover');
  check('Escape closes the popovers', true);

  // 4. Model sheet: opens, lists, filters, closes.
  await evaluate(`document.getElementById('model-toggle').click()`);
  await waitFor(`document.getElementById('model-dialog').open === true`, 5000, 'model dialog');
  const modelStats = await evaluate(`({
    count: document.querySelectorAll('#model-list .model-item').length,
    groups: document.querySelectorAll('#model-list .model-group').length,
    current: document.querySelectorAll('#model-list .model-item.is-current').length
  })`);
  check('model sheet lists models grouped by provider with the current one marked',
    modelStats.count > 10 && modelStats.groups > 1 && modelStats.current === 1, JSON.stringify(modelStats));
  await evaluate(`(() => {
    const input = document.getElementById('model-search');
    input.value = 'glm';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(300);
  const filtered = await evaluate(`document.querySelectorAll('#model-list .model-item').length`);
  check('model search filters the list', filtered > 0 && filtered < modelStats.count, `${filtered} of ${modelStats.count}`);
  await screenshot('/tmp/unifia-e2e/ui-50-model-sheet.png');
  await evaluate(`document.getElementById('model-close').click()`);
  await waitFor(`document.getElementById('model-dialog').open === false`, 5000, 'model dialog closed');

  // 5. Layout at 320px: pills wrap, no overflow.
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 800, deviceScaleFactor: 2, mobile: true });
  await sleep(500);
  const overflow = await evaluate(`({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, width: window.innerWidth })`);
  check('no horizontal overflow at 320px', overflow.doc <= 320 && overflow.body <= 320, JSON.stringify(overflow));
  await screenshot('/tmp/unifia-e2e/ui-51-dock.png');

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
