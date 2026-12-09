/*
 * Unifia shared helpers.
 * Pure functions used by the app (window.UnifiaLib) and by the Node unit
 * tests (module.exports). Keep this file dependency free.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.UnifiaLib = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function basename(path) {
    const clean = String(path || '').replace(/[\\/]+$/, '');
    return clean.split(/[\\/]/).pop() || clean || 'Project';
  }

  function sessionKey(session) {
    const server = session.server || 'local';
    return `${server}|${session.harness || ''}:${session.id || ''}`;
  }

  function serverLabel(server) {
    if (!server || server === 'local') return 'this PC';
    return server;
  }

  function toolDomKey(messageId, callId) {
    return JSON.stringify([messageId, callId]);
  }

  function formatRelative(timestamp) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const diff = Math.max(0, Date.now() - ts);
    if (diff < 60_000) return 'now';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
    if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
    const date = new Date(ts);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const now = new Date();
    const year = date.getFullYear() === now.getFullYear() ? '' : `/${String(date.getFullYear()).slice(-2)}`;
    return `${month}/${day}${year}`;
  }

  function formatFullDate(timestamp) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    try {
      return new Date(ts).toLocaleString();
    } catch {
      return '';
    }
  }

  function pretty(value) {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value, null, 2) ?? String(value ?? '');
    } catch {
      return String(value ?? '');
    }
  }

  function truncate(value, max = 120) {
    const text = String(value ?? '');
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  function formatTokens(value) {
    const n = Math.max(0, Number(value) || 0);
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
    return String(Math.round(n));
  }

  /// Summarise the last usage step against the model's context window.
  function contextSummary(usage, limit) {
    if (!usage) return null;
    const prompt = Math.max(0, usage.prompt || 0);
    const generated = Math.max(0, (usage.output || 0) + (usage.reasoning || 0));
    const used = prompt + generated;
    const max = Number(limit) > 0 ? Number(limit) : 0;
    return {
      used,
      prompt,
      generated,
      max,
      percent: max ? Math.min(100, Math.round((used / max) * 100)) : 0,
      remaining: max ? Math.max(0, max - used) : null,
      cost: usage.cost || 0,
    };
  }

  function toolSummary(part) {
    const input = part && part.input;
    if (input === null || input === undefined) return '';
    if (typeof input !== 'object') return truncate(input);
    const preferred = ['command', 'cmd', 'path', 'file_path', 'query', 'pattern', 'url', 'description', 'prompt', 'name'];
    for (const key of preferred) {
      const value = input[key];
      if (typeof value === 'string' && value.trim()) return truncate(value, 160);
      if (value !== null && value !== undefined && typeof value !== 'object') return truncate(`${key}: ${value}`, 160);
    }
    const first = Object.entries(input)[0];
    if (!first) return '';
    return truncate(`${first[0]}: ${typeof first[1] === 'string' ? first[1] : pretty(first[1])}`, 160);
  }

  return {
    basename,
    sessionKey,
    serverLabel,
    toolDomKey,
    formatRelative,
    formatFullDate,
    pretty,
    truncate,
    toolSummary,
    formatTokens,
    contextSummary,
  };
});
