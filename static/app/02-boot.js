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

  /// Project entries, optionally only those a harness can run in (the hub
  /// reports per-harness session counts; creating a session elsewhere fails).
  function projectEntries(harness = null) {
    const map = new Map();
    for (const project of store.projects) {
      if (!project || typeof project.path !== 'string') continue;
      if (harness && project.counts && !project.counts[harness]) continue;
      map.set(project.path, project.name || basename(project.path));
    }
    // Never leave the picker empty: fall back to where the hub runs.
    if (map.size === 0) {
      const defaultProject = store.status && store.status.defaultProject;
      if (typeof defaultProject === 'string' && defaultProject) {
        map.set(defaultProject, basename(defaultProject));
      }
    }
    const defaultProject = store.status && store.status.defaultProject;
    if (harness === null && typeof defaultProject === 'string' && defaultProject && !map.has(defaultProject)) {
      map.set(defaultProject, basename(defaultProject));
    }
    if (harness === null && store.active && typeof store.active.project === 'string' && store.active.project && !map.has(store.active.project)) {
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
    fillHarnessSelect(ui.newHarness, harness);
    const projects = projectEntries(harness);
    let project = prefill.project || source.project || '';
    if (!projects.some((entry) => entry.path === project)) {
      project = (projects[0] && projects[0].path) || '';
    }
    fillProjectSelect(ui.newProject, projects, project);
    ui.newTitle.value = prefill.title || '';
    ui.newSessionError.hidden = true;
    ui.newSessionError.textContent = '';
    updateNewSessionCreateState();
  }

  /// Refill the project picker for the harness selected in the dialog.
  function refreshNewSessionProjects() {
    const harness = ui.newHarness.value;
    const projects = projectEntries(harness);
    const current = ui.newProject.value;
    const project = projects.some((entry) => entry.path === current)
      ? current
      : (projects[0] && projects[0].path) || '';
    fillProjectSelect(ui.newProject, projects, project);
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

