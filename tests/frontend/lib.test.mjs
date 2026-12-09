// Unit tests for the shared frontend helpers (static/lib.js).
// Run with: node --test tests/frontend/lib.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../../static/lib.js');

test('basename handles unix, windows and empty paths', () => {
  assert.equal(lib.basename('/home/jp/projects/unifia/'), 'unifia');
  assert.equal(lib.basename('C:\\Users\\jp\\proj'), 'proj');
  assert.equal(lib.basename(''), 'Project');
  assert.equal(lib.basename('/'), 'Project');
});

test('sessionKey defaults the server and keeps harness and id', () => {
  assert.equal(lib.sessionKey({ harness: 'dsh', id: 's-1' }), 'local|dsh:s-1');
  assert.equal(
    lib.sessionKey({ server: 'pc-viejo', harness: 'opencode', id: 'ses_1' }),
    'pc-viejo|opencode:ses_1'
  );
  assert.equal(lib.sessionKey({}), 'local|:');
});

test('serverLabel names the local machine and passes node names', () => {
  assert.equal(lib.serverLabel('local'), 'this PC');
  assert.equal(lib.serverLabel(undefined), 'this PC');
  assert.equal(lib.serverLabel('pc-viejo'), 'pc-viejo');
});

test('formatRelative buckets by age', () => {
  const now = Date.now();
  assert.equal(lib.formatRelative(0), '');
  assert.equal(lib.formatRelative('nope'), '');
  assert.equal(lib.formatRelative(now - 5_000), 'now');
  assert.equal(lib.formatRelative(now - 5 * 60_000), '5m');
  assert.equal(lib.formatRelative(now - 2 * 3_600_000), '2h');
  assert.equal(lib.formatRelative(now - 3 * 86_400_000), '3d');
  const old = now - 40 * 86_400_000;
  assert.match(lib.formatRelative(old), /^\d{2}\/\d{2}(\/\d{2})?$/);
});

test('formatFullDate is empty for invalid input', () => {
  assert.equal(lib.formatFullDate(-1), '');
  assert.equal(lib.formatFullDate('x'), '');
  assert.notEqual(lib.formatFullDate(Date.now()), '');
});

test('pretty keeps strings and formats objects', () => {
  assert.equal(lib.pretty('hello'), 'hello');
  assert.equal(lib.pretty({ a: 1 }), '{\n  "a": 1\n}');
  const circular = {};
  circular.self = circular;
  assert.equal(lib.pretty(circular), '[object Object]');
});

test('truncate cuts to the requested length with an ellipsis', () => {
  assert.equal(lib.truncate('short'), 'short');
  assert.equal(lib.truncate('abcdefghij', 5), 'abcd…');
  assert.equal(lib.truncate(null), '');
});

test('toolSummary prefers the meaningful input fields', () => {
  assert.equal(lib.toolSummary({ input: { command: 'cargo test' } }), 'cargo test');
  assert.equal(lib.toolSummary({ input: { path: '/tmp/x', command: 'ls' } }), 'ls');
  assert.equal(lib.toolSummary({ input: { timeout: 30 } }), 'timeout: 30');
  assert.equal(lib.toolSummary({ input: null }), '');
  assert.equal(lib.toolSummary({}), '');
  assert.match(lib.toolSummary({ input: { whatever: { deep: true } } }), /^whatever: /);
});

test('toolDomKey is stable for the same pair', () => {
  assert.equal(lib.toolDomKey('m1', 'c1'), lib.toolDomKey('m1', 'c1'));
  assert.notEqual(lib.toolDomKey('m1', 'c1'), lib.toolDomKey('m1', 'c2'));
});

test('formatTokens compacts big numbers', () => {
  assert.equal(lib.formatTokens(0), '0');
  assert.equal(lib.formatTokens(999), '999');
  assert.equal(lib.formatTokens(1234), '1.2k');
  assert.equal(lib.formatTokens(12345), '12k');
  assert.equal(lib.formatTokens(1_048_576), '1.0M');
  assert.equal(lib.formatTokens(-5), '0');
});

test('contextSummary measures the window and clamps it', () => {
  assert.equal(lib.contextSummary(null, 1000), null);
  const usage = { prompt: 800, output: 100, reasoning: 50, cost: 0.25 };
  const half = lib.contextSummary(usage, 1000);
  assert.equal(half.used, 950);
  assert.equal(half.percent, 95);
  assert.equal(half.remaining, 50);
  assert.equal(half.cost, 0.25);
  const over = lib.contextSummary({ prompt: 2000 }, 1000);
  assert.equal(over.percent, 100);
  assert.equal(over.remaining, 0);
  const noLimit = lib.contextSummary(usage, null);
  assert.equal(noLimit.percent, 0);
  assert.equal(noLimit.remaining, null);
});
