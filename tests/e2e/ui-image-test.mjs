// Image attachment E2E (composer preview, send, render) via CDP.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = 9343;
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

const SESSION = process.env.E2E_SESSION || 'ses_db30d817affePiO8WyjQk3ts7E';
import zlib from 'node:zlib';

// A tiny deterministic PNG (gradient) so the test needs no fixture files.
function testPngBase64() {
  const width = 64;
  const height = 64;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset++] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[offset++] = Math.round((255 * x) / width);
      raw[offset++] = Math.round((255 * y) / height);
      raw[offset++] = 180;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (tag, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(tag), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const IMAGE_B64 = testPngBase64();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome-stable', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/unifia-e2e/chrome-img-prof', 'about:blank',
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
  const waitFor = async (expression, timeout = 30000, label = expression) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await evaluate(expression)) return true;
      await sleep(300);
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
  await waitFor(`document.getElementById('composer-input').offsetParent !== null`, 15000, 'composer');

  // Inject a real PNG through the file input (DataTransfer works in Chrome).
  const inject = `(() => {
    const bytes = Uint8Array.from(atob('${IMAGE_B64}'), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'test-image.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('attach-input');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
  await evaluate(inject);
  await waitFor(`document.querySelectorAll('#composer-attachments .attachment img').length === 1`, 5000, 'preview');
  check('attaching an image shows a preview', true);
  await screenshot('/tmp/unifia-e2e/ui-70-attach.png');

  // Removing the preview works, then attach again.
  await evaluate(`document.querySelector('.attachment__remove').click()`);
  await waitFor(`document.getElementById('composer-attachments').hidden === true`, 5000, 'preview removed');
  check('the preview can be removed', true);
  await evaluate(inject);
  await waitFor(`document.querySelectorAll('#composer-attachments .attachment img').length === 1`, 5000, 'preview again');

  // Send with text.
  await evaluate(`(() => {
    const input = document.getElementById('composer-input');
    input.value = 'What color is this image? Answer in one word.';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('send-btn').click();
  })()`);
  await waitFor(`document.querySelectorAll('#messages .message--user .message-image').length >= 1`, 10000, 'optimistic image');
  check('the sent message renders the image immediately', true);
  await waitFor(`document.getElementById('stop-btn').hidden === true`, 120000, 'turn finished');
  await sleep(1200);
  await screenshot('/tmp/unifia-e2e/ui-71-image-chat.png');

  // The image persisted: it comes back from the API in the user message.
  const detail = await (await fetch(`${BASE}/api/sessions/opencode/${SESSION}`)).json();
  let found = null;
  for (const message of detail.messages) {
    for (const part of message.parts) {
      if (part.type === 'file' && String(part.mime || '').startsWith('image/')) found = part;
    }
  }
  check('the image is persisted and readable from history',
    Boolean(found && found.dataUri && found.dataUri.startsWith('data:image/png;base64,')),
    found ? `${found.path} ${String(found.dataUri).length} chars` : 'not found');

  // The rendered history shows it too (reload the session).
  await evaluate(`document.querySelector('.session-item') && document.getElementById('menu-btn').click()`);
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
  await waitFor(`document.querySelectorAll('#messages .message--user .message-image').length >= 1`, 20000, 'history image');
  check('reopening the session renders the image from history', true);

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
