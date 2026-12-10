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
    ui.refreshSessions.disabled = store.sessionsLoading;
    ui.refreshSessions.classList.toggle('is-loading', store.sessionsLoading);
    renderSessionList();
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
          t('drawer.nothingRecents'),
          h('br'),
          h(
            'button',
            { class: 'btn btn--ghost btn--compact', type: 'button', dataset: { action: 'show-projects' } },
            t('drawer.browseProjects')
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
              'aria-expanded': String(expanded),
              dataset: { action: 'toggle-project', project: group.path },
            },
            expanded
              ? t('drawer.showLess')
              : `${t('drawer.showAll', { count: group.sessions.length })}${running.length > 0 ? ` · ${t('drawer.working', { count: running.length })}` : ''}`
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

    // One big row like OpenCode's session sheet: a letter avatar, the
    // title, and a single muted line of context.
    const initial = (session.title || '').trim().charAt(0).toUpperCase() || '?';
    const avatar = h('span', { class: 'session-item__avatar', 'aria-hidden': 'true' }, initial);
    const title = h('span', { class: 'session-item__title' }, session.title || UNTITLED);
    title.dataset.role = 'title';
    const meta = h('span', { class: 'session-item__meta' });
    const time = h('span', { class: 'session-item__time' }, formatRelative(session.updatedAt));
    time.dataset.role = 'time';
    time.title = formatFullDate(session.updatedAt);
    meta.append(time);
    meta.append(h('span', null, HARNESS_LABEL[session.harness] || session.harness || 'session'));
    if ((session.server || 'local') !== 'local') {
      meta.append(h('span', { class: 'session-item__server' }, session.server));
    }
    const running = h(
      'span',
      { class: 'session-item__running' },
      h('span', { class: 'run-dot', 'aria-hidden': 'true' }),
      t('status.running')
    );
    running.dataset.role = 'running';
    running.hidden = !session.running;
    meta.append(running);

    item.append(avatar, h('span', { class: 'session-item__body' }, title, meta));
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

