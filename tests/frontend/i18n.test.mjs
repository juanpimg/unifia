// Unit tests for the translation dictionary (static/i18n.js).
// Run with: node --test tests/frontend/i18n.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const i18n = require('../../static/i18n.js');

test('detectLang prefers a stored language and falls back to the browser', () => {
  assert.equal(i18n.detectLang('es', 'en-US'), 'es');
  assert.equal(i18n.detectLang(null, 'es-ES'), 'es');
  assert.equal(i18n.detectLang(null, 'en-GB'), 'en');
  assert.equal(i18n.detectLang(null, undefined), 'en');
  assert.equal(i18n.detectLang('fr', 'es-MX'), 'es');
});

test('translate falls back to English and then to the key', () => {
  assert.equal(i18n.translate('es', 'menu.rename'), 'Renombrar');
  assert.equal(i18n.translate('en', 'menu.rename'), 'Rename');
  assert.equal(i18n.translate('en', 'missing.key'), 'missing.key');
});

test('translate interpolates variables', () => {
  assert.equal(i18n.translate('es', 'machines.removed', { name: 'pc-viejo' }), 'pc-viejo eliminada');
  assert.equal(
    i18n.translate('en', 'session.deleteConfirm', { title: 'Fix bug' }),
    'Delete "Fix bug"?'
  );
});

test('every Spanish key exists in English and vice versa', () => {
  const en = Object.keys(i18n.DICTIONARIES.en).sort();
  const es = Object.keys(i18n.DICTIONARIES.es).sort();
  assert.deepEqual(es, en);
});
