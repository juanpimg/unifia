'use strict';

/*
 * Unifia frontend
 * Vanilla JS, no build step, no external assets.
 *
 * Sections:
 *   1. Constants and small utilities
 *   2. API helper
 *   3. Store and DOM cache
 *   4. Boot and data loading
 *   5. Drawer and session list
 *   6. Header, empty states and active session
 *   7. Composer
 *   8. New session sheet
 *   9. Message rendering
 *  10. Markdown, inline formatting and code highlighting
 *  11. Server-sent events
 *  12. Event wiring
 */

(() => {
  // =========================================================================
  // 1. Constants and small utilities
  // =========================================================================

  // Pure helpers live in lib.js so they can be unit tested in Node.
  const {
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
  } = window.UnifiaLib;

  const { detectLang, translate } = window.UnifiaI18n;

  function t(key, vars) {
    return translate(store.lang, key, vars);
  }

  const HARNESSES = ['opencode', 'dsh'];
  const HARNESS_LABEL = { opencode: 'OpenCode', dsh: 'dsh' };
  const ROLES = new Set(['user', 'assistant', 'system', 'tool']);
  const APP_TITLE = 'Unifia';
  const UNTITLED = 'Untitled session';

  const ui = {};
  const local = { seq: 0 };

  const store = {
    status: null,
    projects: [],
    sessions: [],
    sessionsLoading: false,
    sessionsError: null,
    sessionsToken: 0,
    filters: { harness: 'all', q: '' },
    expandedProjects: new Set(),
    drawerView: 'recents',
    recentsEditing: false,
    recents: { order: [], hidden: [], seen: {} },
    search: { deep: false, results: [], loading: false, error: null, token: 0 },
    active: null,
    messages: [],
    runError: null,
    messageLoading: false,
    messageError: null,
    detailToken: 0,
    connection: 'connecting',
    autoScroll: true,
    sending: false,
    aborting: false,
    creatingNew: false,
    permission: null,
    /// sessionKey -> last known token usage
    usage: {},
    attachments: [],
    mentions: { agents: [], skills: [] },
    selectedMentions: { agents: [], skills: [] },
    commands: [],
    todos: [],
    forms: [],
    notifications: false,
    server: 'local',
    chatSearch: { matches: [], index: 0 },
    diff: { mode: 'turn', files: [], loading: false, error: null },
    terminal: { id: null, source: null },
    worktrees: { items: [], loading: false, error: null },
    /// name -> { online, at }: short-lived, refreshed on demand or by push.
    nodeStatus: {},
    nodes: [],
    rate: { deltas: [], value: 0, exactUntil: 0 },
    paging: { hasMore: false, nextBefore: null, loading: false },
    goal: { goal: null, live: false, detail: null },
    goalDialogMode: 'create',
    subagents: [],
    models: { current: null, default: null, models: [], live: false, detail: null },
    dock: { goal: false, subagents: false, effort: false },
    target: { harness: 'opencode', project: '' },
    // Open activity burst: consecutive reasoning / tool parts are merged into
    // one collapsible block until visible text or a user message arrives.
    burst: { reasoning: null, tool: null },
    stream: {
      source: null,
      retryTimer: null,
      resyncTimer: null,
      attempt: 0,
      everConnected: false,
      needsResync: false,
      nodes: new Map(),
    },
    dom: {
      messages: new Map(),
      parts: new Map(),
      tools: new Map(),
      sessions: new Map(),
    },
    partKey: 0,
  };

  function h(tag, props = null, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = String(value);
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected') node[key] = value;
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else if (value === true) node.setAttribute(key, '');
        else node.setAttribute(key, String(value));
      }
    }
    appendChildren(node, children);
    return node;
  }

  function appendChildren(node, children) {
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (Array.isArray(child)) appendChildren(node, child);
      else if (child instanceof Node) node.append(child);
      else node.append(document.createTextNode(String(child)));
    }
  }

  function isFinePointer() {
    try {
      return window.matchMedia('(pointer: fine)').matches;
    } catch {
      return false;
    }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to the offline-friendly copy path.
    }
    try {
      const area = h('textarea', { class: 'sr-only', 'aria-hidden': 'true' });
      const previousFocus = document.activeElement;
      area.value = text;
      document.body.append(area);
      area.focus();
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true });
      return ok;
    } catch {
      return false;
    }
  }

  // =========================================================================
  // 2. API helper
  // =========================================================================

  function apiBase(server) {
    const name = server || 'local';
    return name === 'local' ? '' : `/remote/${encodeURIComponent(name)}`;
  }

  async function api(path, { method = 'GET', body, signal, local = false, server } = {}) {
    // Session-scoped calls follow the open session's machine; everything else
    // uses the selected target server.
    const target = server || (store.active && store.active.server) || store.server || 'local';
    const url = local || !path.startsWith('/api/') ? path : `${apiBase(target)}${path}`;
    const options = { method, signal, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      throw new Error('Cannot reach Unifia. Check your connection.');
    }
    let data = null;
    try {
      const text = await response.text();
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const message = data && typeof data.error === 'string' ? data.error : `Request failed (${response.status})`;
      throw new Error(message);
    }
    return data;
  }

  // =========================================================================
  // 3. DOM cache
  // =========================================================================

  function cacheDom() {
    ui.app = document.getElementById('app');
    ui.menuBtn = document.getElementById('menu-btn');
    ui.appTitle = document.getElementById('app-title');
    ui.harnessBadge = document.getElementById('harness-badge');
    ui.connection = document.getElementById('connection');
    ui.connectionLabel = document.getElementById('connection-label');
    ui.chatScroll = document.getElementById('chat-scroll');
    ui.messages = document.getElementById('messages');
    ui.emptyState = document.getElementById('empty-state');
    ui.emptyTitle = document.getElementById('empty-title');
    ui.emptyText = document.getElementById('empty-text');
    ui.emptyAction = document.getElementById('empty-action');
    ui.homeRecents = document.getElementById('home-recents');
    ui.jumpLatest = document.getElementById('jump-latest');
    ui.targetBar = document.getElementById('target-bar');
    ui.targetLabel = document.getElementById('target-label');
    ui.composerHarness = document.getElementById('composer-harness');
    ui.composerProject = document.getElementById('composer-project');
    ui.targetNew = document.getElementById('target-new');
    ui.workingRow = document.getElementById('working-row');
    ui.workingRate = document.getElementById('working-rate');
    ui.contextToggle = document.getElementById('context-toggle');
    ui.contextLabel = document.getElementById('context-label');
    ui.contextPopover = document.getElementById('context-popover');
    ui.contextBar = document.getElementById('context-bar');
    ui.contextPercent = document.getElementById('context-percent');
    ui.contextStats = document.getElementById('context-stats');
    ui.composerForm = document.getElementById('composer-form');
    ui.composerInput = document.getElementById('composer-input');
    ui.attachBtn = document.getElementById('attach-btn');
    ui.attachInput = document.getElementById('attach-input');
    ui.attachments = document.getElementById('composer-attachments');
    ui.composerMentions = document.getElementById('composer-mentions');
    ui.composerMenu = document.getElementById('composer-menu');
    ui.composerMenuHead = document.getElementById('composer-menu-head');
    ui.composerMenuList = document.getElementById('composer-menu-list');
    ui.todosToggle = document.getElementById('todos-toggle');
    ui.todosLabel = document.getElementById('todos-label');
    ui.todosPopover = document.getElementById('todos-popover');
    ui.todosList = document.getElementById('todos-list');
    ui.notifyToggle = document.getElementById('notify-toggle');
    ui.formBanner = document.getElementById('form-banner');
    ui.formTitle = document.getElementById('form-title');
    ui.formMeta = document.getElementById('form-meta');
    ui.formFields = document.getElementById('form-fields');
    ui.formSubmit = document.getElementById('form-submit');
    ui.formDismiss = document.getElementById('form-dismiss');
    ui.loadEarlier = document.getElementById('load-earlier');
    ui.sendBtn = document.getElementById('send-btn');
    ui.stopBtn = document.getElementById('stop-btn');
    ui.drawerBackdrop = document.getElementById('drawer-backdrop');
    ui.drawer = document.getElementById('drawer');
    ui.langSelect = document.getElementById('lang-select');
    ui.themeToggle = document.getElementById('theme-toggle');
    ui.diffDialog = document.getElementById('diff-dialog');
    ui.diffClose = document.getElementById('diff-close');
    ui.diffModes = document.getElementById('diff-modes');
    ui.diffBody = document.getElementById('diff-body');
    ui.runError = document.getElementById('run-error');
    ui.runErrorText = document.getElementById('run-error-text');
    ui.runErrorClose = document.getElementById('run-error-close');
    ui.worktreeDialog = document.getElementById('worktree-dialog');
    ui.worktreeClose = document.getElementById('worktree-close');
    ui.worktreeList = document.getElementById('worktree-list');
    ui.worktreeName = document.getElementById('worktree-name');
    ui.worktreeCreate = document.getElementById('worktree-create');
    ui.serverBadge = document.getElementById('server-badge');
    ui.drawerClose = document.getElementById('drawer-close');
    ui.newSessionBtn = document.getElementById('new-session-btn');
    ui.searchInput = document.getElementById('session-search');
    ui.searchMessagesBtn = document.getElementById('search-messages');
    ui.refreshSessions = document.getElementById('refresh-sessions');
    ui.drawerSettings = document.getElementById('drawer-settings');
    ui.sessionList = document.getElementById('session-list');
    ui.drawerViews = document.querySelector('.drawer__views');
    ui.recentsEdit = document.getElementById('recents-edit');
    ui.newSessionDialog = document.getElementById('new-session-dialog');
    ui.newSessionForm = document.getElementById('new-session-form');
    ui.newHarness = document.getElementById('new-harness');
    ui.newProject = document.getElementById('new-project');
    ui.newTitle = document.getElementById('new-title');
    ui.newSessionError = document.getElementById('new-session-error');
    ui.newSessionClose = document.getElementById('new-session-close');
    ui.newSessionCancel = document.getElementById('new-session-cancel');
    ui.newSessionCreate = document.getElementById('new-session-create');
    ui.permissionBanner = document.getElementById('permission-banner');
    ui.permissionTitle = document.getElementById('permission-title');
    ui.permissionDetail = document.getElementById('permission-detail');
    ui.dock = document.getElementById('session-dock');
    ui.goalToggle = document.getElementById('goal-toggle');
    ui.goalDot = document.getElementById('goal-dot');
    ui.goalPopover = document.getElementById('goal-popover');
    ui.subagentsToggle = document.getElementById('subagents-toggle');
    ui.subagentsLabel = document.getElementById('subagents-label');
    ui.subagentsPopover = document.getElementById('subagents-popover');
    ui.subagentsList = document.getElementById('subagents-list');
    ui.subagentsClose = document.getElementById('subagents-close');
    ui.modelToggle = document.getElementById('model-toggle');
    ui.modelLabel = document.getElementById('model-label');
    ui.effortToggle = document.getElementById('effort-toggle');
    ui.effortLabel = document.getElementById('effort-label');
    ui.effortPopover = document.getElementById('effort-popover');
    ui.effortList = document.getElementById('effort-list');
    ui.modelDialog = document.getElementById('model-dialog');
    ui.modelList = document.getElementById('model-list');
    ui.modelSearch = document.getElementById('model-search');
    ui.modelError = document.getElementById('model-error');
    ui.modelClose = document.getElementById('model-close');
    ui.powerBtn = document.getElementById('power-btn');
    ui.chatSearchBtn = document.getElementById('chat-search-btn');
    ui.chatSearch = document.getElementById('chat-search');
    ui.chatSearchInput = document.getElementById('chat-search-input');
    ui.chatSearchCount = document.getElementById('chat-search-count');
    ui.chatSearchPrev = document.getElementById('chat-search-prev');
    ui.chatSearchNext = document.getElementById('chat-search-next');
    ui.chatSearchClose = document.getElementById('chat-search-close');
    ui.sessionMenuBtn = document.getElementById('session-menu-btn');
    ui.headerMenu = document.getElementById('header-menu');
    ui.processesDialog = document.getElementById('processes-dialog');
    ui.processesClose = document.getElementById('processes-close');
    ui.processesRefresh = document.getElementById('processes-refresh');
    ui.processesList = document.getElementById('processes-list');
    ui.processesStart = document.getElementById('processes-start');
    ui.machinesList = document.getElementById('machines-list');
    ui.mcpList = document.getElementById('mcp-list');
    ui.terminal = document.getElementById('terminal');
    ui.terminalOutput = document.getElementById('terminal-output');
    ui.terminalForm = document.getElementById('terminal-form');
    ui.terminalInput = document.getElementById('terminal-input');
    ui.terminalOpen = document.getElementById('terminal-open');
    ui.machineName = document.getElementById('machine-name');
    ui.machineUrl = document.getElementById('machine-url');
    ui.machineToken = document.getElementById('machine-token');
    ui.machineJoin = document.getElementById('machine-join');
    ui.processesServer = document.getElementById('processes-server');
    ui.goalPhase = document.getElementById('goal-phase');
    ui.goalObjective = document.getElementById('goal-objective');
    ui.goalRounds = document.getElementById('goal-rounds');
    ui.goalActions = document.getElementById('goal-actions');
    ui.goalLabel = document.getElementById('goal-label');
    ui.goalIconClock = document.getElementById('goal-icon-clock');
    ui.goalIconCheck = document.getElementById('goal-icon-check');
    ui.goalAdd = document.getElementById('goal-add');
    ui.goalDialog = document.getElementById('goal-dialog');
    ui.goalForm = document.getElementById('goal-form');
    ui.goalDialogTitle = document.getElementById('goal-dialog-title');
    ui.goalObjectiveInput = document.getElementById('goal-objective-input');
    ui.goalRoundsField = document.getElementById('goal-rounds-field');
    ui.goalRoundsInput = document.getElementById('goal-rounds-input');
    ui.goalError = document.getElementById('goal-error');
    ui.goalSave = document.getElementById('goal-save');
    ui.goalCancel = document.getElementById('goal-cancel');
    ui.goalClose = document.getElementById('goal-close');
    ui.toast = document.getElementById('toast');
  }

