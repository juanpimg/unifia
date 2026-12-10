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
        text: t('empty.text'),
        actionLabel: t('empty.action'),
        action: () => openNewSessionDialog(),
      });
      renderHomeRecents();
      return;
    }
    if (store.messageError) {
      setEmptyState({
        title: t('empty.couldNotOpen'),
        text: store.messageError,
        actionLabel: t('empty.tryAgain'),
        action: () => retryActiveSession(),
      });
      return;
    }
    if (store.messages.length === 0) {
      setEmptyState({
        title: t('empty.saySomething'),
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
    store.runError = null;
    renderRunError();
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
    ui.targetLabel.textContent = active ? t('target.label') : t('target.new');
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
    const done = phase === 'complete' || phase === 'completed';
    const phaseKey = {
      active: 'goal.phaseActive',
      paused: 'goal.phasePaused',
      blocked: 'goal.phaseBlocked',
      complete: 'goal.phaseComplete',
      completed: 'goal.phaseComplete',
    }[phase];
    const phaseLabel = phaseKey ? t(phaseKey) : phase;
    const activation = isDsh && goal.activation ? ` · ${goal.activation}` : '';
    ui.goalPhase.textContent = live ? `${phaseLabel}${activation}` : `${phaseLabel} · read-only`;
    ui.goalPhase.dataset.phase = phase;
    ui.goalPhase.title = store.goal.detail || '';
    // The whole objective, wrapped (the card scrolls when it is long).
    ui.goalObjective.textContent = goal.objective || '';
    ui.goalToggle.dataset.phase = phase;
    ui.goalLabel.textContent = done ? t('goal.achieved') : t('dock.goal');
    ui.goalIconClock.hidden = done;
    ui.goalIconCheck.hidden = !done;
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
            showToast(t('toast.subagentStopped'), 'info');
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
    if (!store.active) {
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
      showToast(t('toast.answerSent'), 'info');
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

  // ---- Terminal ----

  /// Strip ANSI control sequences and normalize line endings.
  function cleanTerminal(text) {
    return String(text || '')
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b[@-Z\\-_]/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
  }

  function appendTerminal(text) {
    const clean = cleanTerminal(text);
    if (!clean) return;
    const combined = (ui.terminalOutput.textContent + clean).slice(-120_000);
    ui.terminalOutput.textContent = combined;
    ui.terminalOutput.scrollTop = ui.terminalOutput.scrollHeight;
  }

  async function openTerminal() {
    if (store.terminal.id) return;
    ui.terminalOpen.disabled = true;
    try {
      const data = await api('/api/terminal', { method: 'POST' });
      store.terminal.id = data.id;
      ui.terminal.hidden = false;
      ui.terminalOpen.hidden = true;
      ui.terminalOutput.textContent = '';
      const source = new EventSource(`/api/terminal/${encodeURIComponent(data.id)}/events`);
      source.addEventListener('output', (event) => {
        try {
          appendTerminal(JSON.parse(event.data).text);
        } catch {}
      });
      store.terminal.source = source;
      ui.terminalInput.focus();
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      ui.terminalOpen.disabled = false;
    }
  }

  function closeTerminal() {
    const id = store.terminal.id;
    if (store.terminal.source) store.terminal.source.close();
    store.terminal = { id: null, source: null };
    ui.terminal.hidden = true;
    ui.terminalOpen.hidden = false;
    ui.terminalOutput.textContent = '';
    if (id) api(`/api/terminal/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  }

  async function sendTerminalInput(event) {
    event.preventDefault();
    if (!store.terminal.id) return;
    const text = ui.terminalInput.value;
    ui.terminalInput.value = '';
    try {
      await api(`/api/terminal/${encodeURIComponent(store.terminal.id)}/input`, {
        method: 'POST',
        body: { text: `${text}\n` },
      });
    } catch (error) {
      showToast(error.message, 'error');
    }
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
    ui.loadEarlier.textContent = store.paging.loading ? t('messages.loading') : t('messages.loadEarlier');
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
      showToast(t('toast.notificationsUnsupported'), 'error');
      return;
    }
    if (Notification.permission === 'granted') {
      setNotifications(!store.notifications);
      return;
    }
    if (Notification.permission === 'denied') {
      showToast(t('toast.notificationsBlocked'), 'error');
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
      if (text) copyText(text).then(() => showToast(t('toast.copied'), 'info'));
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
    ui.subagentsLabel.textContent = t(
      runningSubagents === 1 ? 'dock.subagentOne' : 'dock.subagentMany',
      { count: runningSubagents }
    );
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
          showToast(t('toast.chooseTarget'), 'error');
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
        showToast(t('toast.imagesOpencodeOnly'), 'error');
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
      showToast(t('toast.responseStopped'));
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
    const labelEl = h('span', { class: 'reasoning-run__label' }, t('status.thinking'));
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
      pillEl.append(h('span', { class: 'spinner', 'aria-hidden': 'true' }), t('status.running'));
    } else if (status === 'error') {
      pillEl.append(h('span', { 'aria-hidden': 'true' }, '!'), t('status.error'));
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

