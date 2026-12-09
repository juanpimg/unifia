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
    ui.harnessFilters = document.getElementById('harness-filters');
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
    ui.machineName = document.getElementById('machine-name');
    ui.machineUrl = document.getElementById('machine-url');
    ui.machineToken = document.getElementById('machine-token');
    ui.machineJoin = document.getElementById('machine-join');
    ui.processesServer = document.getElementById('processes-server');
    ui.goalPhase = document.getElementById('goal-phase');
    ui.goalObjective = document.getElementById('goal-objective');
    ui.goalRounds = document.getElementById('goal-rounds');
    ui.goalActions = document.getElementById('goal-actions');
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

  // =========================================================================
  // 4. Boot and data loading
  // =========================================================================

  function init() {
    cacheDom();
    loadRecents();
    try {
      store.notifications = localStorage.getItem('unifia.notifications') === '1';
    } catch {}
    bindEvents();
    initGestures();
    applyI18n();
    applyTheme(storedTheme(), false);
    ensureTarget();
    populateTargetSelects();
    renderHeader();
    renderComposer();
    renderDock();
    renderMessages();
    renderDrawer();
    setDrawerView(store.drawerView);
    setConnection('connecting');
    connectEvents();
    loadStatus();
    loadNodes();
    loadProjects();
    loadSessions();
    setInterval(refreshRelativeTimes, 60_000);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    if (location.hash === '#machines') {
      history.replaceState(null, '', location.pathname + location.search);
      openProcesses();
    }
  }

  function harnessAvailable(harness) {
    if (!store.status || !store.status[harness]) return true;
    return store.status[harness].available !== false;
  }

  function projectEntries() {
    const map = new Map();
    for (const project of store.projects) {
      if (!project || typeof project.path !== 'string') continue;
      map.set(project.path, project.name || basename(project.path));
    }
    const defaultProject = store.status && store.status.defaultProject;
    if (typeof defaultProject === 'string' && defaultProject && !map.has(defaultProject)) {
      map.set(defaultProject, basename(defaultProject));
    }
    if (store.active && typeof store.active.project === 'string' && store.active.project && !map.has(store.active.project)) {
      map.set(store.active.project, basename(store.active.project));
    }
    return Array.from(map, ([path, name]) => ({ path, name }));
  }

  function projectName(path) {
    if (!path) return 'Unknown project';
    const entry = projectEntries().find((project) => project.path === path);
    return entry ? entry.name : basename(path);
  }

  function ensureTarget() {
    const available = HARNESSES.filter(harnessAvailable);
    if (!available.includes(store.target.harness)) {
      store.target.harness = available[0] || 'opencode';
    }
    const projects = projectEntries();
    const paths = projects.map((project) => project.path);
    if (!paths.includes(store.target.project)) {
      const preferred = store.status && store.status.defaultProject;
      store.target.project = preferred && paths.includes(preferred) ? preferred : paths[0] || '';
    }
  }

  let versionWarned = false;

  async function loadStatus() {
    try {
      store.status = await api('/api/status', { server: store.server });
      const opencode = store.status && store.status.opencode;
      if (opencode && opencode.available && opencode.compatible === false && !versionWarned) {
        versionWarned = true;
        showToast(`OpenCode ${opencode.version || ''} is not the version Unifia was tested with (v2).`, 'error');
      }
      if (store.status && store.status.defaultProject && !store.target.project) {
        store.target.project = store.status.defaultProject;
      }
    } catch {
      store.status = null;
    }
    ensureTarget();
    populateTargetSelects();
    renderComposer();
    if (ui.newSessionDialog.open) {
      populateNewSessionSelects({
        harness: ui.newHarness.value,
        project: ui.newProject.value,
        title: ui.newTitle.value,
      });
      updateNewSessionCreateState();
    }
  }

  async function loadNodes() {
    try {
      const data = await api('/api/nodes', { local: true });
      store.nodes = data && Array.isArray(data.nodes) ? data.nodes : [];
    } catch {
      store.nodes = [];
    }
    syncNodeEvents();
    loadSessions();
  }

  async function loadProjects() {
    try {
      const data = await api('/api/projects', { server: store.server });
      store.projects = Array.isArray(data && data.projects) ? data.projects.slice() : [];
      store.projects.sort((a, b) => (Number(b.lastActivity) || 0) - (Number(a.lastActivity) || 0));
    } catch {
      store.projects = [];
    }
    ensureTarget();
    populateTargetSelects();
    renderDrawer();
    if (ui.newSessionDialog.open) {
      populateNewSessionSelects({
        harness: ui.newHarness.value,
        project: ui.newProject.value,
        title: ui.newTitle.value,
      });
      updateNewSessionCreateState();
    }
  }

  let nodeRefreshTimer = null;

  /// Coalesce bursts of node activity into one list refresh.
  function scheduleSessionsRefresh() {
    if (nodeRefreshTimer) return;
    nodeRefreshTimer = window.setTimeout(() => {
      nodeRefreshTimer = null;
      loadSessions();
    }, 400);
  }

  async function loadSessions({ announce = false } = {}) {
    const token = ++store.sessionsToken;
    store.sessionsLoading = true;
    store.sessionsError = null;
    renderDrawer();
    const params = new URLSearchParams({ limit: '200' });
    if (store.filters.harness !== 'all') params.set('harness', store.filters.harness);
    if (store.filters.q.trim()) params.set('q', store.filters.q.trim());
    const servers = ['local', ...store.nodes.map((node) => node.name)];
    const results = await Promise.allSettled(
      servers.map((server) => api(`/api/sessions?${params.toString()}`, { server }))
    );
    if (token !== store.sessionsToken) return;
    const merged = [];
    let firstError = null;
    results.forEach((result, index) => {
      if (result.status === 'fulfilled' && result.value && Array.isArray(result.value.sessions)) {
        for (const session of result.value.sessions) merged.push({ ...session, server: servers[index] });
      } else if (result.status === 'rejected') {
        firstError = firstError || `${serverLabel(servers[index])}: ${result.reason && result.reason.message}`;
      }
    });
    merged.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    store.sessions = merged;
    mergeRecents();
    store.sessionsLoading = false;
    if (firstError) {
      store.sessionsError = merged.length === 0 ? firstError : null;
      if (merged.length === 0 && announce) showToast(firstError, 'error');
    }
    renderDrawer();
  }

  function fillHarnessSelect(select, selected, { compact = false } = {}) {
    const fragment = document.createDocumentFragment();
    for (const harness of HARNESSES) {
      const info = store.status && store.status[harness];
      const available = harnessAvailable(harness);
      const version = !compact && info && info.version ? ` · ${info.version}` : '';
      const offline = available ? '' : ' (offline)';
      fragment.append(
        h(
          'option',
          { value: harness, disabled: !available && harness !== selected },
          `${HARNESS_LABEL[harness]}${version}${offline}`
        )
      );
    }
    select.replaceChildren(fragment);
    if (HARNESSES.includes(selected)) select.value = selected;
  }

  function fillProjectSelect(select, projects, selected) {
    const fragment = document.createDocumentFragment();
    if (!projects.length) {
      fragment.append(h('option', { value: '' }, 'No projects'));
    } else {
      for (const project of projects) {
        fragment.append(h('option', { value: project.path, title: project.path }, project.name));
      }
    }
    select.replaceChildren(fragment);
    if (selected && projects.some((project) => project.path === selected)) select.value = selected;
    else if (projects.length) select.value = projects[0].path;
    else select.value = '';
  }

  function populateTargetSelects() {
    ensureTarget();
    const harness = store.active ? store.active.harness : store.target.harness;
    const project = store.active ? store.active.project : store.target.project;
    fillHarnessSelect(ui.composerHarness, harness, { compact: true });
    fillProjectSelect(ui.composerProject, projectEntries(), project);
    ui.composerProject.title = store.active ? store.active.project || '' : store.target.project || '';
  }

  function populateNewSessionSelects(prefill = {}) {
    const source = store.active || store.target;
    let harness = prefill.harness || source.harness || 'opencode';
    if (!HARNESSES.includes(harness)) harness = 'opencode';
    if (!harnessAvailable(harness)) {
      harness = HARNESSES.find(harnessAvailable) || harness;
    }
    const projects = projectEntries();
    let project = prefill.project || source.project || '';
    if (!projects.some((entry) => entry.path === project)) {
      project = (store.status && store.status.defaultProject) || (projects[0] && projects[0].path) || '';
    }
    fillHarnessSelect(ui.newHarness, harness);
    fillProjectSelect(ui.newProject, projects, project);
    ui.newTitle.value = prefill.title || '';
    ui.newSessionError.hidden = true;
    ui.newSessionError.textContent = '';
    updateNewSessionCreateState();
  }

  function refreshRelativeTimes() {
    for (const session of store.sessions) {
      const item = store.dom.sessions.get(sessionKey(session));
      if (!item) continue;
      const time = item.querySelector('[data-role="time"]');
      if (time) {
        time.textContent = formatRelative(session.updatedAt);
        time.title = formatFullDate(session.updatedAt);
      }
    }
  }

  // =========================================================================
  // 5. Drawer and session list
  // =========================================================================

  function openDrawer() {
    if (document.body.classList.contains('drawer-open')) return;
    document.body.classList.add('drawer-open');
    ui.drawer.inert = false;
    ui.drawer.setAttribute('aria-hidden', 'false');
    ui.app.inert = true;
    ui.menuBtn.setAttribute('aria-expanded', 'true');
    renderDrawer();
    window.setTimeout(() => ui.drawerClose.focus({ preventScroll: true }), 30);
  }

  function closeDrawer({ restoreFocus = true } = {}) {
    if (!document.body.classList.contains('drawer-open')) return;
    document.body.classList.remove('drawer-open');
    ui.drawer.setAttribute('aria-hidden', 'true');
    ui.drawer.inert = true;
    ui.app.inert = false;
    ui.menuBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) ui.menuBtn.focus({ preventScroll: true });
  }

  // ---- Touch gestures ----

  function storedTheme() {
    try {
      return localStorage.getItem('unifia.theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  function applyTheme(theme, persist = true) {
    store.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = store.theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', store.theme === 'light' ? '#f5f5f2' : '#151515');
    if (ui.themeToggle) ui.themeToggle.setAttribute('aria-pressed', String(store.theme === 'light'));
    if (persist) {
      try {
        localStorage.setItem('unifia.theme', store.theme);
      } catch {}
    }
  }

  function applyI18n() {
    document.documentElement.lang = store.lang;
    for (const element of document.querySelectorAll('[data-i18n]')) {
      element.textContent = t(element.dataset.i18n);
    }
    for (const element of document.querySelectorAll('[data-i18n-placeholder]')) {
      element.placeholder = t(element.dataset.i18nPlaceholder);
    }
    for (const element of document.querySelectorAll('[data-i18n-aria-label]')) {
      element.setAttribute('aria-label', t(element.dataset.i18nAriaLabel));
    }
    if (ui.langSelect) ui.langSelect.value = store.lang;
  }

  function initGestures() {
    pullToRefresh(ui.sessionList, () => loadSessions());
    pullToRefresh(ui.messages, () => loadActiveDetail({ quiet: false }));
    edgeSwipe();
  }

  function pullToRefresh(element, action) {
    const threshold = 64;
    const indicator = h('div', { class: 'pull-indicator', 'aria-hidden': 'true', hidden: true }, 'Pull to refresh');
    document.body.append(indicator);
    let startY = null;
    let distance = 0;
    let busy = false;
    const reset = () => {
      indicator.hidden = true;
      indicator.classList.remove('is-ready');
      indicator.style.transform = '';
    };
    element.addEventListener('touchstart', (event) => {
      if (busy || event.touches.length !== 1 || element.scrollTop > 0) {
        startY = null;
        return;
      }
      startY = event.touches[0].clientY;
      distance = 0;
    }, { passive: true });
    element.addEventListener('touchmove', (event) => {
      if (startY === null || event.touches.length !== 1) return;
      const dy = event.touches[0].clientY - startY;
      if (dy <= 0) {
        distance = 0;
        reset();
        return;
      }
      distance = Math.min(dy * 0.5, 96);
      indicator.hidden = false;
      indicator.textContent = distance >= threshold ? t('pull.release') : t('pull.refresh');
      indicator.classList.toggle('is-ready', distance >= threshold);
      indicator.style.transform = `translateX(-50%) translateY(${distance}px)`;
    }, { passive: true });
    element.addEventListener('touchend', async () => {
      if (startY === null) return;
      startY = null;
      if (distance < threshold) {
        distance = 0;
        reset();
        return;
      }
      distance = 0;
      busy = true;
      indicator.hidden = false;
      indicator.classList.remove('is-ready');
      indicator.classList.add('is-spinning');
      indicator.textContent = t('pull.refreshing');
      indicator.style.transform = '';
      try {
        await action();
      } finally {
        busy = false;
        indicator.classList.remove('is-spinning');
        reset();
      }
    }, { passive: true });
  }

  function edgeSwipe() {
    let start = null;
    const blocked = () => Boolean(document.querySelector('[role="dialog"]:not([hidden]), dialog[open]'));
    document.addEventListener('touchstart', (event) => {
      if (event.touches.length !== 1 || blocked()) {
        start = null;
        return;
      }
      const touch = event.touches[0];
      const open = document.body.classList.contains('drawer-open');
      if (!open && touch.clientX > 28) {
        start = null;
        return;
      }
      start = { x: touch.clientX, y: touch.clientY, open };
    }, { passive: true });
    document.addEventListener('touchend', (event) => {
      if (!start) return;
      const touch = event.changedTouches[0];
      const dx = touch.clientX - start.x;
      const dy = Math.abs(touch.clientY - start.y);
      const wasOpen = start.open;
      start = null;
      if (dy > 60 || Math.abs(dx) < 60) return;
      if (!wasOpen && dx > 0) openDrawer();
      else if (wasOpen && dx < 0) closeDrawer();
    }, { passive: true });
  }

  function renderDrawer() {
    renderFilterChips();
    ui.refreshSessions.disabled = store.sessionsLoading;
    ui.refreshSessions.classList.toggle('is-loading', store.sessionsLoading);
    renderSessionList();
  }

  function renderFilterChips() {
    for (const chip of ui.harnessFilters.querySelectorAll('.chip')) {
      const active = chip.dataset.harness === store.filters.harness;
      chip.classList.toggle('is-active', active);
      chip.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  const RECENTS_KEY = 'unifia.recents';

  function recentKey(session) {
    return `${session.server || 'local'}|${session.harness}:${session.id}`;
  }

  function loadRecents() {
    try {
      const raw = JSON.parse(localStorage.getItem(RECENTS_KEY) || '{}');
      store.recents = {
        order: Array.isArray(raw.order) ? raw.order.filter((key) => typeof key === 'string') : [],
        hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((key) => typeof key === 'string') : [],
        seen: raw.seen && typeof raw.seen === 'object' ? raw.seen : {},
      };
    } catch {
      store.recents = { order: [], hidden: [], seen: {} };
    }
    try {
      store.drawerView = localStorage.getItem('unifia.drawerView') === 'projects' ? 'projects' : 'recents';
      store.lang = detectLang(localStorage.getItem('unifia.lang'), navigator.language);
    } catch {
      store.lang = detectLang(null, navigator.language);
    }
  }

  function saveRecents() {
    try {
      localStorage.setItem(RECENTS_KEY, JSON.stringify(store.recents));
    } catch {}
  }

  /// Keep the manual order but float sessions with new activity to the top.
  function mergeRecents() {
    const seen = store.recents.seen || {};
    const keys = new Set(store.sessions.map(recentKey));
    const known = store.recents.order.filter((key) => keys.has(key));
    const fresh = store.sessions
      .filter((session) => {
        const at = Number(session.updatedAt) || 0;
        return !seen[recentKey(session)] || at > seen[recentKey(session)];
      })
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .map(recentKey);
    const freshSet = new Set(fresh);
    store.recents.order = [...fresh, ...known.filter((key) => !freshSet.has(key))];
    store.recents.hidden = store.recents.hidden.filter((key) => keys.has(key));
    store.recents.seen = {};
    for (const session of store.sessions) {
      store.recents.seen[recentKey(session)] = Number(session.updatedAt) || 0;
    }
    saveRecents();
  }

  function recentSessions() {
    const byKey = new Map(store.sessions.map((session) => [recentKey(session), session]));
    return store.recents.order
      .map((key) => byKey.get(key))
      .filter((session) => session && !store.recents.hidden.includes(recentKey(session)));
  }

  function setDrawerView(view) {
    store.drawerView = view === 'projects' ? 'projects' : 'recents';
    try {
      localStorage.setItem('unifia.drawerView', store.drawerView);
    } catch {}
    for (const button of ui.drawerViews.querySelectorAll('[data-drawer-view]')) {
      const active = button.dataset.drawerView === store.drawerView;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    ui.recentsEdit.hidden = store.drawerView !== 'recents';
    renderSessionList();
  }

  function renderRecentsView() {
    const sessions = recentSessions();
    store.dom.sessions.clear();
    ui.sessionList.replaceChildren();
    if (sessions.length === 0) {
      ui.sessionList.append(
        h(
          'div',
          { class: 'recents-empty' },
          'Nothing in recents.',
          h('br'),
          h(
            'button',
            { class: 'btn btn--ghost btn--compact', type: 'button', dataset: { action: 'show-projects' } },
            'Browse projects'
          )
        )
      );
      return;
    }
    for (const session of sessions) {
      const item = createSessionItem(session);
      store.dom.sessions.set(sessionKey(session), item);
      if (!store.recentsEditing) {
        ui.sessionList.append(item);
        continue;
      }
      const key = recentKey(session);
      const index = store.recents.order.indexOf(key);
      ui.sessionList.append(
        h(
          'div',
          { class: 'recent-row' },
          item,
          h(
            'div',
            { class: 'recent-controls' },
            h('button', { class: 'recent-control', type: 'button', 'aria-label': `Move ${session.title} up`, dataset: { action: 'recent-up', key }, disabled: index <= 0 }, '↑'),
            h('button', { class: 'recent-control', type: 'button', 'aria-label': `Move ${session.title} down`, dataset: { action: 'recent-down', key }, disabled: index < 0 || index >= store.recents.order.length - 1 }, '↓'),
            h('button', { class: 'recent-control recent-control--danger', type: 'button', 'aria-label': `Remove ${session.title} from recents`, dataset: { action: 'recent-hide', key } }, '✕')
          )
        )
      );
    }
  }

  function renderSessionList() {
    renderHomeRecents();
    if (store.search.deep) {
      renderSearchResults();
      return;
    }
    if (store.drawerView === 'projects') {
      renderProjectsView();
      return;
    }
    renderRecentsView();
  }

  function renderSearchResults() {
    ui.sessionList.replaceChildren();
    if (store.search.loading) {
      ui.sessionList.append(h('div', { class: 'drawer-empty' }, t('search.searching')));
      return;
    }
    if (store.search.error) {
      ui.sessionList.append(h('div', { class: 'drawer-empty' }, store.search.error));
      return;
    }
    if (!ui.searchInput.value.trim()) {
      ui.sessionList.append(h('div', { class: 'drawer-empty' }, t('search.hint')));
      return;
    }
    if (store.search.results.length === 0) {
      ui.sessionList.append(h('div', { class: 'drawer-empty' }, t('search.noResults')));
      return;
    }
    for (const result of store.search.results) {
      const button = h(
        'button',
        { class: 'search-result', type: 'button' },
        h('span', { class: 'search-result__title' }, result.title || result.sessionId),
        h('span', { class: 'search-result__snippet' }, result.snippet || ''),
        h(
          'span',
          { class: 'search-result__meta' },
          `${result.harness || 'session'} · ${basename(result.project || '')}`
        )
      );
      button.addEventListener('click', () => openSearchResult(result));
      ui.sessionList.append(button);
    }
  }

  async function openSearchResult(result) {
    const session =
      findStoreSession(result.harness, result.sessionId, result.server || 'local') ||
      store.sessions.find((item) => item.id === result.sessionId && item.harness === result.harness);
    if (!session) {
      showToast(t('search.sessionMissing'), 'error');
      return;
    }
    await openSession(session);
    const messageId = result.messageId;
    if (!messageId) return;
    const element = [...ui.messages.querySelectorAll('[data-message-id]')].find(
      (node) => node.dataset.messageId === messageId
    );
    if (element) {
      element.scrollIntoView({ block: 'center' });
      element.classList.add('is-search-hit');
      window.setTimeout(() => element.classList.remove('is-search-hit'), 2200);
    }
  }

  async function runDeepSearch() {
    const token = ++store.search.token;
    store.search.loading = true;
    store.search.error = null;
    renderSessionList();
    try {
      const data = await api(`/api/search?q=${encodeURIComponent(ui.searchInput.value.trim())}&limit=40`);
      if (token !== store.search.token) return;
      store.search.results = data && Array.isArray(data.results) ? data.results : [];
    } catch (error) {
      if (token !== store.search.token) return;
      store.search.error = error.message;
      store.search.results = [];
    } finally {
      if (token === store.search.token) {
        store.search.loading = false;
        renderSessionList();
      }
    }
  }

  function renderProjectsView() {
    const previousScroll = ui.sessionList.scrollTop;
    store.dom.sessions.clear();
    ui.sessionList.replaceChildren();

    if (store.sessionsLoading && store.sessions.length === 0) {
      const fragment = document.createDocumentFragment();
      for (let index = 0; index < 5; index += 1) {
        fragment.append(
          h(
            'div',
            { class: 'session-skeleton', 'aria-hidden': 'true' },
            h('div', { class: 'skeleton session-skeleton__line session-skeleton__line--title' }),
            h('div', { class: 'skeleton session-skeleton__line session-skeleton__line--meta' })
          )
        );
      }
      ui.sessionList.append(fragment);
      return;
    }

    if (store.sessionsError && store.sessions.length === 0) {
      ui.sessionList.append(
        h(
          'div',
          { class: 'drawer-empty' },
          h('p', { class: 'drawer-empty__title' }, 'Could not load sessions'),
          h('p', { class: 'drawer-empty__text' }, store.sessionsError),
          h('button', { class: 'btn btn--ghost', type: 'button', dataset: { action: 'retry-sessions' } }, 'Try again')
        )
      );
      return;
    }

    if (store.sessions.length === 0) {
      const searching = Boolean(store.filters.q.trim()) || store.filters.harness !== 'all';
      ui.sessionList.append(
        h(
          'div',
          { class: 'drawer-empty' },
          h('p', { class: 'drawer-empty__title' }, searching ? 'No matching sessions' : 'No sessions yet'),
          h(
            'p',
            { class: 'drawer-empty__text' },
            searching ? 'Try another search or filter.' : 'Start a conversation with OpenCode or dsh.'
          ),
          searching
            ? null
            : h(
                'button',
                { class: 'btn btn--ghost', type: 'button', dataset: { action: 'new-session' } },
                'New session'
              )
        )
      );
      return;
    }

    const groups = new Map();
    for (const session of store.sessions) {
      const path = session.project || '';
      const server = session.server || 'local';
      const key = `${server}|${path}`;
      if (!groups.has(key)) groups.set(key, { key, server, path, sessions: [], last: 0, running: 0 });
      const group = groups.get(key);
      group.sessions.push(session);
      group.last = Math.max(group.last, Number(session.updatedAt) || 0);
      if (session.running) group.running += 1;
    }
    for (const group of groups.values()) {
      group.sessions.sort(
        (a, b) =>
          Number(Boolean(b.running)) - Number(Boolean(a.running)) ||
          (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
      );
    }
    // Projects with a session currently working come first, then recency.
    const ordered = Array.from(groups.values()).sort(
      (a, b) => Number(Boolean(b.running)) - Number(Boolean(a.running)) || b.last - a.last
    );

    const searching = Boolean(store.filters.q.trim());
    const fragment = document.createDocumentFragment();
    for (const group of ordered) {
      const groupEl = h('section', { class: 'session-group' });
      const head = h(
        'div',
        { class: 'session-group__head' },
        h(
          'span',
          { class: 'session-group__name' },
          projectName(group.path),
          h('span', { class: 'session-group__count' }, String(group.sessions.length))
        ),
        h(
          'span',
          { class: 'session-group__path', title: group.path },
          h('span', { class: 'session-group__server' }, serverLabel(group.server)),
          ` ${group.path || 'No project'}`
        )
      );
      // Default view per project: only what is working, or else the three
      // most recent sessions; everything else hides behind a toggle.
      const running = group.sessions.filter((session) => session.running);
      const expanded = store.expandedProjects.has(group.path);
      const visible = searching || expanded
        ? group.sessions
        : running.length > 0
          ? running
          : group.sessions.slice(0, RECENT_SESSIONS);
      const items = h('div');
      for (const session of visible) {
        const item = createSessionItem(session);
        items.append(item);
        store.dom.sessions.set(sessionKey(session), item);
      }
      if (!searching && (expanded || group.sessions.length > visible.length)) {
        items.append(
          h(
            'button',
            {
              class: 'session-more',
              type: 'button',
              dataset: { action: 'toggle-project', project: group.path },
            },
            expanded
              ? 'Show less'
              : `Show all ${group.sessions.length}${running.length > 0 ? ` · ${running.length} working` : ''}`
          )
        );
      }
      groupEl.append(head, items);
      fragment.append(groupEl);
    }
    ui.sessionList.append(fragment);
    ui.sessionList.scrollTop = previousScroll;
  }

  const RECENT_SESSIONS = 3;

  function createSessionItem(session) {
    const active = store.active && sessionKey(store.active) === sessionKey(session);
    const item = h('button', {
      class: `session-item${active ? ' is-active' : ''}`,
      type: 'button',
      dataset: {
        harness: session.harness || '',
        sessionId: session.id || '',
        server: session.server || 'local',
      },
    });
    if (active) item.setAttribute('aria-current', 'true');

    const title = h('span', { class: 'session-item__title' }, session.title || UNTITLED);
    title.dataset.role = 'title';
    const time = h('span', { class: 'session-item__time' }, formatRelative(session.updatedAt));
    time.dataset.role = 'time';
    time.title = formatFullDate(session.updatedAt);

    const meta = h('span', { class: 'session-item__meta' });
    const harnessClass = HARNESSES.includes(session.harness) ? session.harness : 'other';
    meta.append(
      h('span', { class: `badge badge--sm badge--${harnessClass}` }, HARNESS_LABEL[session.harness] || session.harness || 'session'),
      h('span', { class: 'badge badge--sm badge--server' }, serverLabel(session.server))
    );
    const running = h(
      'span',
      { class: 'session-item__running' },
      h('span', { class: 'run-dot', 'aria-hidden': 'true' }),
      'Running'
    );
    running.dataset.role = 'running';
    running.hidden = !session.running;
    meta.append(running);

    item.append(h('span', { class: 'session-item__top' }, title, time), meta);
    return item;
  }

  function patchSessionItem(session) {
    if (!session) return;
    const item = store.dom.sessions.get(sessionKey(session));
    if (!item) return;
    const active = store.active && sessionKey(store.active) === sessionKey(session);
    item.classList.toggle('is-active', Boolean(active));
    if (active) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
    const title = item.querySelector('[data-role="title"]');
    if (title) title.textContent = session.title || UNTITLED;
    const time = item.querySelector('[data-role="time"]');
    if (time) {
      time.textContent = formatRelative(session.updatedAt);
      time.title = formatFullDate(session.updatedAt);
    }
    const running = item.querySelector('[data-role="running"]');
    if (running) running.hidden = !session.running;
  }

  function upsertSession(session, { prepend = false } = {}) {
    if (!session || !session.id) return;
    const index = store.sessions.findIndex((entry) => sessionKey(entry) === sessionKey(session));
    if (index >= 0) Object.assign(store.sessions[index], session);
    else if (prepend) store.sessions.unshift(session);
    else store.sessions.push(session);
    const stored = index >= 0 ? store.sessions[index] : prepend ? store.sessions[0] : store.sessions[store.sessions.length - 1];
    patchSessionItem(stored);
  }

  function findStoreSession(harness, sessionId, server = 'local') {
    const key = `${server}|${harness}:${sessionId}`;
    return store.sessions.find((session) => sessionKey(session) === key) || null;
  }

  // =========================================================================
  // 6. Header, empty states and active session
  // =========================================================================

  function renderHeader() {
    const active = store.active;
    const title = active ? active.title || UNTITLED : APP_TITLE;
    ui.appTitle.textContent = title;
    ui.appTitle.title = active ? title : '';
    document.title = active ? `${title} · ${APP_TITLE}` : APP_TITLE;
    ui.sessionMenuBtn.hidden = !(active && active.harness === 'opencode');
    if (ui.sessionMenuBtn.hidden) closeSessionMenu();
    ui.chatSearchBtn.hidden = !active;
    if (!active && !ui.chatSearch.hidden) closeChatSearch();
    const badgeServer = (active && active.server) || store.server || 'local';
    ui.serverBadge.hidden = badgeServer === 'local';
    ui.serverBadge.textContent = badgeServer === 'local' ? '' : badgeServer;
    if (active) {
      ui.harnessBadge.hidden = false;
      ui.harnessBadge.textContent = HARNESS_LABEL[active.harness] || active.harness || 'session';
      const harnessClass = HARNESSES.includes(active.harness) ? active.harness : 'other';
      ui.harnessBadge.className = `badge badge--${harnessClass}`;
    } else {
      ui.harnessBadge.hidden = true;
      ui.harnessBadge.textContent = '';
      ui.harnessBadge.className = 'badge';
    }
  }

  function renderHomeRecents() {
    if (!ui.homeRecents) return;
    if (store.active) {
      ui.homeRecents.hidden = true;
      return;
    }
    const sessions = store.sessions
      .slice()
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, 5);
    ui.homeRecents.replaceChildren();
    ui.homeRecents.hidden = sessions.length === 0;
    if (sessions.length === 0) return;
    ui.homeRecents.append(h('div', { class: 'home-recents__label' }, 'Recent'));
    for (const session of sessions) {
      const button = h(
        'button',
        { class: 'home-recent', type: 'button' },
        h('span', { class: 'home-recent__title' }, session.title || UNTITLED),
        h(
          'span',
          { class: 'home-recent__meta' },
          `${HARNESS_LABEL[session.harness] || session.harness} · ${serverLabel(session.server)} · ${formatRelative(session.updatedAt)}`
        )
      );
      button.addEventListener('click', () => openSession(session));
      ui.homeRecents.append(button);
    }
  }

  function renderEmptyState() {
    if (store.messageLoading) {
      ui.emptyState.hidden = true;
      return;
    }
    if (!store.active) {
      setEmptyState({
        title: APP_TITLE,
        text: 'Your local hub for OpenCode and dsh sessions.',
        actionLabel: 'New session',
        action: () => openNewSessionDialog(),
      });
      renderHomeRecents();
      return;
    }
    if (store.messageError) {
      setEmptyState({
        title: 'Could not open session',
        text: store.messageError,
        actionLabel: 'Try again',
        action: () => retryActiveSession(),
      });
      return;
    }
    if (store.messages.length === 0) {
      setEmptyState({
        title: 'Say something to start',
        text: `${projectName(store.active.project)} · ${HARNESS_LABEL[store.active.harness] || store.active.harness}`,
        actionLabel: null,
        action: null,
      });
      return;
    }
    ui.emptyState.hidden = true;
  }

  function setEmptyState({ title, text, actionLabel, action }) {
    ui.emptyTitle.textContent = title;
    ui.emptyText.textContent = text;
    ui.emptyAction.hidden = !actionLabel;
    ui.emptyAction.textContent = actionLabel || '';
    ui.emptyAction.onclick = action || null;
    ui.emptyState.hidden = false;
  }

  async function openSession(session, { focusComposer = false } = {}) {
    if (!session) return;
    closeDrawer();
    if (!ui.chatSearch.hidden) closeChatSearch();
    if (ui.diffDialog.open) ui.diffDialog.close();
    if (ui.worktreeDialog.open) ui.worktreeDialog.close();
    store.active = { ...session };
    store.messages = [];
    store.messageError = null;
    store.autoScroll = true;
    store.permission = null;
    renderPermissionBanner();
    store.attachments = [];
    renderAttachments();
    ui.composerInput.value = readDraft(store.active);
    autoGrow();
    closeComposerMenu();
    resetDock();
    renderDock();
    loadGoal();
    loadSubagents();
    loadModels();
    loadCommands();
    loadMentions();
    loadForms();
    renderHeader();
    populateTargetSelects();
    renderComposer();
    await loadActiveDetail({ quiet: false });
    if (focusComposer && store.active) {
      if (isFinePointer()) ui.composerInput.focus({ preventScroll: true });
    }
  }

  async function loadActiveDetail({ quiet = false } = {}) {
    if (!store.active) return;
    if (quiet && store.messageLoading) return;
    const key = sessionKey(store.active);
    const token = ++store.detailToken;
    if (!quiet) {
      store.messageLoading = true;
      store.messageError = null;
      store.messages = [];
      renderMessages();
    }
    try {
      const data = await api(detailUrl(null));
      if (token !== store.detailToken) return;
      if (!store.active || sessionKey(store.active) !== key) return;
      if (data && data.session) {
        store.active = { ...data.session, server: store.active.server || 'local' };
      }
      store.messages = data && Array.isArray(data.messages) ? data.messages : [];
      store.todos = data && Array.isArray(data.todos) ? data.todos : [];
      store.paging = {
        hasMore: Boolean(data && (data.hasMore || data.has_more)),
        nextBefore: (data && (data.nextBefore || data.next_before)) || null,
        loading: false,
      };
      store.messageLoading = false;
      store.messageError = null;
      upsertSession(store.active);
      renderHeader();
      renderMessages({ forceBottom: !quiet && store.autoScroll });
      renderLoadEarlier();
      renderDock();
      renderComposer();
      if (!ui.chatSearch.hidden) updateChatSearch();
    } catch (error) {
      if (token !== store.detailToken) return;
      if (!store.active || sessionKey(store.active) !== key) return;
      store.messageLoading = false;
      if (!quiet) {
        store.messageError = error.message;
        renderMessages();
        showToast(error.message, 'error');
      }
    }
  }

  function retryActiveSession() {
    if (!store.active) return;
    store.autoScroll = true;
    loadActiveDetail({ quiet: false });
    renderComposer();
  }

  // =========================================================================
  // 7. Composer
  // =========================================================================

  function isStreaming() {
    return Boolean(store.active && store.active.running);
  }

  function autoGrow() {
    const input = ui.composerInput;
    input.style.height = 'auto';
    const max = Math.max(84, Math.floor(window.innerHeight * 0.4));
    const next = Math.min(input.scrollHeight, max);
    input.style.height = `${next}px`;
    input.style.overflowY = input.scrollHeight > max ? 'auto' : 'hidden';
  }

  const MAX_ATTACHMENTS = 6;
  const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024;
  const MAX_TEXT_FILE_BYTES = 1024 * 1024;

  function isTextMime(mime, name) {
    if (mime && (mime.startsWith('text/') || ['application/json', 'application/xml', 'application/javascript', 'application/x-yaml'].includes(mime))) return true;
    return /\.(md|markdown|txt|log|json|jsonl|xml|ya?ml|toml|csv|tsv|rs|ts|tsx|js|jsx|py|sh|bash|zsh|sql|go|java|c|h|cpp|hpp|css|html)$/i.test(name || '');
  }

  let draftTimer = null;

  function draftKey(session) {
    return `unifia.draft.${session.server || 'local'}.${session.harness}:${session.id}`;
  }

  function readDraft(session) {
    try {
      return localStorage.getItem(draftKey(session)) || '';
    } catch {
      return '';
    }
  }

  function scheduleDraftSave() {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = window.setTimeout(() => {
      draftTimer = null;
      if (!store.active) return;
      try {
        if (ui.composerInput.value) localStorage.setItem(draftKey(store.active), ui.composerInput.value);
        else localStorage.removeItem(draftKey(store.active));
      } catch {}
    }, 400);
  }

  function readFileAsDataUri(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('Could not read the file'));
      reader.readAsDataURL(file);
    });
  }

  async function addAttachments(files) {
    for (const file of files) {
      if (store.attachments.length >= MAX_ATTACHMENTS) {
        showToast(`Up to ${MAX_ATTACHMENTS} attachments per message.`, 'error');
        break;
      }
      const image = (file.type || '').startsWith('image/');
      const text = !image && isTextMime(file.type, file.name);
      if (!image && !text) {
        showToast(`${file.name || 'The file'} is not an image or text file.`, 'error');
        continue;
      }
      const cap = image ? MAX_ATTACHMENT_BYTES : MAX_TEXT_FILE_BYTES;
      if (file.size > cap) {
        showToast(`${file.name || 'The file'} is larger than ${cap / (1024 * 1024)} MB.`, 'error');
        continue;
      }
      try {
        const dataUri = await readFileAsDataUri(file);
        store.attachments.push({
          kind: image ? 'image' : 'text',
          name: file.name || (image ? 'image' : 'file'),
          mime: file.type || (image ? 'image/png' : 'text/plain'),
          data: dataUri.split(',')[1] || '',
          dataUri,
        });
      } catch (error) {
        showToast(error.message, 'error');
      }
    }
    renderAttachments();
  }

  let rateTimer = null;

  function pruneRate(now) {
    const cutoff = now - 3000;
    store.rate.deltas = store.rate.deltas.filter((entry) => entry.t >= cutoff);
  }

  function windowRate(now) {
    const deltas = store.rate.deltas;
    if (deltas.length === 0) return 0;
    const span = Math.max(0.5, Math.min(3, (now - deltas[0].t) / 1000));
    const chars = deltas.reduce((sum, entry) => sum + entry.n, 0);
    // Roughly four characters per token.
    return chars / 4 / span;
  }

  /// Keep the Working line inside the message column (rendered last) while a
  /// turn runs, and detached otherwise so an empty chat stays empty.
  function syncWorkingRow(streaming) {
    ui.workingRow.hidden = !streaming;
    if (streaming) {
      if (ui.workingRow.parentElement !== ui.messages) ui.messages.append(ui.workingRow);
    } else if (ui.workingRow.parentElement) {
      ui.workingRow.remove();
    }
  }

  function renderWorkingRate() {
    ui.workingRate.textContent = store.rate.value >= 0.1 ? `${store.rate.value.toFixed(1)} tok/s` : '';
  }

  function noteRate(chars) {
    const now = Date.now();
    store.rate.deltas.push({ t: now, n: chars });
    pruneRate(now);
    if (now > store.rate.exactUntil) store.rate.value = windowRate(now);
    renderWorkingRate();
  }

  function noteUsage(event) {
    const outputTokens = event.outputTokens || 0;
    const reasoningTokens = event.reasoningTokens || 0;
    const deltas = store.rate.deltas;
    const tokens = outputTokens + reasoningTokens;
    if (tokens > 0 && deltas.length > 1) {
      const span = Math.max(0.2, (deltas[deltas.length - 1].t - deltas[0].t) / 1000);
      store.rate.value = tokens / span;
      store.rate.exactUntil = Date.now() + 5000;
    }
    store.rate.deltas = [];
    renderWorkingRate();
    // Context accounting per session: the prompt of the last step is the
    // context in use, and it survives opening another session and coming back.
    const key = `${event.server || 'local'}|${event.harness || ''}:${event.sessionId || ''}`;
    const usage = store.usage[key] || { prompt: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    const prompt = (event.inputTokens || 0) + (event.cacheReadTokens || 0) + (event.cacheWriteTokens || 0);
    usage.prompt = Math.max(usage.prompt, prompt);
    usage.cacheRead = Math.max(usage.cacheRead, event.cacheReadTokens || 0);
    usage.cacheWrite = Math.max(usage.cacheWrite, event.cacheWriteTokens || 0);
    usage.output += outputTokens;
    usage.reasoning += reasoningTokens;
    usage.cost += event.cost || 0;
    store.usage[key] = usage;
    if (store.active && key === sessionKey(store.active)) renderDock();
  }

  function activeUsage() {
    return store.active ? store.usage[sessionKey(store.active)] : null;
  }

  function renderContext() {
    const usage = activeUsage();
    const summary = contextSummary(usage, store.models.current && store.models.current.context_limit);
    if (!summary) {
      ui.contextStats.replaceChildren();
      ui.contextPercent.textContent = '';
      ui.contextBar.style.width = '0';
      return;
    }
    ui.contextLabel.textContent = summary.max
      ? `${100 - summary.percent}%`
      : formatTokens(summary.used);
    ui.contextBar.style.width = `${summary.percent}%`;
    ui.contextBar.classList.toggle('is-warn', summary.percent >= 70 && summary.percent < 90);
    ui.contextBar.classList.toggle('is-hot', summary.percent >= 90);
    ui.contextPercent.textContent = summary.max
      ? `${summary.percent}% · ${formatTokens(summary.used)} / ${formatTokens(summary.max)}`
      : `${formatTokens(summary.used)} tokens`;
    const rows = [
      [t('context.used'), formatTokens(summary.used)],
      [t('context.remaining'), summary.remaining === null ? t('context.unknown') : formatTokens(summary.remaining)],
      [t('context.prompt'), formatTokens(summary.prompt)],
      [t('context.cache'), `${formatTokens(usage.cacheRead)} / ${formatTokens(usage.cacheWrite)}`],
      [t('context.generated'), `${formatTokens(usage.output)} (+${formatTokens(usage.reasoning)})`],
    ];
    if (summary.cost > 0) rows.push([t('context.cost'), `$${summary.cost.toFixed(4)}`]);
    ui.contextStats.replaceChildren(
      ...rows.map(([label, value]) =>
        h('div', { class: 'context-stat' }, h('dt', null, label), h('dd', null, value))
      )
    );
  }

  function resetRate() {
    store.rate = { deltas: [], value: 0, exactUntil: 0 };
    renderWorkingRate();
  }

  function ensureRateTimer(streaming) {
    if (streaming && !rateTimer) {
      rateTimer = window.setInterval(() => {
        const now = Date.now();
        pruneRate(now);
        if (now > store.rate.exactUntil) store.rate.value = windowRate(now);
        renderWorkingRate();
      }, 500);
    } else if (!streaming && rateTimer) {
      clearInterval(rateTimer);
      rateTimer = null;
      resetRate();
    }
  }

  function renderAttachments() {
    ui.attachments.replaceChildren();
    ui.attachments.hidden = store.attachments.length === 0;
    store.attachments.forEach((attachment, index) => {
      const preview =
        attachment.kind === 'image'
          ? h('img', { src: attachment.dataUri, alt: attachment.name })
          : h('span', { class: 'attachment__name' }, attachment.name);
      ui.attachments.append(
        h(
          'div',
          { class: `attachment${attachment.kind === 'image' ? '' : ' attachment--text'}` },
          preview,
          h(
            'button',
            {
              class: 'attachment__remove',
              type: 'button',
              'aria-label': `Remove ${attachment.name}`,
              dataset: { removeAttachment: String(index) },
            },
            '✕'
          )
        )
      );
    });
    renderComposer();
  }

  function renderComposer() {
    const active = store.active;
    if (active) {
      if (HARNESSES.includes(active.harness)) ui.composerHarness.value = active.harness;
      if (active.project) {
        if (!Array.from(ui.composerProject.options).some((option) => option.value === active.project)) {
          ui.composerProject.append(h('option', { value: active.project, title: active.project }, basename(active.project)));
        }
        ui.composerProject.value = active.project;
      }
    } else {
      ensureTarget();
      if (HARNESSES.includes(store.target.harness)) ui.composerHarness.value = store.target.harness;
      if (store.target.project) {
        if (!Array.from(ui.composerProject.options).some((option) => option.value === store.target.project)) {
          ui.composerProject.append(h('option', { value: store.target.project, title: store.target.project }, basename(store.target.project)));
        }
        ui.composerProject.value = store.target.project;
      }
    }

    ui.composerHarness.disabled = Boolean(active);
    ui.composerProject.disabled = Boolean(active);
    ui.targetLabel.textContent = active ? 'Target' : 'New';
    ui.composerProject.title = active ? active.project || '' : store.target.project || '';

    const empty = !ui.composerInput.value.trim() && store.attachments.length === 0;
    const streaming = isStreaming();
    const canQueue = Boolean(active && active.harness === 'opencode' && streaming);
    ui.sendBtn.disabled = empty || store.sending || (streaming && !canQueue);
    ui.sendBtn.title = canQueue ? 'Queue message' : '';
    ui.sendBtn.setAttribute('aria-label', active ? 'Send message' : 'Create session and send message');
    ui.stopBtn.hidden = !streaming;
    ui.stopBtn.disabled = store.aborting || store.sending;
    ui.stopBtn.setAttribute('aria-label', store.aborting ? 'Stopping response' : 'Stop response');

    if (!active) ui.composerInput.placeholder = 'Start a new session…';
    else if (streaming) ui.composerInput.placeholder = 'Compose your next message…';
    else ui.composerInput.placeholder = `Message ${HARNESS_LABEL[active.harness] || ''}`.trim();

    const busy = store.messageLoading || streaming || store.sending;
    ui.composerInput.setAttribute('aria-busy', busy ? 'true' : 'false');
    syncWorkingRow(streaming);
    ensureRateTimer(streaming);
  }

  // =========================================================================
  // 8b. Goals (dsh only): durable objective with rounds and activation
  // =========================================================================

  function goalsSupported() {
    return Boolean(store.active && (store.active.harness === 'dsh' || store.active.harness === 'opencode'));
  }

  function goalEndpoint() {
    return `/api/sessions/${encodeURIComponent(store.active.harness)}/${encodeURIComponent(store.active.id)}/goal`;
  }

  function sessionEndpoint(suffix) {
    return `/api/sessions/${encodeURIComponent(store.active.harness)}/${encodeURIComponent(store.active.id)}/${suffix}`;
  }

  async function loadGoal() {
    if (!goalsSupported()) {
      store.goal = { goal: null, live: false, detail: null };
      renderDock();
      return;
    }
    const id = store.active.id;
    const key = sessionKey(store.active);
    if (store.active.harness === 'dsh' && String(id).startsWith('draft-')) {
      store.goal = { goal: null, live: false, detail: 'Send a first message before setting a goal.' };
      renderDock();
      return;
    }
    try {
      const data = await api(goalEndpoint());
      if (!store.active || sessionKey(store.active) !== key) return;
      store.goal = { goal: data?.goal || null, live: Boolean(data?.live), detail: data?.detail || null };
    } catch (error) {
      if (!store.active || sessionKey(store.active) !== key) return;
      store.goal = { goal: null, live: false, detail: error.message };
    }
    renderDock();
  }

  // ---- Goal ----

  function renderGoalContent() {
    const goal = store.goal.goal;
    if (!goal) return;
    const live = store.goal.live;
    const isDsh = store.active && store.active.harness === 'dsh';
    const phase = goal.phase || 'active';
    const armed = goal.activation === 'armed';
    const phaseText = isDsh ? `${phase}${goal.activation ? ` · ${goal.activation}` : ''}` : phase;
    ui.goalPhase.textContent = live ? phaseText : `${phase} · read-only`;
    ui.goalPhase.dataset.phase = phase;
    ui.goalPhase.title = store.goal.detail || '';
    ui.goalObjective.textContent = goal.objective || '';
    ui.goalObjective.title = goal.objective || '';
    ui.goalRounds.textContent =
      goal.maxGoalRounds !== undefined && goal.maxGoalRounds !== null
        ? `${goal.roundsStarted || 0}/${goal.maxGoalRounds}`
        : '';
    for (const button of ui.goalActions.querySelectorAll('[data-goal-action]')) {
      const action = button.dataset.goalAction;
      let visible = live;
      if (action === 'pause') visible = visible && (isDsh ? phase === 'active' && armed : phase === 'active');
      else if (action === 'resume') {
        visible = visible && (isDsh ? phase !== 'complete' && !(phase === 'active' && armed) : phase === 'paused');
      } else if (action === 'complete') visible = visible && isDsh && phase !== 'complete';
      else if (action === 'edit') visible = visible && isDsh;
      button.hidden = !visible;
    }
  }

  // ---- Subagents ----

  async function loadSubagents() {
    if (!store.active) {
      store.subagents = [];
      renderDock();
      return;
    }
    const key = sessionKey(store.active);
    try {
      const data = await api(sessionEndpoint('subagents'));
      if (!store.active || sessionKey(store.active) !== key) return;
      const server = store.active.server || 'local';
      store.subagents = Array.isArray(data?.subagents)
        ? data.subagents.map((sub) => ({ ...sub, server }))
        : [];
    } catch {
      if (!store.active || sessionKey(store.active) !== key) return;
      store.subagents = [];
    }
    renderDock();
  }

  function renderSubagents() {
    ui.subagentsList.replaceChildren();
    for (const sub of store.subagents) {
      const item = h(
        'li',
        { class: 'subagent' },
        h('span', { class: `subagent__dot${sub.running ? ' is-running' : ''}`, 'aria-hidden': 'true' }),
        h(
          'span',
          { class: 'subagent__body' },
          h('span', { class: 'subagent__name' }, sub.agent || sub.harness),
          h('span', { class: 'subagent__title' }, sub.title)
        ),
        h('span', { class: 'subagent__time' }, formatRelative(sub.running ? sub.createdAt : sub.updatedAt))
      );
      if (sub.running && sub.harness === 'opencode') {
        const cancel = h('button', { class: 'subagent__cancel', type: 'button', 'aria-label': `Stop ${sub.title}` }, '✕');
        cancel.addEventListener('click', async (event) => {
          event.stopPropagation();
          try {
            await api(`/api/sessions/opencode/${encodeURIComponent(sub.id)}/abort`, { method: 'POST', body: {} });
            showToast('Subagent stopped', 'info');
            loadSubagents();
          } catch (error) {
            showToast(error.message, 'error');
          }
        });
        item.append(cancel);
      }
      item.addEventListener('click', () => {
        store.dock.subagents = false;
        renderDock();
        openSession({
          id: sub.id,
          harness: sub.harness,
          title: sub.title,
          project: store.active ? store.active.project : '',
          updatedAt: sub.updatedAt,
          running: sub.running,
        });
      });
      ui.subagentsList.append(item);
    }
  }

  // ---- Models ----

  async function loadModels() {
    if (!store.active || String(store.active.id).startsWith('draft-')) {
      store.models = { current: null, default: null, models: [], live: false, detail: null };
      renderDock();
      return;
    }
    const key = sessionKey(store.active);
    try {
      const data = await api(sessionEndpoint('models'));
      if (!store.active || sessionKey(store.active) !== key) return;
      store.models = {
        current: data?.current || null,
        default: data?.default || null,
        models: Array.isArray(data?.models) ? data.models : [],
        live: Boolean(data?.live),
        detail: data?.detail || null,
      };
      const current = store.models.current;
      if (current && !current.name) {
        const match = store.models.models.find((m) => m.id === current.id && m.provider === current.provider);
        if (match) current.name = match.name;
      }
    } catch (error) {
      if (!store.active || sessionKey(store.active) !== key) return;
      store.models = { current: null, default: null, models: [], live: false, detail: error.message };
    }
    renderDock();
  }

  function openModelDialog() {
    if (!store.active) return;
    ui.modelSearch.value = '';
    ui.modelError.hidden = true;
    renderModelList();
    if (!ui.modelDialog.open) ui.modelDialog.showModal();
    if (isFinePointer()) {
      window.setTimeout(() => ui.modelSearch.focus({ preventScroll: true }), 40);
    }
  }

  function renderModelList() {
    const query = ui.modelSearch.value.trim().toLowerCase();
    const current = store.models.current;
    ui.modelList.replaceChildren();
    if (!store.models.models.length) {
      const note = store.models.detail || (store.models.live ? 'No models available.' : 'Models are read-only right now.');
      ui.modelList.append(h('li', { class: 'model-empty' }, note));
      return;
    }
    const groups = new Map();
    for (const option of store.models.models) {
      if (query) {
        const haystack = `${option.name} ${option.id} ${option.provider} ${option.provider_name || ''}`.toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      const key = option.provider_name || option.provider;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(option);
    }
    if (groups.size === 0) {
      ui.modelList.append(h('li', { class: 'model-empty' }, 'No matching models.'));
      return;
    }
    for (const [group, options] of groups) {
      ui.modelList.append(h('li', { class: 'model-group', role: 'presentation' }, group));
      for (const option of options) {
        const isCurrent = current && current.id === option.id && current.provider === option.provider;
        const button = h(
          'button',
          { class: `model-item${isCurrent ? ' is-current' : ''}`, type: 'button' },
          h(
            'span',
            { class: 'model-item__body' },
            h('span', { class: 'model-item__name' }, option.name || option.id),
            h('span', { class: 'model-item__meta' }, option.provider)
          ),
          isCurrent ? h('span', { class: 'model-item__check', 'aria-hidden': 'true' }, '✓') : null
        );
        button.addEventListener('click', () => chooseModel(option));
        ui.modelList.append(h('li', {}, button));
      }
    }
  }

  async function chooseModel(option) {
    if (!store.active) return;
    const body = { id: option.id, provider: option.provider };
    const effort = store.models.current?.effort;
    if (effort && Array.isArray(option.efforts) && option.efforts.includes(effort)) body.effort = effort;
    try {
      await api(sessionEndpoint('model'), { method: 'POST', body });
      store.models.current = {
        id: option.id,
        provider: option.provider,
        name: option.name,
        effort: body.effort,
      };
      if (ui.modelDialog.open) ui.modelDialog.close();
      renderDock();
      showToast(`Model: ${option.name || option.id}`, 'info');
    } catch (error) {
      ui.modelError.textContent = error.message;
      ui.modelError.hidden = false;
    }
  }

  // ---- Commands and mentions ----

  async function loadCommands() {
    store.commands = [];
    if (!store.active || store.active.harness !== 'opencode') return;
    try {
      const data = await api(sessionEndpoint('commands'));
      store.commands = Array.isArray(data?.commands) ? data.commands : [];
    } catch {
      store.commands = [];
    }
  }

  async function loadMentions() {
    store.mentions = { agents: [], skills: [] };
    if (!store.active || store.active.harness !== 'opencode') return;
    try {
      const data = await api(sessionEndpoint('mentions'));
      store.mentions = {
        agents: Array.isArray(data?.agents) ? data.agents : [],
        skills: Array.isArray(data?.skills) ? data.skills : [],
      };
    } catch {
      store.mentions = { agents: [], skills: [] };
    }
  }

  function updateComposerMenu() {
    const text = ui.composerInput.value;
    const match = text.match(/(^|\s)([/@])([^\s]*)$/);
    if (!match) {
      closeComposerMenu();
      return;
    }
    const trigger = match[2];
    const query = match[3].toLowerCase();
    const items = [];
    if (trigger === '/') {
      for (const command of store.commands) {
        const name = command.name || '';
        if (query && !name.toLowerCase().startsWith(query)) continue;
        items.push({ kind: 'command', value: name, name: `/${name}`, description: command.description || '' });
      }
    } else {
      for (const agent of store.mentions.agents) {
        if (query && !String(agent.name).toLowerCase().includes(query)) continue;
        items.push({ kind: 'agent', value: agent.name, name: `@${agent.name}`, description: agent.description || '' });
      }
      for (const skill of store.mentions.skills) {
        if (query && !String(skill.name).toLowerCase().includes(query)) continue;
        items.push({ kind: 'skill', value: skill.id, name: `#${skill.name}`, description: skill.description || '' });
      }
    }
    if (items.length === 0) {
      closeComposerMenu();
      return;
    }
    ui.composerMenuHead.textContent = trigger === '/' ? 'Commands' : 'Agents and skills';
    ui.composerMenuList.replaceChildren();
    for (const item of items.slice(0, 30)) {
      ui.composerMenuList.append(
        h(
          'button',
          { class: 'composer-menu__item', type: 'button', dataset: { menuKind: item.kind, menuValue: item.value } },
          h('span', { class: 'composer-menu__name' }, item.name),
          h('span', { class: 'composer-menu__desc' }, item.description)
        )
      );
    }
    ui.composerMenu.hidden = false;
  }

  function closeComposerMenu() {
    ui.composerMenu.hidden = true;
  }

  function selectComposerMenuItem(kind, value) {
    const text = ui.composerInput.value;
    if (kind === 'command') {
      ui.composerInput.value = text.replace(/(^|\s)\/([^\s]*)$/, (_, lead) => `${lead}/${value} `);
    } else if (kind === 'agent') {
      if (!store.selectedMentions.agents.includes(value)) store.selectedMentions.agents.push(value);
      ui.composerInput.value = text.replace(/(^|\s)@([^\s]*)$/, '$1');
      renderMentions();
    } else if (kind === 'skill') {
      const skill = store.mentions.skills.find((entry) => entry.id === value);
      if (skill && !store.selectedMentions.skills.some((entry) => entry.id === value)) {
        store.selectedMentions.skills.push({ id: skill.id, name: skill.name });
      }
      ui.composerInput.value = text.replace(/(^|\s)@([^\s]*)$/, '$1');
      renderMentions();
    }
    closeComposerMenu();
    autoGrow();
    renderComposer();
    if (isFinePointer()) ui.composerInput.focus();
  }

  function renderMentions() {
    const chips = [
      ...store.selectedMentions.agents.map((name) => ({ label: `@${name}`, key: `agent|${name}` })),
      ...store.selectedMentions.skills.map((skill) => ({ label: `#${skill.name}`, key: `skill|${skill.id}` })),
    ];
    ui.composerMentions.replaceChildren();
    ui.composerMentions.hidden = chips.length === 0;
    for (const chip of chips) {
      ui.composerMentions.append(
        h(
          'span',
          { class: 'attachment attachment--text attachment--mention' },
          h('span', {}, chip.label),
          h('button', { class: 'attachment__remove', type: 'button', 'aria-label': `Remove ${chip.label}`, dataset: { removeMention: chip.key } }, '✕')
        )
      );
    }
  }

  // ---- Todos ----

  function renderTodos() {
    ui.todosToggle.hidden = store.todos.length === 0;
    if (store.todos.length === 0) store.dock.todos = false;
    ui.todosLabel.textContent = `${store.todos.length} todo${store.todos.length === 1 ? '' : 's'}`;
    ui.todosPopover.hidden = !store.dock.todos;
    ui.todosToggle.setAttribute('aria-expanded', String(store.dock.todos));
    ui.todosList.replaceChildren();
    for (const todo of store.todos) {
      const status = todo.status === 'completed' ? 'completed' : todo.status === 'in_progress' ? 'in_progress' : 'pending';
      const mark = status === 'completed' ? '✓' : status === 'in_progress' ? '◐' : '○';
      ui.todosList.append(h('li', { class: `todo todo--${status}` }, h('span', { class: 'todo__mark' }, mark), h('span', { class: 'todo__text' }, todo.content)));
    }
  }

  // ---- Forms ----

  async function loadForms() {
    store.forms = [];
    if (!store.active || store.active.harness !== 'opencode') {
      renderForms();
      return;
    }
    try {
      const data = await api(sessionEndpoint('forms'));
      store.forms = Array.isArray(data?.forms) ? data.forms : [];
    } catch {
      store.forms = [];
    }
    renderForms();
  }

  function renderForms() {
    const form = store.forms[0];
    ui.formBanner.hidden = !form;
    if (!form) return;
    ui.formTitle.textContent = form.title || 'The agent needs an answer';
    ui.formMeta.textContent = form.metadata && form.metadata.description ? String(form.metadata.description) : '';
    ui.formFields.replaceChildren();
    for (const field of form.fields || []) {
      if (field.hidden) continue;
      ui.formFields.append(renderFormField(field));
    }
  }

  function renderFormField(field) {
    const type = field.type || 'string';
    const inputId = `form-field-${field.key}`;
    let control = null;
    if (type === 'boolean') {
      control = h('input', { id: inputId, type: 'checkbox', checked: Boolean(field.default) });
    } else if (type === 'multiselect') {
      const options = h('div', { class: 'form-field__options' });
      for (const option of field.options || []) {
        const value = option.value !== undefined ? option.value : option.id;
        options.append(
          h(
            'label',
            { class: 'form-field__option' },
            h('input', { type: 'checkbox', value: String(value), checked: (field.default || []).includes(value) }),
            h('span', {}, option.label || option.title || String(value))
          )
        );
      }
      control = options;
    } else if (type === 'external') {
      control = h('a', { class: 'btn btn--ghost btn--compact', href: field.url, target: '_blank', rel: 'noopener' }, field.title || 'Open');
    } else if (Array.isArray(field.options) && field.options.length > 0) {
      const select = h('select', { id: inputId });
      for (const option of field.options) {
        const value = option.value !== undefined ? option.value : option.id;
        select.append(h('option', { value: String(value), selected: field.default === value }, option.label || option.title || String(value)));
      }
      control = select;
    } else if (type === 'number' || type === 'integer') {
      control = h('input', { id: inputId, type: 'number', step: type === 'integer' ? '1' : 'any', value: field.default ?? '', placeholder: field.placeholder || '' });
    } else {
      control = h('input', { id: inputId, type: 'text', value: field.default || '', placeholder: field.placeholder || '' });
    }
    return h(
      'div',
      { class: 'form-field', dataset: { key: field.key, type } },
      h('label', { class: 'form-field__label', for: inputId }, `${field.title || field.key}${field.required ? ' *' : ''}`),
      field.description ? h('span', { class: 'form-field__desc' }, field.description) : null,
      control
    );
  }

  async function submitForm() {
    const form = store.forms[0];
    if (!form) return;
    const answer = {};
    for (const container of ui.formFields.querySelectorAll('.form-field')) {
      const key = container.dataset.key;
      const type = container.dataset.type;
      if (type === 'boolean') {
        answer[key] = container.querySelector('input[type="checkbox"]').checked;
      } else if (type === 'multiselect') {
        answer[key] = [...container.querySelectorAll('input[type="checkbox"]:checked')].map((input) => input.value);
      } else if (type === 'external') {
        continue;
      } else {
        const input = container.querySelector('input, select, textarea');
        if (!input || input.value === '') continue;
        answer[key] = type === 'number' ? Number(input.value) : type === 'integer' ? parseInt(input.value, 10) : input.value;
      }
    }
    ui.formSubmit.disabled = true;
    try {
      await api(`${sessionEndpoint('forms')}/${encodeURIComponent(form.id)}`, { method: 'POST', body: { answer } });
      store.forms = store.forms.filter((entry) => entry.id !== form.id);
      renderForms();
      showToast('Answer sent', 'info');
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      ui.formSubmit.disabled = false;
    }
  }

  // ---- Session actions ----

  function closeSessionMenu() {
    ui.headerMenu.hidden = true;
    ui.sessionMenuBtn.setAttribute('aria-expanded', 'false');
  }

  function sessionPath() {
    return `/api/sessions/${encodeURIComponent(store.active.harness)}/${encodeURIComponent(store.active.id)}`;
  }

  function closeActiveSession() {
    store.active = null;
    store.messages = [];
    renderMessages();
    renderHeader();
    renderComposer();
  }

  function renameActiveSession() {
    if (!store.active) return;
    closeSessionMenu();
    const input = h('input', {
      class: 'app-bar__rename',
      value: store.active.title || '',
      'aria-label': t('session.titleLabel'),
    });
    ui.appTitle.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      const title = input.value.trim();
      input.replaceWith(ui.appTitle);
      if (!save || !title || !store.active || title === store.active.title) return;
      try {
        await api(sessionPath(), { method: 'PATCH', body: { title } });
        const listed = findStoreSession(store.active.harness, store.active.id, store.active.server);
        store.active.title = title;
        if (listed) {
          listed.title = title;
          patchSessionItem(listed);
        }
        renderHeader();
        showToast(t('session.renamed'), 'info');
      } catch (error) {
        showToast(error.message, 'error');
      }
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(false));
  }

  async function archiveActiveSession() {
    if (!store.active) return;
    closeSessionMenu();
    try {
      await api(sessionPath(), { method: 'PATCH', body: { archived: true } });
      showToast(t('session.archived'), 'info');
      closeActiveSession();
      loadSessions();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  async function deleteActiveSession() {
    if (!store.active) return;
    const title = store.active.title || 'this session';
    closeSessionMenu();
    if (!window.confirm(t('session.deleteConfirm', { title }))) return;
    try {
      await api(sessionPath(), { method: 'DELETE' });
      showToast(t('session.deleted'), 'info');
      closeActiveSession();
      loadSessions();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  // ---- Diff viewer ----

  async function openDiff(mode = 'turn') {
    if (!store.active) return;
    store.diff.mode = mode;
    if (!ui.diffDialog.open) ui.diffDialog.showModal();
    await loadDiff();
  }

  async function loadDiff() {
    if (!store.active) return;
    const key = sessionKey(store.active);
    store.diff.loading = true;
    store.diff.error = null;
    store.diff.files = [];
    renderDiff();
    try {
      const data = await api(`${sessionPath()}/diff?mode=${encodeURIComponent(store.diff.mode)}`);
      if (!store.active || sessionKey(store.active) !== key) return;
      store.diff.files = data && Array.isArray(data.files) ? data.files : [];
    } catch (error) {
      if (store.active && sessionKey(store.active) === key) store.diff.error = error.message;
    } finally {
      if (store.active && sessionKey(store.active) === key) {
        store.diff.loading = false;
        renderDiff();
      }
    }
  }

  function renderDiff() {
    for (const button of ui.diffModes.querySelectorAll('[data-diff-mode]')) {
      const active = button.dataset.diffMode === store.diff.mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    ui.diffBody.replaceChildren();
    if (store.diff.loading) {
      ui.diffBody.append(h('p', { class: 'diff-empty' }, t('diff.loading')));
      return;
    }
    if (store.diff.error) {
      ui.diffBody.append(h('p', { class: 'diff-empty' }, store.diff.error));
      return;
    }
    if (store.diff.files.length === 0) {
      ui.diffBody.append(h('p', { class: 'diff-empty' }, t('diff.empty')));
      return;
    }
    for (const file of store.diff.files) ui.diffBody.append(renderDiffFile(file));
  }

  function renderDiffFile(file) {
    const status = ['added', 'deleted', 'modified'].includes(file.status) ? file.status : 'modified';
    return h(
      'details',
      { class: 'diff-file' },
      h(
        'summary',
        { class: 'diff-file__head' },
        h('span', { class: `diff-file__status diff-file__status--${status}` }, status),
        h('span', { class: 'diff-file__path' }, file.file || 'file'),
        h('span', { class: 'diff-file__stats' }, `+${file.additions || 0} -${file.deletions || 0}`)
      ),
      renderPatch(file.patch)
    );
  }

  function renderPatch(patch) {
    const pre = h('pre', {
      class: 'diff-patch',
      tabindex: '0',
      role: 'region',
      'aria-label': t('diff.patch'),
    });
    for (const line of String(patch || '').split('\n')) {
      let kind = '';
      if (line.startsWith('@@')) kind = ' diff-line--hunk';
      else if (line.startsWith('+++') || line.startsWith('---')) kind = ' diff-line--meta';
      else if (line.startsWith('+')) kind = ' diff-line--add';
      else if (line.startsWith('-')) kind = ' diff-line--del';
      pre.append(h('span', { class: `diff-line${kind}` }, line));
    }
    return pre;
  }

  // ---- Worktrees ----

  async function openWorktrees() {
    if (!store.active) return;
    if (!ui.worktreeDialog.open) ui.worktreeDialog.showModal();
    await loadWorktrees();
  }

  async function loadWorktrees() {
    if (!store.active) return;
    const key = sessionKey(store.active);
    store.worktrees.loading = true;
    store.worktrees.error = null;
    renderWorktrees();
    try {
      const data = await api(`${sessionPath()}/worktrees`);
      if (!store.active || sessionKey(store.active) !== key) return;
      store.worktrees.items = data && Array.isArray(data.worktrees) ? data.worktrees : [];
    } catch (error) {
      if (store.active && sessionKey(store.active) === key) store.worktrees.error = error.message;
    } finally {
      if (store.active && sessionKey(store.active) === key) {
        store.worktrees.loading = false;
        renderWorktrees();
      }
    }
  }

  function renderWorktrees() {
    ui.worktreeList.replaceChildren();
    if (store.worktrees.loading) {
      ui.worktreeList.append(h('li', { class: 'process-row__empty' }, t('diff.loading')));
      return;
    }
    if (store.worktrees.error) {
      ui.worktreeList.append(h('li', { class: 'process-row__empty' }, store.worktrees.error));
      return;
    }
    if (store.worktrees.items.length === 0) {
      ui.worktreeList.append(h('li', { class: 'process-row__empty' }, t('worktree.empty')));
      return;
    }
    for (const item of store.worktrees.items) {
      const directory = item.directory || '';
      const name = directory.split('/').filter(Boolean).pop() || directory;
      ui.worktreeList.append(
        h(
          'li',
          { class: 'worktree-row' },
          h('span', { class: 'worktree-row__name' }, name),
          h('span', { class: 'worktree-row__path' }, directory),
          h(
            'button',
            {
              class: 'worktree-row__remove',
              type: 'button',
              dataset: { worktreeDirectory: directory },
              'aria-label': `${t('worktree.remove')} ${name}`,
            },
            '✕'
          )
        )
      );
    }
  }

  async function createWorktree() {
    if (!store.active) return;
    const name = ui.worktreeName.value.trim();
    ui.worktreeCreate.disabled = true;
    try {
      await api(`${sessionPath()}/worktrees`, { method: 'POST', body: { name: name || undefined } });
      ui.worktreeName.value = '';
      showToast(t('worktree.created'), 'info');
      await loadWorktrees();
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      ui.worktreeCreate.disabled = false;
    }
  }

  async function removeWorktree(directory) {
    if (!store.active) return;
    const name = directory.split('/').filter(Boolean).pop() || directory;
    if (!window.confirm(t('worktree.removeConfirm', { name }))) return;
    try {
      await api(`${sessionPath()}/worktrees`, {
        method: 'DELETE',
        body: { directory, force: true },
      });
      showToast(t('worktree.removed'), 'info');
      await loadWorktrees();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  // ---- In-conversation search ----

  function messageSearchText(message) {
    return (message.parts || [])
      .filter((part) => part && part.type === 'text')
      .map((part) => part.text || '')
      .join('\n');
  }

  function chatSearchMatches() {
    const query = ui.chatSearchInput.value.trim().toLowerCase();
    if (!query) return [];
    // One match per message: the point is to jump to the message.
    return store.messages
      .filter((message) => messageSearchText(message).toLowerCase().includes(query))
      .map((message) => ({ messageId: message.id }));
  }

  function clearSearchHits() {
    for (const element of ui.messages.querySelectorAll('.is-search-hit')) {
      element.classList.remove('is-search-hit');
    }
  }

  function updateChatSearch() {
    const matches = chatSearchMatches();
    store.chatSearch.matches = matches;
    if (store.chatSearch.index >= matches.length) store.chatSearch.index = Math.max(0, matches.length - 1);
    clearSearchHits();
    const current = matches[store.chatSearch.index];
    if (current) {
      const element = [...ui.messages.querySelectorAll('[data-message-id]')].find(
        (node) => node.dataset.messageId === current.messageId
      );
      if (element) {
        element.classList.add('is-search-hit');
        element.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }
    ui.chatSearchCount.textContent = matches.length
      ? `${store.chatSearch.index + 1}/${matches.length}`
      : ui.chatSearchInput.value.trim()
        ? '0/0'
        : '';
  }

  function openChatSearch() {
    if (!store.active) return;
    ui.chatSearch.hidden = false;
    ui.chatSearchInput.focus();
    ui.chatSearchInput.select();
    updateChatSearch();
  }

  function closeChatSearch() {
    ui.chatSearch.hidden = true;
    ui.chatSearchInput.value = '';
    ui.chatSearchCount.textContent = '';
    store.chatSearch = { matches: [], index: 0 };
    clearSearchHits();
  }

  function stepChatSearch(delta) {
    const count = store.chatSearch.matches.length;
    if (!count) return;
    store.chatSearch.index = (store.chatSearch.index + delta + count) % count;
    updateChatSearch();
  }

  // ---- Harness processes ----

  async function openProcesses() {
    if (!ui.processesDialog.open) ui.processesDialog.showModal();
    await loadProcesses();
  }

  async function loadProcesses() {
    ui.processesServer.textContent = serverLabel((store.active && store.active.server) || store.server);
    renderMachines();
    loadMcp();
    ui.processesList.replaceChildren(h('li', { class: 'process-row__empty' }, 'Loading…'));
    try {
      const data = await api('/api/processes');
      renderProcesses(Array.isArray(data?.processes) ? data.processes : []);
    } catch (error) {
      ui.processesList.replaceChildren(h('li', { class: 'process-row__empty' }, error.message));
    }
  }

  async function startProcess(target) {
    try {
      const data = await api('/api/processes/start', { method: 'POST', body: { target } });
      showToast(data?.note || 'Started', 'info');
    } catch (error) {
      showToast(error.message, 'error');
    }
    loadProcesses();
  }

  async function loadMcp() {
    ui.mcpList.replaceChildren(h('li', { class: 'process-row__empty' }, '…'));
    try {
      const data = await api('/api/mcp');
      renderMcp(data || {});
    } catch (error) {
      ui.mcpList.replaceChildren(h('li', { class: 'process-row__empty' }, error.message));
    }
  }

  function renderMcp(data) {
    ui.mcpList.replaceChildren();
    const servers = Array.isArray(data.servers) ? data.servers : [];
    if (servers.length === 0) {
      ui.mcpList.append(h('li', { class: 'process-row__empty' }, t('mcp.none')));
      return;
    }
    for (const server of servers) {
      const status = (server.status && server.status.status) || 'pending';
      const connected = status === 'connected';
      ui.mcpList.append(
        h(
          'li',
          { class: 'machine-row' },
          h('span', { class: `machine-row__dot${connected ? ' is-online' : ''}`, 'aria-hidden': 'true' }),
          h('span', { class: 'machine-row__name' }, server.title || server.name || 'MCP'),
          h('span', { class: 'machine-row__url' }, connected ? t('mcp.connected') : status)
        )
      );
    }
    for (const [label, items] of [
      [t('mcp.resources'), Array.isArray(data.resources) ? data.resources : []],
      [t('mcp.templates'), Array.isArray(data.templates) ? data.templates : []],
    ]) {
      if (items.length === 0) continue;
      ui.mcpList.append(h('li', { class: 'processes-section-label' }, label));
      for (const resource of items) {
        ui.mcpList.append(
          h(
            'li',
            { class: 'machine-row' },
            h('span', { class: 'machine-row__name' }, resource.name || resource.uri || 'resource'),
            h('span', { class: 'machine-row__url' }, resource.uri || '')
          )
        );
      }
    }
  }

  function renderMachines() {
    ui.machinesList.replaceChildren();
    if (store.nodes.length === 0) {
      ui.machinesList.append(h('li', { class: 'process-row__empty' }, t('machines.none')));
      return;
    }
    for (const node of store.nodes) {
      const dot = h('span', { class: 'machine-row__dot', 'aria-hidden': 'true' });
      const row = h(
        'li',
        { class: 'machine-row' },
        dot,
        h('span', { class: 'machine-row__name' }, node.name),
        h('span', { class: 'machine-row__url' }, node.url),
        h('button', { class: 'machine-row__remove', type: 'button', dataset: { removeNode: node.name }, 'aria-label': `Remove ${node.name}` }, '✕')
      );
      ui.machinesList.append(row);
      refreshNodeStatus(node.name, dot);
    }
  }

  async function refreshNodeStatus(name, dot) {
    const cached = store.nodeStatus[name];
    if (cached && Date.now() - cached.at < 30_000) {
      dot.classList.toggle('is-online', cached.online);
      return;
    }
    let online = false;
    try {
      await api(`/remote/${encodeURIComponent(name)}/api/status`);
      online = true;
    } catch {}
    store.nodeStatus[name] = { online, at: Date.now() };
    dot.classList.toggle('is-online', online);
  }

  async function joinNode() {
    const url = ui.machineUrl.value.trim();
    const token = ui.machineToken.value.trim();
    const name = ui.machineName.value.trim();
    if (!url) {
      showToast(t('machines.urlFirst'), 'error');
      return;
    }
    ui.machineJoin.disabled = true;
    try {
      await api('/api/nodes/join', { method: 'POST', local: true, body: { name: name || undefined, url, token } });
      ui.machineName.value = '';
      ui.machineUrl.value = '';
      ui.machineToken.value = '';
      showToast(t('machines.added'), 'info');
      await loadNodes();
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      ui.machineJoin.disabled = false;
    }
  }

  async function removeNode(name) {
    try {
      await api(`/api/nodes/${encodeURIComponent(name)}`, { method: 'DELETE', local: true });
      delete store.nodeStatus[name];
      showToast(t('machines.removed', { name }), 'info');
      await loadNodes();
      renderMachines();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  function renderProcesses(processes) {
    const running = new Set(processes.map((process) => process.kind));
    ui.processesStart.replaceChildren();
    if (!running.has('dsh-ui')) {
      ui.processesStart.append(
        h(
          'div',
          { class: 'process-row' },
          h(
            'span',
            { class: 'process-row__body' },
            h('span', { class: 'process-row__name' }, 'dsh web'),
            h('span', { class: 'process-row__meta' }, 'not running · headless host for goals and models')
          ),
          h('button', { class: 'process-row__start', type: 'button', dataset: { startTarget: 'dsh-web' } }, 'Start')
        )
      );
    }
    ui.processesList.replaceChildren();
    if (processes.length === 0) {
      ui.processesList.append(h('li', { class: 'process-row__empty' }, 'No harness UIs running.'));
      return;
    }
    for (const process of processes) {
      const stop = h(
        'button',
        {
          class: 'process-row__stop',
          type: 'button',
          dataset: { stopPid: String(process.pid) },
          disabled: Boolean(process.protected),
          title: process.protected ? 'Unifia depends on this process' : `Stop ${process.name}`,
        },
        process.protected ? 'Protected' : 'Stop'
      );
      ui.processesList.append(
        h(
          'li',
          { class: 'process-row' },
          h(
            'span',
            { class: 'process-row__body' },
            h('span', { class: 'process-row__name' }, process.name),
            h('span', { class: 'process-row__meta' }, `${process.detail} · pid ${process.pid}`)
          ),
          h('span', { class: 'process-row__size' }, `${process.rssMb} MB`),
          stop
        )
      );
    }
  }

  async function stopProcess(pid) {
    try {
      const data = await api('/api/processes/stop', { method: 'POST', body: { pid } });
      const name = data?.stopped?.name || 'process';
      showToast(`${name} stopped`, 'info');
    } catch (error) {
      showToast(error.message, 'error');
    }
    loadProcesses();
  }

  // ---- Paging ----

  const DETAIL_PAGE = 300;

  function detailUrl(before) {
    let url = `/api/sessions/${encodeURIComponent(store.active.harness)}/${encodeURIComponent(store.active.id)}?limit=${DETAIL_PAGE}`;
    if (before) url += `&before=${encodeURIComponent(before)}`;
    return url;
  }

  function renderLoadEarlier() {
    ui.loadEarlier.hidden = !(store.active && store.paging.hasMore);
    ui.loadEarlier.disabled = store.paging.loading;
    ui.loadEarlier.textContent = store.paging.loading ? 'Loading…' : 'Load earlier messages';
  }

  async function loadEarlier() {
    if (!store.active || store.paging.loading || !store.paging.hasMore || !store.paging.nextBefore) return;
    const key = sessionKey(store.active);
    store.paging.loading = true;
    renderLoadEarlier();
    try {
      const data = await api(detailUrl(store.paging.nextBefore));
      if (!store.active || sessionKey(store.active) !== key) return;
      const older = Array.isArray(data.messages) ? data.messages : [];
      const seen = new Set(store.messages.map((message) => message.id));
      store.messages = [...older.filter((message) => !seen.has(message.id)), ...store.messages];
      store.paging.hasMore = Boolean(data.has_more);
      store.paging.nextBefore = data.nextBefore || null;
      const scroller = ui.chatScroll;
      const previousHeight = scroller.scrollHeight;
      const previousTop = scroller.scrollTop;
      const previousAutoScroll = store.autoScroll;
      store.autoScroll = false;
      renderMessages();
      store.autoScroll = previousAutoScroll;
      scroller.scrollTop = scroller.scrollHeight - previousHeight + previousTop;
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      store.paging.loading = false;
      renderLoadEarlier();
    }
  }

  // ---- Notifications ----

  function notificationsSupported() {
    return typeof window.Notification !== 'undefined';
  }

  function setNotifications(enabled) {
    store.notifications = enabled;
    try { localStorage.setItem('unifia.notifications', enabled ? '1' : '0'); } catch {}
    renderDock();
  }

  function toggleNotifications() {
    if (!notificationsSupported()) {
      showToast('This browser does not support notifications.', 'error');
      return;
    }
    if (Notification.permission === 'granted') {
      setNotifications(!store.notifications);
      return;
    }
    if (Notification.permission === 'denied') {
      showToast('Notifications are blocked for this site.', 'error');
      return;
    }
    Notification.requestPermission().then((permission) => setNotifications(permission === 'granted'));
  }

  function notifyTurnEnd(event) {
    if (!store.notifications || !document.hidden) return;
    if (!notificationsSupported() || Notification.permission !== 'granted') return;
    const session = findStoreSession(event.harness, event.sessionId, event.server) || store.active;
    const last = [...store.messages].reverse().find((message) => message.role === 'assistant');
    const snippet = last
      ? last.parts.filter((part) => part.type === 'text').map((part) => part.text).join(' ').slice(0, 120)
      : 'Turn finished';
    try {
      new Notification(session ? session.title : 'Unifia', { body: snippet, tag: `unifia-${event.sessionId}` });
    } catch {}
  }

  // ---- Message actions ----

  function messageText(message) {
    return message.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  }

  function messageActions(message) {
    if (message.parts.length === 0) return null;
    const actions = h('div', { class: 'message__actions' });
    const copy = h('button', { class: 'message__action', type: 'button' }, 'Copy');
    copy.addEventListener('click', () => {
      const text = messageText(message);
      if (text) copyText(text).then(() => showToast('Copied', 'info'));
    });
    actions.append(copy);
    if (message.role === 'user') {
      const retry = h('button', { class: 'message__action', type: 'button' }, 'Retry');
      retry.addEventListener('click', () => {
        const text = messageText(message);
        if (!text) return;
        ui.composerInput.value = text;
        autoGrow();
        renderComposer();
        sendMessage();
      });
      const edit = h('button', { class: 'message__action', type: 'button' }, 'Edit');
      edit.addEventListener('click', () => {
        ui.composerInput.value = messageText(message);
        autoGrow();
        renderComposer();
        ui.composerInput.focus();
      });
      actions.append(retry, edit);
    }
    return actions;
  }

  // ---- Dock ----

  function resetDock() {
    store.goal = { goal: null, live: false, detail: null };
    store.subagents = [];
    store.models = { current: null, default: null, models: [], live: false, detail: null };
    store.dock = emptyDock();
  }

  function emptyDock() {
    return { goal: false, subagents: false, effort: false, todos: false, context: false };
  }

  function toggleDock(name) {
    const open = !store.dock[name];
    store.dock = emptyDock();
    store.dock[name] = open;
    renderDock();
  }

  function closeDockPopovers() {
    if (!Object.values(store.dock).some(Boolean)) return;
    store.dock = emptyDock();
    renderDock();
  }

  function renderDock() {
    const active = Boolean(store.active);
    ui.dock.hidden = !active;
    ui.targetBar.hidden = active;
    if (!active) return;
    const goal = store.goal.goal;
    const live = store.goal.live;
    const runningSubagents = store.subagents.filter((s) => s.running).length;
    ui.goalToggle.hidden = !goal;
    ui.goalAdd.hidden = Boolean(goal) || !live;
    ui.goalDot.hidden = !goal;
    if (!goal) store.dock.goal = false;
    ui.goalPopover.hidden = !store.dock.goal;
    ui.goalToggle.setAttribute('aria-expanded', String(store.dock.goal));
    ui.subagentsToggle.hidden = runningSubagents === 0;
    ui.subagentsLabel.textContent = `${runningSubagents} subagent${runningSubagents === 1 ? '' : 's'}`;
    ui.subagentsToggle.classList.toggle('dock-pill--running', runningSubagents > 0);
    if (runningSubagents === 0) store.dock.subagents = false;
    ui.subagentsPopover.hidden = !store.dock.subagents;
    ui.subagentsToggle.setAttribute('aria-expanded', String(store.dock.subagents));
    renderTodos();
    ui.notifyToggle.hidden = !notificationsSupported();
    ui.notifyToggle.setAttribute('aria-pressed', String(store.notifications));
    ui.notifyToggle.classList.toggle('dock-pill--running', store.notifications);
    const current = store.models.current;
    ui.modelToggle.hidden = !current;
    ui.modelLabel.textContent = current ? current.name || current.id : 'Model';
    const efforts = current && Array.isArray(current.efforts) ? current.efforts : [];
    ui.effortToggle.hidden = efforts.length === 0;
    ui.effortLabel.textContent = (current && current.effort) || 'default';
    ui.effortPopover.hidden = !store.dock.effort;
    ui.effortToggle.setAttribute('aria-expanded', String(store.dock.effort));
    renderEffortList();
    const usage = activeUsage();
    ui.contextToggle.hidden = !usage;
    if (!usage) store.dock.context = false;
    ui.contextPopover.hidden = !store.dock.context;
    ui.contextToggle.setAttribute('aria-expanded', String(store.dock.context));
    renderContext();
    renderGoalContent();
    renderSubagents();
  }

  function renderEffortList() {
    const current = store.models.current;
    const efforts = current && Array.isArray(current.efforts) ? current.efforts : [];
    ui.effortList.replaceChildren();
    const options = [{ id: null, label: 'Default' }, ...efforts.map((id) => ({ id, label: id }))];
    for (const option of options) {
      const selected = (current?.effort || null) === option.id;
      ui.effortList.append(
        h(
          'button',
          {
            class: `effort-item${selected ? ' is-current' : ''}`,
            type: 'button',
            dataset: { effort: option.id || '' },
          },
          h('span', {}, option.label),
          selected ? h('span', { class: 'model-item__check', 'aria-hidden': 'true' }, '✓') : null
        )
      );
    }
  }

  async function selectEffort(effort) {
    const current = store.models.current;
    if (!current || !store.active) return;
    const body = { id: current.id, provider: current.provider };
    if (effort) {
      if (store.active.harness === 'opencode') body.variant = effort;
      else body.effort = effort;
    }
    try {
      await api(sessionEndpoint('model'), { method: 'POST', body });
      store.models.current = { ...current, effort: effort || undefined };
      store.dock.effort = false;
      renderDock();
      showToast(`Reasoning effort: ${effort || 'default'}`, 'info');
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  function openGoalDialog(mode) {
    if (!goalsSupported() || !store.goal.live) return;
    store.goalDialogMode = mode;
    ui.goalDialogTitle.textContent = mode === 'edit' ? 'Edit goal' : 'New goal';
    ui.goalObjectiveInput.value = mode === 'edit' ? store.goal.goal?.objective || '' : '';
    ui.goalRoundsInput.value = '';
    ui.goalRoundsField.hidden = mode === 'edit' || store.active.harness !== 'dsh';
    setGoalError('');
    if (!ui.goalDialog.open) ui.goalDialog.showModal();
    if (isFinePointer()) {
      window.setTimeout(() => ui.goalObjectiveInput.focus({ preventScroll: true }), 35);
    }
  }

  function closeGoalDialog() {
    if (ui.goalDialog.open) ui.goalDialog.close();
  }

  function setGoalError(message) {
    ui.goalError.textContent = message || '';
    ui.goalError.hidden = !message;
  }

  async function goalAction(action, payload = {}) {
    if (!goalsSupported()) return;
    try {
      const data = await api(goalEndpoint(), {
        method: 'POST',
        body: { action, ...payload },
      });
      store.goal = { goal: data?.goal || null, live: Boolean(data?.live), detail: store.goal.detail };
      if (!store.goal.goal) store.dock.goal = false;
      renderDock();
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  async function submitGoal(event) {
    event.preventDefault();
    const objective = ui.goalObjectiveInput.value.trim();
    if (!objective) {
      setGoalError('Write the objective first.');
      return;
    }
    const payload = { objective };
    if (store.goalDialogMode === 'create' && store.active.harness === 'dsh') {
      const rounds = Number(ui.goalRoundsInput.value);
      if (ui.goalRoundsInput.value.trim() && Number.isFinite(rounds) && rounds > 0) {
        payload.maxGoalRounds = Math.floor(rounds);
      }
    }
    ui.goalSave.disabled = true;
    setGoalError('');
    try {
      const data = await api(goalEndpoint(), {
        method: 'POST',
        body: { action: store.goalDialogMode, ...payload },
      });
      store.goal = { goal: data?.goal || null, live: Boolean(data?.live), detail: store.goal.detail };
      if (!store.goal.goal) store.dock.goal = false;
      renderDock();
      closeGoalDialog();
      showToast(store.goalDialogMode === 'edit' ? 'Goal updated' : 'Goal created', 'info');
    } catch (error) {
      setGoalError(error.message);
    } finally {
      ui.goalSave.disabled = false;
    }
  }

  async function sendMessage(event) {
    if (event) event.preventDefault();
    if (store.sending) return;
    const text = ui.composerInput.value.trim();
    const attachments = store.attachments.slice();
    const busy = isStreaming();
    // OpenCode accepts queued prompts while a turn runs; dsh does not.
    if (busy && !(store.active && store.active.harness === 'opencode')) return;
    if (!text && attachments.length === 0) return;

    const previousText = ui.composerInput.value;
    store.sending = true;
    renderComposer();

    try {
      if (!store.active) {
        const harness = ui.composerHarness.value;
        const project = ui.composerProject.value;
        if (!harness || !project) {
          showToast('Choose a harness and project first.', 'error');
          openNewSessionDialog();
          return;
        }
        if (!harnessAvailable(harness)) {
          showToast(`${HARNESS_LABEL[harness] || harness} is not available right now.`, 'error');
          return;
        }
        const created = await api('/api/sessions', { method: 'POST', body: { harness, project } });
        if (!created || !created.session) throw new Error('The session could not be created.');
        store.active = { ...created.session, server: store.server || 'local' };
        store.messages = [];
        store.messageLoading = false;
        store.messageError = null;
        store.autoScroll = true;
        upsertSession(created.session, { prepend: true });
        renderHeader();
        populateTargetSelects();
        renderMessages({ forceBottom: true });
        renderComposer();
        loadGoal();
      }

      const active = store.active;
      if (!active) return;
      const activeKey = sessionKey(active);
      if (attachments.length > 0 && active.harness !== 'opencode') {
        showToast('Image attachments are only supported for OpenCode sessions.', 'error');
        return;
      }
      const localMessage = {
        id: `local-${++local.seq}`,
        role: 'user',
        createdAt: Date.now(),
        parts: [
          ...attachments.map((attachment) => ({
            type: 'file',
            path: attachment.name,
            text: '',
            mime: attachment.mime,
            dataUri: attachment.dataUri,
          })),
          { type: 'text', text },
        ],
      };
      store.messages.push(localMessage);
      active.running = true;
      appendMessage(localMessage, { scroll: false });
      store.autoScroll = true;
      scrollChatToBottom();
      updateJumpPill();
      ui.composerInput.value = '';
      autoGrow();
      renderComposer();

      try {
        await api(
          `/api/sessions/${encodeURIComponent(active.harness)}/${encodeURIComponent(active.id)}/message`,
          {
            method: 'POST',
            body: {
              text,
              images: attachments
                .filter((attachment) => attachment.kind !== 'text')
                .map((attachment) => ({
                  name: attachment.name,
                  mime: attachment.mime,
                  data: attachment.data,
                })),
              files: attachments
                .filter((attachment) => attachment.kind === 'text')
                .map((attachment) => ({
                  name: attachment.name,
                  mime: attachment.mime,
                  data: attachment.data,
                })),
              agents: store.selectedMentions.agents.map((name) => ({ name })),
              skills: store.selectedMentions.skills.map((skill) => ({ id: skill.id, name: skill.name })),
              delivery: busy ? 'queue' : undefined,
            },
          }
        );
        if (attachments.length > 0) {
          const sent = new Set(attachments);
          store.attachments = store.attachments.filter((attachment) => !sent.has(attachment));
          renderAttachments();
        }
        store.selectedMentions = { agents: [], skills: [] };
        renderMentions();
        try {
          localStorage.removeItem(draftKey(active));
        } catch {}
      } catch (error) {
        if (store.active && sessionKey(store.active) === activeKey) {
          removeMessage(localMessage.id);
          store.active.running = false;
          if (!ui.composerInput.value) {
            ui.composerInput.value = previousText;
            autoGrow();
          }
          renderComposer();
        }
        throw error;
      }
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      store.sending = false;
      renderComposer();
    }
  }

  async function abortActive() {
    if (!store.active || store.aborting) return;
    const active = store.active;
    const key = sessionKey(active);
    store.aborting = true;
    renderComposer();
    try {
      await api(`/api/sessions/${encodeURIComponent(active.harness)}/${encodeURIComponent(active.id)}/abort`, {
        method: 'POST',
      });
      if (store.active && sessionKey(store.active) === key) {
        store.active.running = false;
        renderComposer();
      }
      showToast('Response stopped.');
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      store.aborting = false;
      renderComposer();
    }
  }

  // =========================================================================
  // 8. New session sheet
  // =========================================================================

  function openNewSessionDialog(prefill = {}) {
    if (ui.newSessionDialog.open) return;
    closeDrawer();
    populateNewSessionSelects(prefill);
    store.creatingNew = false;
    updateNewSessionCreateState();
    ui.newSessionDialog.showModal();
    if (isFinePointer()) {
      window.setTimeout(() => ui.newTitle.focus({ preventScroll: true }), 35);
    }
  }

  function closeNewSessionDialog() {
    if (store.creatingNew) return;
    if (ui.newSessionDialog.open) ui.newSessionDialog.close();
  }

  function setNewSessionError(message) {
    ui.newSessionError.textContent = message || '';
    ui.newSessionError.hidden = !message;
  }

  function updateNewSessionCreateState() {
    const harness = ui.newHarness.value;
    const project = ui.newProject.value;
    const valid = Boolean(harness && project && harnessAvailable(harness));
    ui.newSessionCreate.disabled = store.creatingNew || !valid;
    ui.newSessionCreate.textContent = store.creatingNew ? 'Creating…' : 'Create session';
    ui.newHarness.disabled = store.creatingNew;
    ui.newProject.disabled = store.creatingNew || !projectEntries().length;
    ui.newTitle.disabled = store.creatingNew;
    ui.newSessionClose.disabled = store.creatingNew;
    ui.newSessionCancel.disabled = store.creatingNew;
  }

  async function submitNewSession(event) {
    event.preventDefault();
    if (store.creatingNew) return;
    const harness = ui.newHarness.value;
    const project = ui.newProject.value;
    const title = ui.newTitle.value.trim();
    if (!harness || !project) {
      setNewSessionError('Choose a harness and a project.');
      return;
    }
    if (!harnessAvailable(harness)) {
      setNewSessionError(`${HARNESS_LABEL[harness] || harness} is not available right now.`);
      return;
    }
    setNewSessionError('');
    store.creatingNew = true;
    updateNewSessionCreateState();
    try {
      const body = { harness, project };
      if (title) body.title = title;
      const data = await api('/api/sessions', { method: 'POST', body });
      if (!data || !data.session) throw new Error('The session could not be created.');
      upsertSession(data.session, { prepend: true });
      ui.newSessionDialog.close();
      renderDrawer();
      await openSession(data.session, { focusComposer: true });
    } catch (error) {
      setNewSessionError(error.message);
    } finally {
      store.creatingNew = false;
      updateNewSessionCreateState();
    }
  }

  // =========================================================================
  // 9. Message rendering
  // =========================================================================

  function normalizeMessage(message) {
    if (!message || typeof message !== 'object') return null;
    if (!message.id) message.id = `msg-local-${++local.seq}`;
    else message.id = String(message.id);
    if (!ROLES.has(message.role)) message.role = 'assistant';
    if (!Array.isArray(message.parts)) message.parts = [];
    message.parts = message.parts.filter((part) => part && typeof part === 'object');
    return message;
  }

  function renderMessages({ forceBottom = false } = {}) {
    store.dom.messages.clear();
    store.dom.parts.clear();
    store.dom.tools.clear();
    closeBurst();
    ui.messages.replaceChildren();
    ui.messages.setAttribute('aria-busy', store.messageLoading ? 'true' : 'false');

    if (store.messageLoading) {
      renderMessageSkeletons();
    } else {
      for (const message of store.messages) {
        appendMessage(message, { animate: false });
      }
    }

    syncWorkingRow(isStreaming());
    if (forceBottom) store.autoScroll = true;
    renderEmptyState();
    if (store.autoScroll) scrollChatToBottom();
    updateJumpPill();
  }

  function renderMessageSkeletons() {
    for (let index = 0; index < 3; index += 1) {
      const user = index === 1;
      const block = h(
        'div',
        { class: `message-skeleton${user ? ' message-skeleton--user' : ''}`, 'aria-hidden': 'true' },
        user
          ? h('div', { class: 'skeleton message-skeleton__bubble' })
          : [
              h('div', { class: 'skeleton message-skeleton__line' }),
              h('div', { class: 'skeleton message-skeleton__line message-skeleton__line--mid' }),
              h('div', { class: 'skeleton message-skeleton__line message-skeleton__line--short' }),
            ]
      );
      ui.messages.append(block);
    }
  }

  function messageTime(message) {
    const ms = Number(message.createdAt);
    if (!ms) return null;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return null;
    const sameDay = date.toDateString() === new Date().toDateString();
    const label = sameDay
      ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : date.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    return h('time', { class: 'message__time', datetime: date.toISOString() }, label);
  }

  function appendMessage(message, { scroll = false, animate = true } = {}) {
    if (!normalizeMessage(message)) return null;
    if (store.dom.messages.has(message.id)) return store.dom.messages.get(message.id);
    if (message.role === 'user' || message.role === 'system') closeBurst();

    const article = h('article', {
      class: `message message--${message.role} message--empty${animate ? '' : ' message--static'}`,
    });
    article.dataset.messageId = message.id;
    const body = h('div', { class: 'message__body' });
    article.append(body);
    ui.messages.append(article);

    const timeEl = messageTime(message);
    if (timeEl) body.append(timeEl);
    const record = { article, body, parts: new Map(), pending: null };
    store.dom.messages.set(message.id, record);

    if (message.role === 'assistant' && message.parts.length === 0) addPending(record);
    for (const part of message.parts) appendPart(message, part);
    const actions = messageActions(message);
    if (actions) body.append(actions);
    renderEmptyState();
    if (scroll) afterMessageChange();
    return record;
  }

  function addPending(record) {
    if (record.pending) return;
    const pending = h(
      'span',
      { class: 'message__pending', 'aria-label': 'Waiting for response' },
      h('span', { 'aria-hidden': 'true' }),
      h('span', { 'aria-hidden': 'true' }),
      h('span', { 'aria-hidden': 'true' })
    );
    record.pending = pending;
    record.body.append(pending);
    revealMessage(record);
  }

  function removePending(message) {
    const record = store.dom.messages.get(message.id);
    if (!record || !record.pending) return;
    record.pending.remove();
    record.pending = null;
    if (record.body.childElementCount === 0) record.article.classList.add('message--empty');
  }

  /// Un-hide a message and keep it below any activity blocks already shown.
  function revealMessage(record) {
    record.article.classList.remove('message--empty');
    if (ui.messages.lastElementChild !== record.article) ui.messages.append(record.article);
  }

  function closeBurst() {
    store.burst.reasoning = null;
    store.burst.tool = null;
  }

  function latestLine(text) {
    const lines = String(text || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.length ? lines[lines.length - 1] : '';
  }

  function ensureReasoningRun() {
    if (store.burst.reasoning) return store.burst.reasoning;
    const labelEl = h('span', { class: 'reasoning-run__label' }, 'Thinking');
    const countEl = h('span', { class: 'reasoning-run__count', hidden: true });
    const previewEl = h('span', { class: 'reasoning-run__preview' });
    const summaryEl = h('summary', { class: 'reasoning-run__summary' }, labelEl, countEl, previewEl);
    const body = h('div', { class: 'reasoning-run__body' });
    const element = h('details', { class: 'reasoning-run' }, summaryEl, body);
    ui.messages.append(element);
    const run = { type: 'reasoning', element, body, countEl, previewEl, count: 0 };
    store.burst.reasoning = run;
    return run;
  }

  function ensureToolRun() {
    if (store.burst.tool) return store.burst.tool;
    const run = {
      type: 'tool',
      group: null,
      tools: [],
    };
    store.burst.tool = run;
    return run;
  }

  function renderStatusPill(pillEl, status) {
    pillEl.className = `pill pill--${status}`;
    pillEl.replaceChildren();
    if (status === 'running') {
      pillEl.append(h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Running');
    } else if (status === 'error') {
      pillEl.append(h('span', { 'aria-hidden': 'true' }, '!'), 'Error');
    } else {
      pillEl.append(h('span', { 'aria-hidden': 'true' }, '✓'), 'Done');
    }
  }

  function toolStatus(record) {
    return normalizeToolStatus(record.part ? record.part.status : 'completed');
  }

  function updateToolRun(run) {
    if (!run || !run.group) return;
    const count = run.tools.length;
    const last = run.tools[count - 1];
    const part = last.part || {};
    const statuses = run.tools.map(toolStatus);
    const running = statuses.includes('running');
    const failed = statuses.includes('error');
    run.group.labelEl.textContent = `${count} tool calls`;
    const hint = toolSummary(part);
    const line = `${part.name || 'tool'}${hint ? ' · ' + hint : ''}`;
    run.group.hintEl.textContent = line;
    run.group.hintEl.title = line;
    renderStatusPill(run.group.pillEl, running ? 'running' : failed ? 'error' : 'completed');
  }

  function addToolToRun(run, record) {
    run.tools.push(record);
    record.run = run;
    if (run.tools.length === 1) {
      ui.messages.append(record.element);
      return;
    }
    if (!run.group) {
      const labelEl = h('span', { class: 'tool-group__label' });
      const hintEl = h('span', { class: 'tool-group__hint' });
      const pillEl = h('span', { class: 'pill' });
      const bodyEl = h('div', { class: 'tool-group__body' });
      const element = h(
        'details',
        { class: 'tool-group' },
        h('summary', { class: 'tool-group__summary' }, labelEl, hintEl, pillEl),
        bodyEl
      );
      const first = run.tools[0].element;
      first.before(element);
      bodyEl.append(first);
      run.group = { element, labelEl, hintEl, pillEl, bodyEl };
    }
    run.group.bodyEl.append(record.element);
    updateToolRun(run);
  }

  function appendPart(message, part) {
    const record = store.dom.messages.get(message.id);
    if (!record || !part) return null;
    if (!part.__key) part.__key = `part-${++store.partKey}`;

    let element = null;
    let extra = null;
    if (part.type === 'text') {
      closeBurst();
      element = h('div', { class: 'md' });
      if (part._streaming) {
        element.classList.add('md--streaming');
        element.textContent = part.text || '';
      } else {
        renderMarkdownInto(element, part.text || '');
      }
      record.body.append(element);
      revealMessage(record);
    } else if (part.type === 'reasoning') {
      const run = ensureReasoningRun();
      const text = h('div', { class: 'reasoning-run__segment' }, part.text || '');
      run.body.append(text);
      run.count += 1;
      run.countEl.hidden = run.count <= 1;
      run.countEl.textContent = String(run.count);
      run.previewEl.textContent = latestLine(part.text || '');
      element = run.element;
      extra = { textEl: text, previewEl: run.previewEl };
    } else if (part.type === 'tool') {
      if (!part.callId) part.callId = `call-${part.__key}`;
      const toolRecord = createToolElement(part);
      toolRecord.part = part;
      addToolToRun(ensureToolRun(), toolRecord);
      element = toolRecord.element;
      extra = toolRecord;
      store.dom.tools.set(toolDomKey(message.id, part.callId), toolRecord);
    } else if (part.type === 'file') {
      closeBurst();
      element = createFileElement(part);
      record.body.append(element);
      revealMessage(record);
    } else if (typeof part.text === 'string') {
      closeBurst();
      element = h('div', { class: 'md' });
      renderMarkdownInto(element, part.text);
      record.body.append(element);
      revealMessage(record);
    }

    if (!element) return null;
    removePending(message);
    const partRecord = { part, element, type: part.type, ...(extra || {}) };
    record.parts.set(part.__key, partRecord);
    store.dom.parts.set(part.__key, partRecord);
    return partRecord;
  }

  function createToolElement(part) {
    const icon = h('span', { class: 'tool__icon', 'aria-hidden': 'true' });
    const name = h('span', { class: 'tool__name' });
    const hint = h('span', { class: 'tool__hint' });
    const pill = h('span', { class: 'pill' });
    const summary = h('summary', { class: 'tool__summary' }, icon, name, hint, pill);
    const inputPre = h('pre', { class: 'tool__pre' });
    const inputSection = h(
      'div',
      { class: 'tool__section' },
      h('div', { class: 'tool__label' }, 'Input'),
      inputPre
    );
    const outputPre = h('pre', { class: 'tool__pre' });
    const outputSection = h(
      'div',
      { class: 'tool__section tool__output' },
      h('div', { class: 'tool__label' }, 'Output'),
      outputPre
    );
    const metaPre = h('pre', { class: 'tool__pre' });
    const metaSection = h(
      'div',
      { class: 'tool__section' },
      h('div', { class: 'tool__label' }, 'Metadata'),
      metaPre
    );
    const filesEl = h('div', { class: 'tool__files' });
    const filesSection = h('div', { class: 'tool__section' }, filesEl);
    const body = h('div', { class: 'tool__body' }, inputSection, outputSection, filesSection, metaSection);
    const element = h('details', { class: 'tool' }, summary, body);
    const record = {
      element,
      nameEl: name,
      hintEl: hint,
      pillEl: pill,
      inputPre,
      outputSection,
      outputPre,
      filesSection,
      filesEl,
      metaSection,
      metaPre,
    };
    updateToolElement(record, part);
    return record;
  }

  function normalizeToolStatus(status) {
    if (status === 'running' || status === 'error') return status;
    return 'completed';
  }

  function updateToolElement(record, part) {
    record.part = part;
    const status = normalizeToolStatus(part.status);
    record.element.classList.toggle('tool--error', status === 'error');
    record.element.dataset.status = status;
    record.nameEl.textContent = part.name || 'tool';
    const summary = toolSummary(part);
    record.hintEl.textContent = summary;
    record.hintEl.title = summary;

    renderStatusPill(record.pillEl, status);

    record.inputPre.textContent = pretty(part.input === undefined ? {} : part.input);

    const output = part.output === null || part.output === undefined ? '' : String(part.output);
    record.outputSection.hidden = status === 'running' && !output;
    record.outputPre.textContent = output || (status === 'running' ? '' : 'No output');

    const hasMeta =
      part.metadata !== null &&
      part.metadata !== undefined &&
      (typeof part.metadata !== 'object' || Object.keys(part.metadata).length > 0);
    record.metaSection.hidden = !hasMeta;
    if (hasMeta) record.metaPre.textContent = pretty(part.metadata);
    const files = Array.isArray(part.files) ? part.files : [];
    record.filesSection.hidden = files.length === 0;
    record.filesEl.replaceChildren(
      ...files.map((file) =>
        createFileElement({ type: 'file', path: file.path, text: '', mime: file.mime, dataUri: file.dataUri })
      )
    );
    updateToolRun(record.run);
  }

  function createFileElement(part) {
    const path = part.path || 'file';
    const mime = part.mime || '';
    if (part.dataUri && (mime.startsWith('image/') || part.dataUri.startsWith('data:image/'))) {
      return h(
        'figure',
        { class: 'message-image-wrap' },
        h('img', { class: 'message-image', src: part.dataUri, alt: path, loading: 'lazy' }),
        h('figcaption', {}, path)
      );
    }
    const icon = h('span', { class: 'file-part__icon', 'aria-hidden': 'true' });
    const summary = h('summary', {}, icon, h('span', { class: 'file-part__path' }, path));
    const code = h('code');
    code.append(highlightCode(part.text || '', langFromPath(path)));
    const pre = h('pre', { class: 'file-part__pre' }, code);
    return h('details', { class: 'file-part' }, summary, pre);
  }

  function updateTextPartDom(message, part) {
    const record = store.dom.parts.get(part.__key);
    if (!record) return;
    if (part.type === 'text') {
      record.element.classList.remove('md--streaming');
      renderMarkdownInto(record.element, part.text || '');
    } else if (part.type === 'reasoning' && record.textEl) {
      record.textEl.textContent = part.text || '';
      if (record.previewEl) record.previewEl.textContent = latestLine(part.text || '');
    }
  }

  function afterMessageChange({ force = false } = {}) {
    if (force) store.autoScroll = true;
    if (store.autoScroll) scrollChatToBottom();
    updateJumpPill();
  }

  function isNearBottom() {
    const element = ui.chatScroll;
    return element.scrollHeight - element.scrollTop - element.clientHeight < 130;
  }

  function scrollChatToBottom() {
    const element = ui.chatScroll;
    element.scrollTop = element.scrollHeight;
  }

  function updateJumpPill() {
    ui.jumpLatest.hidden = store.autoScroll || store.messages.length === 0 || !store.active;
  }

  function hasRunningTools(message) {
    return message.parts.some((part) => part.type === 'tool' && normalizeToolStatus(part.status) === 'running');
  }

  function removeMessage(messageId) {
    const record = store.dom.messages.get(messageId);
    if (record) {
      record.article.remove();
      for (const partRecord of record.parts.values()) {
        store.dom.parts.delete(partRecord.part.__key);
        if (partRecord.part.type === 'tool') {
          store.dom.tools.delete(toolDomKey(messageId, partRecord.part.callId));
        }
      }
      store.dom.messages.delete(messageId);
    }
    const index = store.messages.findIndex((message) => message.id === messageId);
    if (index >= 0) store.messages.splice(index, 1);
    renderEmptyState();
    updateJumpPill();
  }

  // =========================================================================
  // 10. Markdown, inline formatting and code highlighting
  // =========================================================================

  function renderMarkdownInto(container, source) {
    container.replaceChildren(markdownFragment(source));
  }

  function markdownFragment(source) {
    const fragment = document.createDocumentFragment();
    const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
    let index = 0;

    while (index < lines.length) {
      const line = lines[index];
      if (/^\s*$/.test(line)) {
        index += 1;
        continue;
      }

      const fence = line.match(/^\s{0,3}(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+.-]*)/);
      if (fence) {
        const marker = fence[1][0];
        const minimum = fence[1].length;
        const language = (fence[2] || '').toLowerCase();
        const close = new RegExp(`^\\s{0,3}${escapeRegExp(marker)}{${minimum},}\\s*$`);
        const code = [];
        index += 1;
        while (index < lines.length && !close.test(lines[index])) {
          code.push(lines[index]);
          index += 1;
        }
        if (index < lines.length) index += 1;
        fragment.append(createCodeBlock(code.join('\n'), language));
        continue;
      }

      const heading = line.match(/^(#{1,6})\s+(.*?)\s*$/);
      if (heading) {
        const level = heading[1].length;
        const element = h(`h${level}`);
        element.append(renderInline(heading[2].replace(/\s+#+\s*$/, '')));
        fragment.append(element);
        index += 1;
        continue;
      }

      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        fragment.append(h('hr'));
        index += 1;
        continue;
      }

      if (/^\s{0,3}>/.test(line)) {
        const quote = [];
        while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
          quote.push(lines[index].replace(/^\s{0,3}>\s?/, ''));
          index += 1;
        }
        const block = h('blockquote');
        block.append(markdownFragment(quote.join('\n')));
        fragment.append(block);
        continue;
      }

      const listMatch = line.match(/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+(.*)$/);
      if (listMatch) {
        const ordered = /\d/.test(listMatch[2]);
        const list = h(ordered ? 'ol' : 'ul');
        while (index < lines.length) {
          const match = lines[index].match(/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+(.*)$/);
          if (!match || /\d/.test(match[2]) !== ordered) break;
          let itemText = match[3];
          index += 1;
          while (index < lines.length) {
            if (/^\s*$/.test(lines[index])) {
              let next = index;
              while (next < lines.length && /^\s*$/.test(lines[next])) next += 1;
              const nextMatch = next < lines.length ? lines[next].match(/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+/) : null;
              if (nextMatch && /\d/.test(nextMatch[2]) === ordered) index = next;
              break;
            }
            const continuation = lines[index].match(/^\s{2,}(.*)$/);
            const nestedList = lines[index].match(/^\s{0,3}([-+*]|\d{1,9}[.)])\s+/);
            if (continuation && !nestedList) {
              itemText += `\n${continuation[1]}`;
              index += 1;
            } else {
              break;
            }
          }
          const item = h('li');
          item.append(renderInline(itemText));
          list.append(item);
          if (index < lines.length && /^\s*$/.test(lines[index])) {
            let next = index;
            while (next < lines.length && /^\s*$/.test(lines[next])) next += 1;
            const nextMatch = next < lines.length ? lines[next].match(/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+/) : null;
            if (nextMatch && /\d/.test(nextMatch[2]) === ordered) index = next;
            else break;
          }
        }
        fragment.append(list);
        continue;
      }

      if (line.includes('|') && index + 1 < lines.length && isTableDelimiter(lines[index + 1])) {
        const header = splitTableRow(line);
        const alignments = splitTableRow(lines[index + 1]).map((cell) => {
          const left = cell.startsWith(':');
          const right = cell.endsWith(':');
          return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
        });
        index += 2;
        const table = h('table');
        const thead = h('thead');
        const headRow = h('tr');
        header.forEach((cell, cellIndex) => {
          const th = h('th');
          if (alignments[cellIndex]) th.setAttribute('data-align', alignments[cellIndex]);
          th.append(renderInline(cell));
          headRow.append(th);
        });
        thead.append(headRow);
        const tbody = h('tbody');
        while (index < lines.length && lines[index].includes('|') && !/^\s*$/.test(lines[index])) {
          const cells = splitTableRow(lines[index]);
          const row = h('tr');
          for (let cellIndex = 0; cellIndex < Math.max(header.length, cells.length); cellIndex += 1) {
            const td = h('td');
            if (alignments[cellIndex]) td.setAttribute('data-align', alignments[cellIndex]);
            td.append(renderInline(cells[cellIndex] || ''));
            row.append(td);
          }
          tbody.append(row);
          index += 1;
        }
        table.append(thead, tbody);
        const label = (table.querySelector('th')?.textContent || '').trim() || 'Table';
        fragment.append(
          h('div', { class: 'md-table', tabindex: '0', role: 'region', 'aria-label': label }, table)
        );
        continue;
      }

      const paragraph = [];
      while (index < lines.length && !startsBlock(lines, index)) {
        paragraph.push(lines[index]);
        index += 1;
      }
      if (paragraph.length) {
        const element = h('p');
        element.append(renderInline(paragraph.join('\n')));
        fragment.append(element);
      } else {
        index += 1;
      }
    }
    return fragment;
  }

  function startsBlock(lines, index) {
    const line = lines[index];
    if (!line || /^\s*$/.test(line)) return true;
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) return true;
    if (/^(#{1,6})\s+/.test(line)) return true;
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
    if (/^\s{0,3}>/.test(line)) return true;
    if (/^(\s{0,3})([-+*]|\d{1,9}[.)])\s+/.test(line)) return true;
    if (line.includes('|') && index + 1 < lines.length && isTableDelimiter(lines[index + 1])) return true;
    return false;
  }

  function splitTableRow(line) {
    let value = String(line).trim();
    if (value.startsWith('|')) value = value.slice(1);
    if (value.endsWith('|')) value = value.slice(0, -1);
    return value.split('|').map((cell) => cell.trim());
  }

  function isTableDelimiter(line) {
    const cells = splitTableRow(line);
    return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function renderInline(source) {
    const fragment = document.createDocumentFragment();
    const text = String(source ?? '');
    let buffer = '';
    let index = 0;

    const flush = () => {
      if (!buffer) return;
      fragment.append(document.createTextNode(buffer));
      buffer = '';
    };

    while (index < text.length) {
      const char = text[index];

      if (char === '\\' && index + 1 < text.length && /[\\`*_{}[\]()#+\-.!]/.test(text[index + 1])) {
        buffer += text[index + 1];
        index += 2;
        continue;
      }

      if (char === '`') {
        let run = 1;
        while (text[index + run] === '`') run += 1;
        const close = text.indexOf('`'.repeat(run), index + run);
        if (close !== -1) {
          flush();
          const code = text.slice(index + run, close).replace(/\n/g, ' ');
          fragment.append(h('code', {}, code));
          index = close + run;
          continue;
        }
      }

      if (text.startsWith('**', index) || text.startsWith('__', index)) {
        const delimiter = text.slice(index, index + 2);
        const close = text.indexOf(delimiter, index + 2);
        if (close > index + 2) {
          flush();
          const strong = h('strong');
          strong.append(renderInline(text.slice(index + 2, close)));
          fragment.append(strong);
          index = close + 2;
          continue;
        }
      }

      if (char === '*' || char === '_') {
        const previousIsWord = index > 0 && /[A-Za-z0-9]/.test(text[index - 1]);
        if (char === '_' && previousIsWord) {
          buffer += char;
          index += 1;
          continue;
        }
        const close = text.indexOf(char, index + 1);
        const nextChar = close !== -1 ? text[close + 1] : '';
        const canClose =
          close > index + 1 &&
          !/\s/.test(text[index + 1]) &&
          !/\s/.test(text[close - 1]) &&
          !(char === '_' && /[A-Za-z0-9]/.test(nextChar || ''));
        if (canClose) {
          flush();
          const emphasis = h('em');
          emphasis.append(renderInline(text.slice(index + 1, close)));
          fragment.append(emphasis);
          index = close + 1;
          continue;
        }
      }

      if (char === '[') {
        const closeBracket = text.indexOf(']', index + 1);
        if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
          const closeParen = text.indexOf(')', closeBracket + 2);
          if (closeParen !== -1) {
            flush();
            const label = text.slice(index + 1, closeBracket);
            const rawHref = text.slice(closeBracket + 2, closeParen);
            const href = safeHref(rawHref);
            if (href) {
              const anchor = h('a', { href, target: '_blank', rel: 'noopener noreferrer' });
              anchor.append(renderInline(label));
              fragment.append(anchor);
            } else {
              fragment.append(renderInline(label));
            }
            index = closeParen + 1;
            continue;
          }
        }
      }

      if (char === '\n') {
        flush();
        fragment.append(h('br'));
        index += 1;
        continue;
      }

      buffer += char;
      index += 1;
    }
    flush();
    return fragment;
  }

  function safeHref(raw) {
    const value = String(raw ?? '').trim();
    if (!value) return null;
    try {
      const url = new URL(value, window.location.href);
      if (/^https?:$/.test(url.protocol) || url.protocol === 'mailto:' || url.protocol === 'tel:') {
        return url.href;
      }
      return null;
    } catch {
      return null;
    }
  }

  function createCodeBlock(code, language) {
    const normalized = normalizeLang(language);
    const label = language || (normalized ? normalized : 'text');
    const languageEl = h('span', { class: 'code-block__lang' }, label);
    const copy = h('button', { class: 'code-block__copy', type: 'button', 'aria-label': 'Copy code' }, 'Copy');
    copy.addEventListener('click', async () => {
      const ok = await copyText(code);
      copy.textContent = ok ? 'Copied' : 'Failed';
      copy.setAttribute('aria-label', ok ? 'Code copied' : 'Copy failed');
      window.setTimeout(() => {
        copy.textContent = 'Copy';
        copy.setAttribute('aria-label', 'Copy code');
      }, 1600);
    });
    const head = h('div', { class: 'code-block__head' }, languageEl, copy);
    const codeEl = h('code');
    codeEl.append(highlightCode(code, normalized));
    const pre = h(
      'pre',
      { class: 'code-block__pre', tabindex: '0', role: 'region', 'aria-label': `${language || 'Code'} snippet` },
      codeEl
    );
    return h('div', { class: 'code-block' }, head, pre);
  }

  const LANGUAGE_ALIASES = {
    rust: 'rust',
    rs: 'rust',
    js: 'js',
    javascript: 'js',
    jsx: 'js',
    ts: 'js',
    tsx: 'js',
    typescript: 'js',
    mjs: 'js',
    cjs: 'js',
    json: 'json',
    jsonc: 'json',
    sh: 'sh',
    bash: 'sh',
    shell: 'sh',
    zsh: 'sh',
    fish: 'sh',
    yaml: 'yaml',
    yml: 'yaml',
  };

  const EXTENSION_LANGUAGE = {
    rs: 'rust',
    js: 'js',
    mjs: 'js',
    cjs: 'js',
    jsx: 'js',
    ts: 'js',
    tsx: 'js',
    json: 'json',
    sh: 'sh',
    bash: 'sh',
    zsh: 'sh',
    yml: 'yaml',
    yaml: 'yaml',
  };

  const KEYWORDS = {
    rust: new Set(
      'fn let mut pub use mod struct enum impl trait for while loop if else match return async await move ref self Self where const static unsafe crate super dyn break continue in as type union'.split(
        ' '
      )
    ),
    js: new Set(
      'const let var function return if else for while do switch case break continue class extends new this typeof instanceof in of await async try catch finally throw import from export default delete void yield static get set'.split(
        ' '
      )
    ),
    sh: new Set(
      'if then else elif fi for while do done case esac function return export local echo cd ls cat grep sed awk curl git npm node cargo source unset'.split(
        ' '
      )
    ),
    yaml: new Set([]),
    json: new Set([]),
  };

  const BOOLEAN_WORDS = new Set(['true', 'false', 'null', 'undefined', 'yes', 'no', 'on', 'off']);

  const LANGUAGE_CONFIG = {
    rust: { line: '//', block: ['/*', '*/'], strings: ['"', "'"], keywords: KEYWORDS.rust },
    js: { line: '//', block: ['/*', '*/'], strings: ['"', "'", '`'], keywords: KEYWORDS.js },
    json: { line: '//', block: null, strings: ['"'], keywords: KEYWORDS.json },
    sh: { line: '#', block: null, strings: ['"', "'"], keywords: KEYWORDS.sh },
    yaml: { line: '#', block: null, strings: ['"', "'"], keywords: KEYWORDS.yaml },
  };

  function normalizeLang(language) {
    const value = String(language || '').toLowerCase();
    return LANGUAGE_ALIASES[value] || null;
  }

  function langFromPath(path) {
    const match = String(path || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    return match ? EXTENSION_LANGUAGE[match[1]] || null : null;
  }

  function highlightCode(code, language) {
    const config = LANGUAGE_CONFIG[language];
    const fragment = document.createDocumentFragment();
    if (!config) {
      fragment.append(document.createTextNode(code));
      return fragment;
    }

    let index = 0;
    let buffer = '';
    const flush = () => {
      if (!buffer) return;
      fragment.append(document.createTextNode(buffer));
      buffer = '';
    };
    const push = (className, value) => {
      flush();
      fragment.append(h('span', { class: className }, value));
    };

    while (index < code.length) {
      const char = code[index];
      const rest = code.slice(index);

      if (config.line) {
        const hashComment = config.line === '#' && (index === 0 || /\s/.test(code[index - 1]));
        if (rest.startsWith(config.line) && (config.line !== '#' || hashComment)) {
          let end = code.indexOf('\n', index);
          if (end === -1) end = code.length;
          push('tok-com', code.slice(index, end));
          index = end;
          continue;
        }
      }

      if (config.block && rest.startsWith(config.block[0])) {
        let end = code.indexOf(config.block[1], index + config.block[0].length);
        end = end === -1 ? code.length : end + config.block[1].length;
        push('tok-com', code.slice(index, end));
        index = end;
        continue;
      }

      if (config.strings.includes(char)) {
        let end = index + 1;
        while (end < code.length) {
          if (code[end] === '\\') {
            end += 2;
            continue;
          }
          if (code[end] === char) {
            end += 1;
            break;
          }
          end += 1;
        }
        push('tok-str', code.slice(index, end));
        index = end;
        continue;
      }

      if (/[0-9]/.test(char) && (index === 0 || !/[A-Za-z0-9_$]/.test(code[index - 1]))) {
        let end = index + 1;
        while (end < code.length && /[0-9a-fA-FxXoObB._]/.test(code[end])) end += 1;
        push('tok-num', code.slice(index, end));
        index = end;
        continue;
      }

      if (/[A-Za-z_$]/.test(char)) {
        let end = index + 1;
        while (end < code.length && /[A-Za-z0-9_$]/.test(code[end])) end += 1;
        const word = code.slice(index, end);
        if (config.keywords.has(word)) push('tok-key', word);
        else if (BOOLEAN_WORDS.has(word)) push('tok-bool', word);
        else buffer += word;
        index = end;
        continue;
      }

      buffer += char;
      index += 1;
    }
    flush();
    return fragment;
  }

  // =========================================================================
  // 11. Server-sent events
  // =========================================================================

  function setConnection(state) {
    store.connection = state;
    const labels = {
      connected: { text: 'Live', aria: 'Connected' },
      connecting: { text: 'Connecting', aria: 'Connecting' },
      reconnecting: { text: 'Retry', aria: 'Reconnecting' },
      offline: { text: 'Offline', aria: 'Offline' },
    };
    const info = labels[state] || labels.connecting;
    ui.connection.dataset.state = state;
    ui.connectionLabel.textContent = info.text;
    ui.connection.setAttribute('aria-label', `Connection: ${info.aria}`);
    ui.connection.title = `Connection: ${info.aria}`;
  }

  function connectEvents() {
    if (store.stream.retryTimer) {
      clearTimeout(store.stream.retryTimer);
      store.stream.retryTimer = null;
    }
    if (!('EventSource' in window)) {
      setConnection('offline');
      return;
    }
    if (!navigator.onLine) {
      setConnection('offline');
      return;
    }
    if (store.stream.source) {
      try {
        store.stream.source.close();
      } catch {
        // Ignore a stale source.
      }
      store.stream.source = null;
    }

    setConnection(store.stream.everConnected ? 'reconnecting' : 'connecting');
    const source = new EventSource(`${apiBase('local')}/api/events`);
    store.stream.source = source;

    source.onopen = () => {
      if (store.stream.source !== source) return;
      store.stream.attempt = 0;
      store.stream.everConnected = true;
      setConnection('connected');
      if (store.stream.needsResync) {
        store.stream.needsResync = false;
        scheduleResync();
      }
    };

    source.onmessage = (event) => {
      if (store.stream.source !== source) return;
      handleSseData(event.data, 'local');
    };

    source.onerror = () => {
      if (store.stream.source !== source) return;
      try {
        source.close();
      } catch {
        // Ignore.
      }
      store.stream.source = null;
      store.stream.needsResync = true;
      setConnection(navigator.onLine ? 'reconnecting' : 'offline');
      scheduleReconnect();
    };

    syncNodeEvents();
  }

  /// One background event stream per node so their sessions update live too.
  function syncNodeEvents() {
    if (!('EventSource' in window) || !navigator.onLine) return;
    const wanted = new Set(store.nodes.map((node) => node.name));
    for (const [name, source] of store.stream.nodes) {
      if (wanted.has(name)) continue;
      try {
        source.close();
      } catch {
        // Ignore a stale source.
      }
      store.stream.nodes.delete(name);
    }
    for (const name of wanted) {
      if (store.stream.nodes.has(name)) continue;
      const source = new EventSource(`${apiBase(name)}/api/events`);
      source.onmessage = (event) => handleSseData(event.data, name);
      source.onerror = () => {};
      store.stream.nodes.set(name, source);
    }
  }

  function scheduleReconnect() {
    if (store.stream.retryTimer) return;
    if (!navigator.onLine) {
      setConnection('offline');
      return;
    }
    const attempt = store.stream.attempt;
    store.stream.attempt = Math.min(store.stream.attempt + 1, 6);
    const delay = Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 350);
    store.stream.retryTimer = window.setTimeout(() => {
      store.stream.retryTimer = null;
      connectEvents();
    }, delay);
  }

  function reconnectNow() {
    if (store.stream.retryTimer) {
      clearTimeout(store.stream.retryTimer);
      store.stream.retryTimer = null;
    }
    store.stream.attempt = 0;
    if (store.stream.source) {
      try {
        store.stream.source.close();
      } catch {
        // Ignore.
      }
      store.stream.source = null;
    }
    connectEvents();
  }

  function scheduleResync() {
    if (!store.active || store.messageLoading) return;
    if (store.stream.resyncTimer) clearTimeout(store.stream.resyncTimer);
    store.stream.resyncTimer = window.setTimeout(() => {
      store.stream.resyncTimer = null;
      if (store.messageLoading) return;
      loadActiveDetail({ quiet: true });
    }, 180);
  }

  function isActiveEvent(event) {
    return Boolean(
      store.active &&
        event &&
        (event.server || 'local') === (store.active.server || 'local') &&
        event.harness === store.active.harness &&
        String(event.sessionId) === String(store.active.id)
    );
  }

  function handleSseData(raw, server = 'local') {
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if (!event || typeof event !== 'object') return;
    event.server = server;

    switch (event.type) {
      case 'hello':
        if (store.connection !== 'connected') setConnection('connected');
        break;
      case 'session.created':
        handleSessionCreated(event);
        break;
      case 'session.status':
        handleSessionStatus(event);
        break;
      case 'permission.asked':
        handlePermissionAsked(event);
        break;
      case 'usage':
        noteUsage(event);
        break;
      case 'form.asked':
        if (isActiveEvent(event) && event.form && !store.forms.some((form) => form.id === event.form.id)) {
          store.forms.push(event.form);
          renderForms();
        }
        break;
      case 'form.resolved':
        store.forms = store.forms.filter((form) => form.id !== event.formId);
        if (isActiveEvent(event)) renderForms();
        break;
      case 'message.started':
        if (isActiveEvent(event)) {
          ensureActiveMessage(event.messageId, event.role || 'assistant');
          if (store.active) store.active.running = true;
          renderComposer();
        }
        break;
      case 'message.delta':
        if (isActiveEvent(event)) handleMessageDelta(event);
        break;
      case 'message.completed':
        if (isActiveEvent(event)) handleMessageCompleted(event);
        break;
      case 'tool.started':
        if (isActiveEvent(event)) handleToolStarted(event);
        break;
      case 'tool.finished':
        if (isActiveEvent(event)) handleToolFinished(event);
        break;
      case 'session.updated':
        handleSessionUpdated(event);
        break;
      case 'node.changed':
        // A push from that machine also proves it is online right now.
        if (event.server && event.server !== 'local') {
          store.nodeStatus[event.server] = { online: true, at: Date.now() };
        }
        scheduleSessionsRefresh();
        break;
      case 'error':
        handleStreamError(event);
        break;
      default:
        break;
    }
  }

  function handleSessionStatus(event) {
    const running = event.status === 'running';
    const session = findStoreSession(event.harness, event.sessionId, event.server);
    if (session) {
      session.running = running;
      patchSessionItem(session);
    }
    if (isActiveEvent(event) && store.active) {
      store.active.running = running;
      if (event.status === 'error' && event.detail) showToast(String(event.detail), 'error');
      renderComposer();
    }
    if (!running) {
      if (isActiveEvent(event)) {
        notifyTurnEnd(event);
        resetRate();
      }
      // Titles and timestamps change server-side while a turn runs.
      if (sessionsRefreshTimer) clearTimeout(sessionsRefreshTimer);
      sessionsRefreshTimer = window.setTimeout(() => {
        sessionsRefreshTimer = null;
        loadSessions();
      }, 700);
    }
    const touchesActive =
      isActiveEvent(event) ||
      store.subagents.some((sub) => String(sub.id) === String(event.sessionId));
    if (touchesActive) {
      // Goal rounds and subagents advance server-side; refresh the dock when
      // a turn ends or a child agent reports progress.
      if (goalRefreshTimer) clearTimeout(goalRefreshTimer);
      goalRefreshTimer = window.setTimeout(() => {
        goalRefreshTimer = null;
        loadGoal();
        loadSubagents();
      }, 700);
    }
  }

  function handleSessionCreated(event) {
    // dsh creates its session on the first prompt: the hub announces the real
    // id and replaces the local draft.
    const replaces = event.replaces ? String(event.replaces) : null;
    const sameServer = (event.server || 'local') === ((store.active && store.active.server) || 'local');
    if (replaces && store.active && String(store.active.id) === replaces && sameServer) {
      const draftText = readDraft(store.active);
      store.active.id = event.sessionId;
      store.active.draft = false;
      store.active.title = event.title || store.active.title;
      store.active.project = event.project || store.active.project;
      try {
        if (draftText) localStorage.setItem(draftKey(store.active), draftText);
        localStorage.removeItem(`unifia.draft.${event.harness}:${replaces}`);
      } catch {}
      renderHeader();
      loadGoal();
    }
    if (replaces) {
      const draft = findStoreSession(event.harness, replaces);
      if (draft) {
        draft.id = event.sessionId;
        draft.draft = false;
      }
    }
    upsertSession(
      {
        id: event.sessionId,
        harness: event.harness,
        server: event.server || 'local',
        project: event.project,
        title: event.title || 'New session',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        running: true,
      },
      { prepend: true }
    );
  }

  function handlePermissionAsked(event) {
    if (!isActiveEvent(event)) {
      showToast(`${event.action || 'Action'} permission requested in another session`, 'info');
      return;
    }
    store.permission = event;
    renderPermissionBanner();
  }

  function renderPermissionBanner() {
    if (!ui.permissionBanner) return;
    const permission = store.permission;
    if (!permission) {
      ui.permissionBanner.hidden = true;
      return;
    }
    ui.permissionTitle.textContent = `${permission.action || 'Action'} permission requested`;
    const resources = Array.isArray(permission.resources) ? permission.resources.join(', ') : '';
    ui.permissionDetail.textContent = resources;
    ui.permissionBanner.hidden = false;
  }

  async function replyPermission(decision) {
    const permission = store.permission;
    if (!permission) return;
    store.permission = null;
    renderPermissionBanner();
    try {
      await api(
        `/api/sessions/${encodeURIComponent(permission.harness)}/${encodeURIComponent(permission.sessionId)}/permission/${encodeURIComponent(permission.requestId)}`,
        { method: 'POST', body: { decision } }
      );
      showToast(decision === 'reject' ? 'Permission rejected' : 'Permission granted', 'info');
    } catch (error) {
      showToast(error.message || 'Could not answer the permission request', 'error');
    }
  }

  function handleSessionUpdated(event) {
    const session = findStoreSession(event.harness, event.sessionId, event.server);
    if (session) {
      session.title = event.title || session.title;
      patchSessionItem(session);
    }
    if (isActiveEvent(event) && store.active) {
      store.active.title = event.title || store.active.title;
      renderHeader();
    }
  }

  function handleStreamError(event) {
    const message = String(event.message || 'Something went wrong.');
    if (isActiveEvent(event) && store.active) {
      store.active.running = false;
      renderComposer();
      showToast(message, 'error');
    } else if (!event.sessionId) {
      showToast(message, 'error');
    }
  }

  function ensureActiveMessage(messageId, role = 'assistant') {
    let id = messageId;
    if (!id) id = `stream-${++local.seq}`;
    else id = String(id);
    let message = store.messages.find((entry) => entry.id === id);
    if (!message) {
      message = normalizeMessage({ id, role, createdAt: Date.now(), parts: [] });
      store.messages.push(message);
      appendMessage(message, { scroll: false });
      afterMessageChange();
    }
    return message;
  }

  function handleMessageDelta(event) {
    const message = ensureActiveMessage(event.messageId, 'assistant');
    const type = event.part === 'reasoning' ? 'reasoning' : 'text';
    const delta = typeof event.delta === 'string' ? event.delta : '';
    if (!delta) return;
    let part = message.parts[message.parts.length - 1];
    if (!part || part.type !== type) {
      part = { type, text: '', _streaming: true };
      message.parts.push(part);
      appendPart(message, part);
    }
    part.text = (part.text || '') + delta;
    part._streaming = true;
    noteRate(delta.length);
    const record = store.dom.parts.get(part.__key);
    if (record) {
      if (type === 'text') {
        record.element.classList.add('md--streaming');
        record.element.textContent = part.text;
      } else if (record.textEl) {
        record.textEl.textContent = part.text;
        if (record.previewEl) record.previewEl.textContent = latestLine(part.text);
      }
    }
    if (store.active) store.active.running = true;
    afterMessageChange();
    renderComposer();
  }

  function handleMessageCompleted(event) {
    const message = ensureActiveMessage(event.messageId, 'assistant');
    const finalText = typeof event.text === 'string' ? event.text : '';
    const textParts = message.parts.filter((part) => part.type === 'text');
    const target =
      [...textParts].reverse().find((part) => part._streaming) || textParts[textParts.length - 1] || null;
    if (finalText) {
      if (target) {
        target.text = finalText;
        target._streaming = false;
        updateTextPartDom(message, target);
      } else {
        const part = { type: 'text', text: finalText, _streaming: false };
        message.parts.push(part);
        appendPart(message, part);
      }
    }
    for (const part of message.parts) {
      if (part.type === 'text' && part._streaming) {
        part._streaming = false;
        updateTextPartDom(message, part);
      }
    }
    removePending(message);
    if (store.active && !hasRunningTools(message)) {
      store.active.running = false;
    }
    afterMessageChange();
    renderComposer();
  }

  function findToolPart(message, callId) {
    return message.parts.find((part) => part.type === 'tool' && part.callId === callId) || null;
  }

  function handleToolStarted(event) {
    const message = ensureActiveMessage(event.messageId, 'assistant');
    const callId = event.callId || `call-${++local.seq}`;
    let part = findToolPart(message, callId);
    if (!part) {
      part = {
        type: 'tool',
        callId,
        name: event.name || 'tool',
        status: 'running',
        input: event.input,
        output: '',
        metadata: null,
      };
      message.parts.push(part);
      appendPart(message, part);
    } else {
      part.name = event.name || part.name;
      part.input = event.input;
      part.status = 'running';
      syncToolDom(message, part);
    }
    if (store.active) store.active.running = true;
    afterMessageChange();
    renderComposer();
  }

  function handleToolFinished(event) {
    const callId = event.callId;
    let message = store.messages.find((entry) => entry.parts.some((part) => part.type === 'tool' && part.callId === callId));
    if (!message) message = ensureActiveMessage(event.messageId, 'assistant');
    let part = findToolPart(message, callId);
    if (!part) {
      part = {
        type: 'tool',
        callId,
        name: event.name || 'tool',
        status: 'completed',
        input: {},
        output: '',
        metadata: null,
      };
      message.parts.push(part);
      appendPart(message, part);
    }
    part.name = event.name || part.name;
    part.status = event.status === 'error' ? 'error' : 'completed';
    if (event.output !== undefined) part.output = event.output;
    if (event.metadata !== undefined) part.metadata = event.metadata;
    syncToolDom(message, part);
    afterMessageChange();
  }

  function syncToolDom(message, part) {
    const record = store.dom.tools.get(toolDomKey(message.id, part.callId));
    if (record) updateToolElement(record, part);
  }

  // =========================================================================
  // 12. Event wiring
  // =========================================================================

  let searchTimer = null;
  let sessionsRefreshTimer = null;
  let goalRefreshTimer = null;
  let toastTimer = null;

  function showToast(message, kind = 'info') {
    ui.toast.textContent = message;
    ui.toast.className = `toast${kind === 'error' ? ' toast--error' : ''}`;
    ui.toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      ui.toast.hidden = true;
      toastTimer = null;
    }, 4200);
  }

  function bindEvents() {
    ui.menuBtn.addEventListener('click', openDrawer);
    ui.drawerClose.addEventListener('click', () => closeDrawer());
    ui.drawerBackdrop.addEventListener('click', () => closeDrawer());

    ui.newSessionBtn.addEventListener('click', () => openNewSessionDialog());
    ui.targetNew.addEventListener('click', () => openNewSessionDialog());

    ui.refreshSessions.addEventListener('click', () => loadSessions({ announce: true }));
    ui.drawerViews.addEventListener('click', (event) => {
      const tab = event.target.closest('[data-drawer-view]');
      if (tab) setDrawerView(tab.dataset.drawerView);
    });
    ui.recentsEdit.addEventListener('click', () => {
      store.recentsEditing = !store.recentsEditing;
      ui.recentsEdit.setAttribute('aria-pressed', String(store.recentsEditing));
      renderSessionList();
    });
    ui.sessionList.addEventListener('click', (event) => {
      const action = event.target.closest('[data-action]');
      if (!action) return;
      const kind = action.dataset.action;
      if (kind === 'show-projects') {
        setDrawerView('projects');
        return;
      }
      if (!kind.startsWith('recent-')) return;
      event.preventDefault();
      event.stopPropagation();
      const key = action.dataset.key;
      const index = store.recents.order.indexOf(key);
      if (kind === 'recent-up' && index > 0) {
        [store.recents.order[index - 1], store.recents.order[index]] = [store.recents.order[index], store.recents.order[index - 1]];
      } else if (kind === 'recent-down' && index >= 0 && index < store.recents.order.length - 1) {
        [store.recents.order[index + 1], store.recents.order[index]] = [store.recents.order[index], store.recents.order[index + 1]];
      } else if (kind === 'recent-hide') {
        store.recents.hidden.push(key);
      }
      saveRecents();
      renderSessionList();
    });
    ui.searchInput.addEventListener('input', () => {
      store.filters.q = ui.searchInput.value;
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => {
        searchTimer = null;
        if (store.search.deep) runDeepSearch();
        else loadSessions();
      }, 260);
    });
    ui.searchMessagesBtn.addEventListener('click', () => {
      store.search.deep = !store.search.deep;
      ui.searchMessagesBtn.setAttribute('aria-pressed', String(store.search.deep));
      if (store.search.deep) {
        runDeepSearch();
      } else {
        store.search.results = [];
        renderSessionList();
      }
    });

    ui.harnessFilters.addEventListener('click', (event) => {
      const chip = event.target.closest('.chip');
      if (!chip) return;
      const harness = chip.dataset.harness;
      if (!harness || harness === store.filters.harness) return;
      store.filters.harness = harness;
      renderFilterChips();
      loadSessions();
    });

    ui.sessionList.addEventListener('click', (event) => {
      const more = event.target.closest('[data-action="toggle-project"]');
      if (more) {
        const project = more.dataset.project || '';
        if (store.expandedProjects.has(project)) store.expandedProjects.delete(project);
        else store.expandedProjects.add(project);
        renderSessionList();
        return;
      }
      const retry = event.target.closest('[data-action="retry-sessions"]');
      if (retry) {
        loadSessions({ announce: true });
        return;
      }
      const newSession = event.target.closest('[data-action="new-session"]');
      if (newSession) {
        openNewSessionDialog();
        return;
      }
      const item = event.target.closest('.session-item');
      if (!item) return;
      const harness = item.dataset.harness;
      const sessionId = item.dataset.sessionId;
      const server = item.dataset.server || 'local';
      const session = store.sessions.find(
        (entry) =>
          (entry.server || 'local') === server &&
          entry.harness === harness &&
          String(entry.id) === String(sessionId)
      );
      if (session) openSession(session);
    });

    ui.permissionBanner.addEventListener('click', (event) => {
      const button = event.target.closest('[data-decision]');
      if (button) replyPermission(button.dataset.decision);
    });

    ui.goalActions.addEventListener('click', (event) => {
      const button = event.target.closest('[data-goal-action]');
      if (!button) return;
      const action = button.dataset.goalAction;
      if (action === 'edit') {
        openGoalDialog('edit');
      } else {
        goalAction(action);
      }
    });
    ui.goalToggle.addEventListener('click', () => toggleDock('goal'));
    ui.subagentsToggle.addEventListener('click', () => toggleDock('subagents'));
    ui.subagentsClose.addEventListener('click', () => toggleDock('subagents'));
    ui.modelToggle.addEventListener('click', openModelDialog);
    ui.effortToggle.addEventListener('click', () => toggleDock('effort'));
    ui.contextToggle.addEventListener('click', () => toggleDock('context'));
    ui.todosToggle.addEventListener('click', () => toggleDock('todos'));
    ui.notifyToggle.addEventListener('click', toggleNotifications);
    ui.formSubmit.addEventListener('click', submitForm);
    ui.formDismiss.addEventListener('click', () => {
      store.forms.shift();
      renderForms();
    });
    ui.loadEarlier.addEventListener('click', loadEarlier);
    ui.composerMenuList.addEventListener('click', (event) => {
      const item = event.target.closest('[data-menu-kind]');
      if (item) selectComposerMenuItem(item.dataset.menuKind, item.dataset.menuValue);
    });
    ui.composerMentions.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-remove-mention]');
      if (!remove) return;
      const [kind, value] = remove.dataset.removeMention.split('|');
      if (kind === 'agent') {
        store.selectedMentions.agents = store.selectedMentions.agents.filter((name) => name !== value);
      } else {
        store.selectedMentions.skills = store.selectedMentions.skills.filter((skill) => skill.id !== value);
      }
      renderMentions();
    });
    ui.effortList.addEventListener('click', (event) => {
      const button = event.target.closest('[data-effort]');
      if (button) selectEffort(button.dataset.effort || null);
    });
    ui.modelClose.addEventListener('click', () => {
      if (ui.modelDialog.open) ui.modelDialog.close();
    });
    ui.modelSearch.addEventListener('input', renderModelList);
    ui.chatSearchBtn.addEventListener('click', openChatSearch);
    ui.chatSearchClose.addEventListener('click', () => {
      closeChatSearch();
      ui.chatSearchBtn.focus();
    });
    ui.chatSearchPrev.addEventListener('click', () => stepChatSearch(-1));
    ui.chatSearchNext.addEventListener('click', () => stepChatSearch(1));
    ui.chatSearchInput.addEventListener('input', () => {
      store.chatSearch.index = 0;
      updateChatSearch();
    });
    ui.chatSearchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        stepChatSearch(event.shiftKey ? -1 : 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeChatSearch();
        ui.chatSearchBtn.focus();
      }
    });
    ui.sessionMenuBtn.addEventListener('click', () => {
      const open = ui.headerMenu.hidden;
      ui.headerMenu.hidden = !open;
      ui.sessionMenuBtn.setAttribute('aria-expanded', String(open));
    });
    ui.headerMenu.addEventListener('click', (event) => {
      const action = event.target.closest('[data-session-action]');
      if (!action) return;
      const kind = action.dataset.sessionAction;
      if (kind === 'diff') openDiff();
      else if (kind === 'worktrees') openWorktrees();
      else if (kind === 'rename') renameActiveSession();
      else if (kind === 'archive') archiveActiveSession();
      else if (kind === 'delete') deleteActiveSession();
    });
    ui.powerBtn.addEventListener('click', openProcesses);
    ui.processesClose.addEventListener('click', () => ui.processesDialog.close());
    ui.processesRefresh.addEventListener('click', loadProcesses);
    ui.processesList.addEventListener('click', (event) => {
      const stop = event.target.closest('[data-stop-pid]');
      if (stop) stopProcess(Number(stop.dataset.stopPid));
    });
    ui.processesStart.addEventListener('click', (event) => {
      const start = event.target.closest('[data-start-target]');
      if (start) startProcess(start.dataset.startTarget);
    });
    ui.diffClose.addEventListener('click', () => ui.diffDialog.close());
    ui.worktreeClose.addEventListener('click', () => ui.worktreeDialog.close());
    ui.worktreeCreate.addEventListener('click', createWorktree);
    ui.worktreeList.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-worktree-directory]');
      if (remove) removeWorktree(remove.dataset.worktreeDirectory);
    });
    ui.diffModes.addEventListener('click', (event) => {
      const button = event.target.closest('[data-diff-mode]');
      if (!button) return;
      store.diff.mode = button.dataset.diffMode;
      loadDiff();
    });
    ui.themeToggle.addEventListener('click', () => {
      applyTheme(store.theme === 'light' ? 'dark' : 'light');
    });
    ui.langSelect.addEventListener('change', () => {
      store.lang = ui.langSelect.value;
      try {
        localStorage.setItem('unifia.lang', store.lang);
      } catch {}
      applyI18n();
      renderDrawer();
      renderHeader();
      renderComposer();
    });
    ui.machinesList.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-remove-node]');
      if (remove) removeNode(remove.dataset.removeNode);
    });
    ui.machineJoin.addEventListener('click', joinNode);
    document.addEventListener('click', (event) => {
      if (!Object.values(store.dock).some(Boolean)) return;
      if (event.target.closest('#session-dock')) return;
      closeDockPopovers();
    });
    ui.goalAdd.addEventListener('click', () => openGoalDialog('create'));
    ui.goalForm.addEventListener('submit', submitGoal);
    ui.goalCancel.addEventListener('click', closeGoalDialog);
    ui.goalClose.addEventListener('click', closeGoalDialog);

    ui.composerForm.addEventListener('submit', sendMessage);
    ui.attachBtn.addEventListener('click', () => ui.attachInput.click());
    ui.attachInput.addEventListener('change', () => {
      const files = Array.from(ui.attachInput.files || []);
      ui.attachInput.value = '';
      addAttachments(files);
    });
    ui.composerInput.addEventListener('paste', (event) => {
      const clipboard = event.clipboardData;
      if (!clipboard) return;
      const files = [];
      for (const item of clipboard.items || []) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (!file) continue;
        if ((file.type || '').startsWith('image/') || isTextMime(file.type, file.name)) {
          files.push(file);
        }
      }
      if (files.length === 0) return;
      // A screenshot has no text companion: swallow the paste entirely.
      if (!clipboard.getData('text/plain')) event.preventDefault();
      addAttachments(files);
    });
    ui.attachments.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-remove-attachment]');
      if (!remove) return;
      store.attachments.splice(Number(remove.dataset.removeAttachment), 1);
      renderAttachments();
    });
    ui.composerInput.addEventListener('input', () => {
      autoGrow();
      renderComposer();
      scheduleDraftSave();
      updateComposerMenu();
    });
    ui.composerInput.addEventListener('keydown', (event) => {
      // Arrow keys walk the command/mention menu; Enter picks the highlighted one.
      if (!ui.composerMenu.hidden) {
        const items = Array.from(ui.composerMenuList.querySelectorAll('.composer-menu__item'));
        const current = items.findIndex((item) => item.classList.contains('is-active'));
        if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && items.length) {
          event.preventDefault();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          const next = (current + step + items.length) % items.length;
          items.forEach((item, index) => item.classList.toggle('is-active', index === next));
          items[next].scrollIntoView({ block: 'nearest' });
          return;
        }
        if (event.key === 'Enter' && current >= 0) {
          event.preventDefault();
          items[current].click();
          return;
        }
      }
      if (event.key !== 'Enter' || event.shiftKey) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (ui.sendBtn.disabled) return;
      event.preventDefault();
      ui.composerForm.requestSubmit();
    });
    ui.stopBtn.addEventListener('click', abortActive);
    ui.composerHarness.addEventListener('change', () => {
      store.target.harness = ui.composerHarness.value;
    });
    ui.composerProject.addEventListener('change', () => {
      store.target.project = ui.composerProject.value;
    });

    ui.jumpLatest.addEventListener('click', () => {
      store.autoScroll = true;
      scrollChatToBottom();
      updateJumpPill();
    });
    ui.chatScroll.addEventListener(
      'scroll',
      () => {
        store.autoScroll = isNearBottom();
        if (store.autoScroll) ui.jumpLatest.hidden = true;
        else updateJumpPill();
      },
      { passive: true }
    );

    ui.newSessionForm.addEventListener('submit', submitNewSession);
    ui.newSessionClose.addEventListener('click', closeNewSessionDialog);
    ui.newSessionCancel.addEventListener('click', closeNewSessionDialog);
    ui.newHarness.addEventListener('change', updateNewSessionCreateState);
    ui.newProject.addEventListener('change', updateNewSessionCreateState);
    ui.newSessionDialog.addEventListener('cancel', (event) => {
      if (store.creatingNew) event.preventDefault();
    });
    ui.newSessionDialog.addEventListener('close', () => {
      if (!store.creatingNew) setNewSessionError('');
    });

    window.addEventListener('resize', autoGrow);
    window.addEventListener('online', () => {
      reconnectNow();
      scheduleResync();
    });
    window.addEventListener('offline', () => {
      setConnection('offline');
      if (store.stream.retryTimer) {
        clearTimeout(store.stream.retryTimer);
        store.stream.retryTimer = null;
      }
      if (store.stream.source) {
        try {
          store.stream.source.close();
        } catch {
          // Ignore.
        }
        store.stream.source = null;
      }
      store.stream.needsResync = true;
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (!navigator.onLine) {
        setConnection('offline');
        return;
      }
      if (!store.stream.source) reconnectNow();
      else scheduleResync();
    });

    document.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'f' && store.active) {
        event.preventDefault();
        openChatSearch();
        return;
      }
      if (event.key === 'Escape') {
        if (ui.newSessionDialog.open) return;
        // Close the topmost layer first: dock popovers, command menu, drawer.
        if (!ui.headerMenu.hidden) {
        event.preventDefault();
        closeSessionMenu();
        return;
      }
      if (Object.values(store.dock).some(Boolean)) {
          event.preventDefault();
          closeDockPopovers();
          return;
        }
        if (!ui.composerMenu.hidden) {
          event.preventDefault();
          closeComposerMenu();
          return;
        }
        if (document.body.classList.contains('drawer-open')) {
          event.preventDefault();
          closeDrawer();
        }
        return;
      }
      if (event.key !== 'Tab' || !document.body.classList.contains('drawer-open')) return;
      const focusable = Array.from(
        ui.drawer.querySelectorAll(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])'
        )
      ).filter((element) => element.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const current = document.activeElement;
      if (event.shiftKey && (current === first || !ui.drawer.contains(current))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (current === last || !ui.drawer.contains(current))) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
