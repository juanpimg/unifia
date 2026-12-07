// E2E for drafts, text attachments, slash commands, mentions and paging.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = 9347;
const BASE = process.env.UNIFIA_BASE || 'http://127.0.0.1:3000';
const SESSION =
  process.env.E2E_SESSION || 'ses_db30d817affePiO8WyjQk3ts7E';
const BIG_SESSION =
  process.env.E2E_BIG_SESSION || 'ses_df201e5caffe07N2Fwu6EwXYg2';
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-extras-prof', 'about:blank',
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
  const openSession = async (id) => {
    await evaluate(`document.getElementById('menu-btn').click()`);
    await waitFor(`document.getElementById('drawer').getAttribute('aria-hidden') === 'false'`, 5000, 'drawer');
    const clicked = await evaluate(`(() => {
      const item = [...document.querySelectorAll('.session-item')].find(i => i.dataset.sessionId === '${id}');
      if (!item) return false;
      item.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`session ${id} not in the drawer`);
    await waitFor(`document.getElementById('composer-input').offsetParent !== null`, 15000, 'composer');
    await sleep(1200);
  };
  const typeInComposer = async (text) => {
    await evaluate(`(() => {
      const input = document.getElementById('composer-input');
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'sessions');

  // 1. Drafts survive a reload.
  await openSession(SESSION);
  await typeInComposer('draft de prueba');
  await sleep(700); // debounce
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`document.querySelectorAll('.session-item').length > 0`, 30000, 'sessions again');
  await openSession(SESSION);
  const restored = await evaluate(`document.getElementById('composer-input').value`);
  check('drafts survive a reload', restored === 'draft de prueba', JSON.stringify(restored));
  await typeInComposer('');

  // 2. Text file attachments show a chip.
  await evaluate(`(() => {
    const file = new File(['# hola\\n'], 'notas.md', { type: 'text/markdown' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('attach-input');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(`document.querySelectorAll('#composer-attachments .attachment--text').length === 1`, 5000, 'text attachment');
  const chip = await evaluate(`document.querySelector('#composer-attachments .attachment--text').textContent`);
  check('text files attach as a chip', chip.includes('notas.md'), JSON.stringify(chip));
  await evaluate(`document.querySelector('#composer-attachments .attachment__remove').click()`);

  // 3. Slash commands menu.
  await openSession(BIG_SESSION);
  await typeInComposer('/');
  await waitFor(`document.getElementById('composer-menu').hidden === false`, 5000, 'command menu');
  const commandCount = await evaluate(`document.querySelectorAll('#composer-menu-list .composer-menu__item').length`);
  check('typing / lists the harness commands', commandCount > 0, `${commandCount} commands`);
  const firstCommand = await evaluate(`document.querySelector('#composer-menu-list .composer-menu__item .composer-menu__name').textContent`);
  await evaluate(`document.querySelector('#composer-menu-list .composer-menu__item').click()`);
  const afterCommand = await evaluate(`document.getElementById('composer-input').value`);
  check('selecting a command fills the composer', afterCommand.startsWith(firstCommand), JSON.stringify(afterCommand));

  // 4. Agent mentions.
  await typeInComposer('@');
  await waitFor(`document.getElementById('composer-menu').hidden === false`, 5000, 'mention menu');
  const mentionCount = await evaluate(`document.querySelectorAll('#composer-menu-list .composer-menu__item').length`);
  check('typing @ lists agents', mentionCount > 0, `${mentionCount} entries`);
  await evaluate(`document.querySelector('#composer-menu-list .composer-menu__item').click()`);
  const mentions = await evaluate(`document.querySelectorAll('#composer-mentions .attachment--mention').length`);
  check('selecting an agent adds a chip', mentions === 1, `${mentions} chips`);
  await evaluate(`document.querySelector('#composer-mentions .attachment__remove').click()`);
  await typeInComposer('');

  // 5. Paging: the big session opens a window and can load earlier messages.
  const before = await evaluate(`document.querySelectorAll('#messages .message').length`);
  const loadEarlierVisible = await evaluate(`document.getElementById('load-earlier').hidden === false`);
  check('big sessions open a window with "load earlier"', loadEarlierVisible, `${before} messages rendered`);
  if (loadEarlierVisible) {
    await evaluate(`document.getElementById('load-earlier').click()`);
    await waitFor(`document.querySelectorAll('#messages .message').length > ${before}`, 30000, 'older messages');
    check('loading earlier messages appends them', true);
  }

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
