(() => {
  'use strict';

  const byId = id => document.getElementById(id);
  const safeStore = {
    read(key, fallback) {
      try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
      catch { return fallback; }
    },
    write(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); return true; }
      catch { return false; }
    }
  };
  const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);

  // The schedule card uses only event times returned by the official CoC API.
  const timerHost = byId('cocEventTimers');
  let timedEvents = [];
  function updateTimers() {
    if (!timerHost || !timedEvents.length) return;
    const now = Date.now();
    timerHost.querySelectorAll('[data-start][data-end]').forEach(card => {
      const start = Date.parse(card.dataset.start);
      const end = Date.parse(card.dataset.end);
      const target = now < start ? start : end;
      const remaining = Math.max(0, target - now);
      const days = Math.floor(remaining / 86400000);
      const hours = Math.floor((remaining % 86400000) / 3600000);
      const minutes = Math.floor((remaining % 3600000) / 60000);
      const seconds = Math.floor((remaining % 60000) / 1000);
      const label = now < start ? 'Starts in' : 'Ends in';
      const clock = `${days ? `${days}d ` : ''}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
      const output = card.querySelector('time');
      if (output) {
        output.dateTime = new Date(target).toISOString();
        output.textContent = `${label} ${clock}`;
      }
    });
  }
  async function loadOfficialTimers() {
    if (!timerHost) return;
    try {
      const response = await fetch(`${window.API_BASE || window.location.origin}/api/coc-events`);
      if (!response.ok) throw new Error('Timed events could not be loaded.');
      const data = await response.json();
      const now = Date.now();
      timedEvents = (data.events || []).filter(event =>
        event.source === 'coc_api' && Number.isFinite(Date.parse(event.start_date)) &&
        Number.isFinite(Date.parse(event.end_date)) && Date.parse(event.end_date) > now
      );
      if (!timedEvents.length) {
        timerHost.innerHTML = '<div class="coc-panel coc-empty-state"><p>No official timed events are available right now. Check the <a class="coc-text-link" href="/coc/events.html">events page</a> for updates.</p></div>';
        return;
      }
      timerHost.innerHTML = timedEvents.map(event => `
        <article class="coc-panel coc-timer-card" data-start="${escapeHtml(event.start_date)}" data-end="${escapeHtml(event.end_date)}">
          <h3>${escapeHtml(event.title)}</h3>
          <time></time>
          <p>${escapeHtml(event.description || 'Official Clash of Clans event')}</p>
        </article>`).join('');
      updateTimers();
      window.setInterval(updateTimers, 1000);
    } catch {
      timerHost.innerHTML = '<div class="coc-panel coc-empty-state"><p>Could not load official event timers. You can still view <a class="coc-text-link" href="/coc/events.html">event updates</a>.</p></div>';
    }
  }

  // Ore costs are entered from the in-game upgrade screen; no guessed costs are supplied.
  function parseCosts(input) {
    const raw = input.value.trim();
    if (!raw) return [];
    return raw.split(',').map(value => Number(value.trim()));
  }
  function calculateOre() {
    const result = byId('oreEstimate');
    if (!result) return;
    const from = Number(byId('oreFromLevel').value);
    const to = Number(byId('oreToLevel').value);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to > 27 || to <= from) {
      result.innerHTML = '<p>Choose a valid level range. The “Upgrade to” level must be higher than “From level”.</p>';
      return;
    }
    const rows = [
      ['Shiny ore', byId('shinyOreCosts')],
      ['Glowy ore', byId('glowyOreCosts')],
      ['Starry ore', byId('starryOreCosts')]
    ];
    const parsed = rows.map(([label, input]) => ({ label, values: parseCosts(input) }));
    if (parsed.some(row => row.values.some(value => !Number.isInteger(value) || value < 0))) {
      result.innerHTML = '<p>Enter non-negative whole-number costs separated by commas.</p>';
      return;
    }
    const totals = parsed.map(row => {
      const values = row.values.slice(from - 1, to - 1);
      return { label: row.label, total: values.length === to - from ? values.reduce((sum, value) => sum + value, 0) : null };
    });
    if (totals.every(row => row.total === null)) {
      result.innerHTML = '<p>Enter costs for at least one ore type. Values start at level 1 → 2 and continue in order.</p>';
      return;
    }
    result.innerHTML = totals.map(row => row.total === null
      ? `<div><b>—</b><span>${escapeHtml(row.label)} · add all steps</span></div>`
      : `<div><b>${row.total.toLocaleString()}</b><span>${escapeHtml(row.label)}</span></div>`).join('');
  }
  ['oreFromLevel', 'oreToLevel', 'shinyOreCosts', 'glowyOreCosts', 'starryOreCosts'].forEach(id => {
    byId(id)?.addEventListener('input', calculateOre);
  });
  calculateOre();

  const creatorInput = byId('creatorCodeInput');
  const creatorStatus = byId('creatorCodeStatus');
  if (creatorInput) creatorInput.value = safeStore.read('cocCreatorCode', '');
  byId('saveCreatorCode')?.addEventListener('click', () => {
    const value = creatorInput.value.trim();
    if (!value) { creatorStatus.textContent = 'Enter a code before saving.'; return; }
    creatorStatus.textContent = safeStore.write('cocCreatorCode', value) ? 'Creator code saved in this browser.' : 'This browser could not save the code.';
  });
  byId('copyCreatorCode')?.addEventListener('click', async () => {
    const value = creatorInput.value.trim();
    if (!value) { creatorStatus.textContent = 'Enter or save a code first.'; return; }
    try { await navigator.clipboard.writeText(value); creatorStatus.textContent = 'Code copied.'; }
    catch { creatorStatus.textContent = 'Copy is unavailable here. Select the code and copy it manually.'; creatorInput.focus(); creatorInput.select(); }
  });

  function validClashLink(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'link.clashofclans.com';
    } catch { return false; }
  }
  function renderBookmarks(key, hostId, emptyText, metaFor) {
    const host = byId(hostId);
    if (!host) return;
    const entries = safeStore.read(key, []);
    if (!entries.length) { host.innerHTML = `<p class="coc-bookmark-empty">${escapeHtml(emptyText)}</p>`; return; }
    host.innerHTML = entries.map((entry, index) => `
      <article class="coc-panel coc-bookmark-card">
        <span><b>${escapeHtml(entry.name)}</b><small>${escapeHtml(metaFor(entry))}</small></span>
        <a class="coc-text-link" href="${escapeHtml(entry.url)}" target="_blank" rel="noopener noreferrer">Open ↗</a>
        <button class="coc-bookmark-remove" type="button" data-remove="${escapeHtml(key)}" data-index="${index}" aria-label="Remove ${escapeHtml(entry.name)}">Remove</button>
      </article>`).join('');
  }
  function renderAllBookmarks() {
    renderBookmarks('cocArmyBookmarks', 'armyBookmarks', 'No army links saved yet.', () => 'Army link');
    renderBookmarks('cocBaseBookmarks', 'baseBookmarks', 'No base layouts saved yet.', entry => `${entry.townHall} · ${entry.purpose}`);
  }
  function saveBookmark(formId, key, nameId, urlId, extras = {}) {
    const form = byId(formId);
    if (!form) return;
    form.addEventListener('submit', event => {
      event.preventDefault();
      const name = byId(nameId).value.trim();
      const url = byId(urlId).value.trim();
      if (!validClashLink(url)) { byId(urlId).setCustomValidity('Use a secure link from link.clashofclans.com.'); byId(urlId).reportValidity(); return; }
      byId(urlId).setCustomValidity('');
      const entries = safeStore.read(key, []);
      entries.unshift({ name, url, ...extras() });
      if (!safeStore.write(key, entries.slice(0, 30))) return;
      form.reset();
      renderAllBookmarks();
    });
  }
  saveBookmark('armyBookmarkForm', 'cocArmyBookmarks', 'armyBookmarkName', 'armyBookmarkUrl');
  saveBookmark('baseBookmarkForm', 'cocBaseBookmarks', 'baseBookmarkName', 'baseBookmarkUrl', () => ({
    townHall: byId('baseTownHall').value,
    purpose: byId('basePurpose').value
  }));
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-remove][data-index]');
    if (!button) return;
    const entries = safeStore.read(button.dataset.remove, []);
    entries.splice(Number(button.dataset.index), 1);
    safeStore.write(button.dataset.remove, entries);
    renderAllBookmarks();
  });
  renderAllBookmarks();

  const checklistForm = byId('checklistForm');
  const checklistItems = byId('checklistItems');
  function renderChecklist() {
    if (!checklistItems) return;
    const tasks = safeStore.read('cocUpgradeTasks', []);
    const complete = tasks.filter(task => task.done).length;
    byId('checklistSummary').textContent = tasks.length ? `${complete} of ${tasks.length} tasks complete` : 'No tasks yet.';
    checklistItems.innerHTML = tasks.map((task, index) => `
      <li><label class="${task.done ? 'is-done' : ''}"><input type="checkbox" data-task-check="${index}" ${task.done ? 'checked' : ''}><span>${escapeHtml(task.title)}</span></label>
      <button class="coc-bookmark-remove" type="button" data-task-remove="${index}" aria-label="Remove task ${escapeHtml(task.title)}">Remove</button></li>`).join('');
  }
  checklistForm?.addEventListener('submit', event => {
    event.preventDefault();
    const input = byId('checklistTask');
    const tasks = safeStore.read('cocUpgradeTasks', []);
    tasks.push({ title: input.value.trim(), done: false });
    if (safeStore.write('cocUpgradeTasks', tasks)) { input.value = ''; renderChecklist(); }
  });
  checklistItems?.addEventListener('change', event => {
    const input = event.target.closest('[data-task-check]');
    if (!input) return;
    const tasks = safeStore.read('cocUpgradeTasks', []);
    if (tasks[input.dataset.taskCheck]) tasks[input.dataset.taskCheck].done = input.checked;
    safeStore.write('cocUpgradeTasks', tasks);
    renderChecklist();
  });
  checklistItems?.addEventListener('click', event => {
    const button = event.target.closest('[data-task-remove]');
    if (!button) return;
    const tasks = safeStore.read('cocUpgradeTasks', []);
    tasks.splice(Number(button.dataset.taskRemove), 1);
    safeStore.write('cocUpgradeTasks', tasks);
    renderChecklist();
  });
  renderChecklist();

  // The existing player board remains intact; this adds live clan rankings beside it.
  byId('loadClanLeaderboardButton')?.addEventListener('click', async () => {
    const host = byId('clanLeaderboardContent');
    const locationId = byId('locationSelect')?.value || 'global';
    host.innerHTML = '<p class="coc-muted-note">Loading clan rankings…</p>';
    try {
      const base = window.API_BASE || window.location.origin;
      const response = await fetch(`${base}/api/proxy/coc/leagues/clans?locationId=${encodeURIComponent(locationId)}&limit=50`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || data.error || 'Request failed');
      const entries = (data.items || []).slice(0, 10);
      if (!entries.length) { host.innerHTML = '<p class="coc-muted-note">No clan rankings were returned for this location.</p>'; return; }
      host.innerHTML = `<ol class="coc-ranking-list">${entries.map((item, index) => {
        const clan = item.clan || item;
        const name = clan.name || 'Unknown clan';
        const tag = clan.tag || '';
        const points = item.clanPoints ?? clan.clanPoints ?? item.points;
        const rank = item.rank || index + 1;
        return `<li><span class="coc-rank-number">${escapeHtml(rank)}</span><span class="coc-rank-name"><b>${escapeHtml(name)}</b><small>${escapeHtml(tag)}</small></span><strong>${Number.isFinite(Number(points)) ? Number(points).toLocaleString() : '—'}</strong></li>`;
      }).join('')}</ol>`;
    } catch (error) {
      host.innerHTML = `<p class="coc-muted-note">Could not load clan rankings: ${escapeHtml(error.message)}</p>`;
    }
  });

  const navToggle = document.querySelector('.coc-nav-toggle');
  const navLinks = byId('cocNavLinks');
  navToggle?.addEventListener('click', () => {
    const expanded = navToggle.getAttribute('aria-expanded') === 'true';
    navToggle.setAttribute('aria-expanded', String(!expanded));
    navLinks?.classList.toggle('is-open', !expanded);
  });
  navLinks?.querySelectorAll('a').forEach(link => link.addEventListener('click', () => {
    navToggle?.setAttribute('aria-expanded', 'false');
    navLinks.classList.remove('is-open');
  }));

  let searchMode = 'player';
  const searchHint = byId('searchHint');
  const playerControls = byId('playerSearchControls');
  const clanForm = byId('searchForm');
  function setSearchMode(mode) {
    searchMode = mode;
    playerControls.hidden = mode !== 'player';
    clanForm.hidden = mode !== 'clan';
    byId('searchPlayerMode').setAttribute('aria-pressed', String(mode === 'player'));
    byId('searchClanMode').setAttribute('aria-pressed', String(mode === 'clan'));
    searchHint.textContent = mode === 'player'
      ? 'Search real Clash of Clans player data by tag.'
      : 'Search real Clash of Clans clans by tag or name.';
    (mode === 'player' ? byId('playerTagInput') : byId('searchValue')).focus();
  }
  byId('searchPlayerMode').addEventListener('click', () => setSearchMode('player'));
  byId('searchClanMode').addEventListener('click', () => setSearchMode('clan'));

  function updatePinnedSearches() {
    const player = safeStore.read('nc-player', null);
    const clan = safeStore.read('nc-clan', null);
    if (player?.tag) {
      byId('pinnedPlayerName').textContent = player.name || player.tag;
      byId('pinnedPlayerTag').textContent = player.tag;
    }
    if (clan?.tag) {
      byId('pinnedClanName').textContent = clan.name || clan.tag;
      byId('pinnedClanTag').textContent = clan.tag;
    }
  }
  document.addEventListener('click', event => {
    const pinButton = event.target.closest('[data-pin]');
    if (pinButton) {
      const type = pinButton.dataset.pin;
      const input = byId(type === 'player' ? 'playerTagInput' : 'searchValue');
      const tag = input.value.trim();
      if (!tag) {
        searchHint.textContent = `Enter a ${type} tag before pinning it.`;
        searchHint.classList.add('err');
        input.focus();
        return;
      }
      const results = byId(type === 'player' ? 'playerQuickInfo' : 'clanResults');
      const name = results.querySelector('h2, h3, h4')?.textContent?.trim() || tag;
      if (!safeStore.write(`nc-${type}`, { tag, name })) {
        searchHint.textContent = 'This browser could not save the pinned search.';
        searchHint.classList.add('err');
        return;
      }
      searchHint.classList.remove('err');
      searchHint.textContent = `${type === 'player' ? 'Player' : 'Clan'} pinned in this browser.`;
      updatePinnedSearches();
    }

    const openPin = event.target.closest('[data-open-pin]');
    if (openPin) {
      const type = openPin.dataset.openPin;
      const saved = safeStore.read(`nc-${type}`, null);
      if (!saved?.tag) return;
      setSearchMode(type);
      const input = byId(type === 'player' ? 'playerTagInput' : 'searchValue');
      input.value = saved.tag;
      if (type === 'player') byId('searchPlayerButton').click();
      else clanForm.requestSubmit();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });
  updatePinnedSearches();

  loadOfficialTimers();
})();
