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
      // Keep the reason on screen: a toast vanishes before it can be read.
      store.runError = message;
      renderRunError();
      renderComposer();
    } else if (!event.sessionId) {
      showToast(message, 'error');
    }
  }

  function renderRunError() {
    if (!ui.runError) return;
    ui.runError.hidden = !store.runError;
    if (store.runError) ui.runErrorText.textContent = store.runError;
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
    ui.runErrorClose.addEventListener('click', () => {
      store.runError = null;
      renderRunError();
    });
    ui.drawerSettings.addEventListener('click', () => {
      closeDrawer({ restoreFocus: false });
      openProcesses();
    });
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
      renderDock();
      renderComposer();
    });
    ui.machinesList.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-remove-node]');
      if (remove) removeNode(remove.dataset.removeNode);
    });
    ui.machineJoin.addEventListener('click', joinNode);
    ui.terminalOpen.addEventListener('click', openTerminal);
    ui.terminalForm.addEventListener('submit', sendTerminalInput);
    ui.processesDialog.addEventListener('close', closeTerminal);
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
    ui.newHarness.addEventListener('change', refreshNewSessionProjects);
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
