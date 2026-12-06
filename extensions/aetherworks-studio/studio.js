/*
 * AetherWorks Studio (feature 002, slice A).
 *
 * Four views over one active exercise: Agent Focus (default), Agent + Code, Demo Catalog and
 * the Live Demo Rehearsal Frame (opened from a catalog card). All data comes from the Studio
 * control sidecar through WebUI's fixed, same-origin extension proxy, which enforces login,
 * consent, provenance and CSRF and injects the token-v1 secret. This script never sees a
 * token, a command, a path or a persona: the browser names an exercise id only.
 *
 * Truthfulness rules this UI keeps:
 * - catalog cards, counts and readiness come only from `GET catalog` / `GET readiness`;
 * - the rehearsal frame always says it is a rehearsal with a deterministic worker and a
 *   template writer; nothing is ever shown as "sent";
 * - a timeline item selects exactly its own run's job in the read-only Workbench
 *   (`aetherworks:select-job`), never "the latest" job.
 *
 * Browser storage holds the theme only (sessionStorage); work state is restored from
 * `GET runs`. No innerHTML, no inline handlers, no external loads.
 */
(() => {
  'use strict';

  const EXT_ID = 'aetherworks-studio';
  const ROOT_ID = 'aw-studio';
  if (document.getElementById(ROOT_ID)) return;

  // Mount-relative (no leading slash) so it works behind a reverse-proxy subpath.
  const API = 'api/extensions/' + EXT_ID + '/sidecar/v1/';
  const THEME_KEY = 'aetherworks-theme';
  const OPEN_CLASS = 'aws-open';
  const TERMINAL = new Set(['awaiting_review', 'failed', 'interrupted']);
  const POLL_MS = 1000;
  const SPLIT_MIN = 20;
  const SPLIT_MAX = 80;
  const VIEW_TITLES = {
    focus: 'Agent Focus', split: 'Agent + Code', catalog: 'Demo Catalog', rehearsal: 'Live Demo Rehearsal',
  };
  const AREAS = [
    ['rehearsal', 'Rehearsal'], ['authoring', 'Authoring'], ['evaluation', 'Evaluation'],
    ['live', 'Live models'], ['telemetry', 'Telemetry'], ['quota', 'Quota'],
  ];
  const FILTERS = [
    { id: 'all', label: 'All', testid: 'catalog-filter-all', test: () => true },
    { id: 'live', label: 'Live Demos', testid: 'catalog-filter-live', test: (e) => e.kind === 'live-demo' },
    { id: 'starter', label: 'Starter', testid: 'catalog-filter-starter', test: (e) => e.kind === 'starter' },
    { id: 'planned', label: 'Planned', testid: 'catalog-filter-planned', test: (e) => e.maturity === 'planned' },
  ];

  // ---- helpers ------------------------------------------------------------------------------
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === false) return;
      if (key === 'text') node.textContent = String(value);
      else if (key === 'className') node.className = value;
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    });
    (children || []).forEach((child) => {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function readTheme() {
    try {
      const value = window.sessionStorage.getItem(THEME_KEY);
      return value === 'light' ? 'light' : 'dark';
    } catch (err) {
      return 'dark';
    }
  }

  function writeTheme(value) {
    try { window.sessionStorage.setItem(THEME_KEY, value); } catch (err) { /* storage blocked */ }
  }

  function newIdempotencyKey() {
    const c = window.crypto;
    if (c && typeof c.randomUUID === 'function') return 'aw-' + c.randomUUID();
    const bytes = new Uint8Array(16);
    if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    return 'aw-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function clockTime(iso) {
    const m = /T(\d{2}:\d{2}:\d{2})/.exec(String(iso || ''));
    return m ? m[1] + ' UTC' : '';
  }

  function short(value, n) {
    const s = String(value || '');
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function isEditable(target) {
    if (!target || target === document.body) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  async function api(method, path, opts) {
    const init = {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: Object.assign({ Accept: 'application/json' }, (opts && opts.headers) || {}),
    };
    if (opts && opts.body !== undefined) init.body = opts.body;
    let resp;
    try {
      resp = await fetch(API + path, init);
    } catch (err) {
      return { status: 0, body: null };
    }
    let body = null;
    try { body = await resp.json(); } catch (err) { body = null; }
    return { status: resp.status, body };
  }

  function errorText(body) {
    if (body && typeof body === 'object') return String(body.reason || body.error || '');
    return '';
  }

  // 403 from the proxy (or 503 "token not provisioned" from the sidecar) means the learner
  // has not granted proxy consent for this extension yet.
  function consentProblem(res) {
    if (res.status === 403) return true;
    if (res.status === 503) return /consent|token/i.test(errorText(res.body));
    return false;
  }

  function failureText(res, what) {
    if (res.status === 0) return 'Network error while contacting WebUI (' + what + ').';
    if (res.status === 401) return 'Your WebUI session has ended. Sign in again, then reload.';
    if (res.status === 502) return 'WebUI could not reach the Studio control sidecar (' + what + '). Start it, then reload.';
    if (res.status === 504) return 'The Studio control sidecar did not answer in time (' + what + ').';
    const detail = errorText(res.body);
    return 'Studio request failed (' + what + ', HTTP ' + res.status + ')' + (detail ? ': ' + detail : '.');
  }

  // ---- state --------------------------------------------------------------------------------
  const state = {
    open: true,
    view: 'focus',
    theme: readTheme(),
    railOpen: window.innerWidth >= 1280,
    railWide: window.innerWidth >= 1280,
    consent: 'unknown', // unknown | ok | missing
    consentReason: '',
    loadError: '',
    readiness: null,
    catalog: null,
    runs: new Map(),
    activeExercise: null,
    selectedRun: null,
    query: '',
    filter: 'all',
    split: 50,
    posting: false,
    runMessage: '',
    loaded: false,
  };
  const polling = new Set();

  // ---- shell --------------------------------------------------------------------------------
  const live = el('div', { className: 'aws-sr', role: 'status', 'aria-live': 'polite' });
  function announce(text) {
    live.textContent = '';
    window.setTimeout(() => { live.textContent = text; }, 30);
  }

  const skip = el('a', { className: 'aws-skip', href: '#aws-main', 'data-testid': 'skip-link', text: 'Skip to main content' });
  const railToggle = el('button', {
    type: 'button', className: 'aws-icon-btn', 'data-testid': 'rail-toggle',
    'aria-controls': 'aws-rail', 'aria-expanded': 'false', 'aria-label': 'Toggle navigation rail',
    title: 'Toggle navigation rail ([)', text: '☰',
  });
  const crumb = el('b', { text: VIEW_TITLES.focus });
  const switchButtons = {};
  const switcher = el('div', { className: 'aws-switcher', role: 'group', 'aria-label': 'Studio views' },
    [['focus', 'Agent Focus', 'Focus'], ['split', 'Agent + Code', 'Split'], ['catalog', 'Demo Catalog', 'Catalog']].map(([id, long, shortLabel]) => {
      const b = el('button', {
        type: 'button', className: 'aws-seg', 'data-testid': 'view-switch-' + id, 'aria-pressed': 'false', 'aria-label': long,
      }, [el('span', { className: 'aws-long', text: long }), el('span', { className: 'aws-short', 'aria-hidden': 'true', text: shortLabel })]);
      b.addEventListener('click', () => setView(id));
      switchButtons[id] = b;
      return b;
    }));
  const envPill = el('span', { className: 'aws-pill aws-pill-amber aws-secondary', text: 'Local rehearsal' });
  const releasePill = el('span', { className: 'aws-pill aws-secondary', text: 'release —' });
  const themeToggle = el('button', { type: 'button', className: 'aws-pill aws-pill-btn', 'data-testid': 'theme-toggle' });

  const topbar = el('header', { className: 'aws-topbar' }, [
    el('div', { className: 'aws-tb-left' }, [
      railToggle,
      el('span', { className: 'aws-wordmark', 'aria-hidden': 'true' }, ['Aether', el('span', { text: 'Works' })]),
      el('span', { className: 'aws-divider', 'aria-hidden': 'true' }),
      el('span', { className: 'aws-dot', 'aria-hidden': 'true' }),
      el('span', { className: 'aws-crumb' }, ['Studio / ', crumb]),
    ]),
    el('nav', { className: 'aws-tb-center', 'aria-label': 'Studio views' }, [switcher]),
    el('div', { className: 'aws-tb-right' }, [envPill, releasePill, themeToggle]),
  ]);

  // ---- rail ---------------------------------------------------------------------------------
  const railNavButtons = {};
  const railNav = el('nav', { className: 'aws-rail-nav', 'aria-label': 'Workspace' }, [
    el('p', { className: 'aws-label', text: 'Workspace' }),
    ...['focus', 'split', 'catalog', 'rehearsal'].map((id) => {
      const b = el('button', { type: 'button', className: 'aws-nav-btn', text: id === 'rehearsal' ? 'Rehearsal frame' : VIEW_TITLES[id] });
      b.addEventListener('click', () => { setView(id); if (!state.railWide) setRail(false); });
      railNavButtons[id] = b;
      return b;
    }),
  ]);
  const railExercise = el('div', { className: 'aws-rail-card' });
  const readinessList = el('ul', { className: 'aws-ready', 'aria-label': 'Readiness' });
  const readinessRefresh = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-xs', text: 'Check again' });
  const railRelease = el('p', { className: 'aws-meta' });
  const exitBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost', text: 'Open Hermes WebUI' });
  const rail = el('aside', { id: 'aws-rail', className: 'aws-rail', 'aria-label': 'Studio rail' }, [
    el('div', { className: 'aws-rail-head' }, [
      el('div', { className: 'aws-brand' }, ['Aether', el('span', { text: 'Works' })]),
      el('div', { className: 'aws-brand-sub', text: 'Studio · local rehearsal' }),
    ]),
    railNav,
    el('section', { className: 'aws-rail-section', 'aria-label': 'Active exercise' }, [
      el('p', { className: 'aws-label', text: 'Active exercise' }), railExercise,
    ]),
    el('section', { className: 'aws-rail-section', 'aria-label': 'Readiness' }, [
      el('div', { className: 'aws-row' }, [el('p', { className: 'aws-label', text: 'Readiness' }), readinessRefresh]),
      readinessList,
    ]),
    el('div', { className: 'aws-rail-foot' }, [railRelease, exitBtn]),
  ]);
  const backdrop = el('div', { className: 'aws-backdrop', hidden: true });

  // ---- notices ------------------------------------------------------------------------------
  const consentBox = el('div', { className: 'aws-notice aws-notice-rose', hidden: true });
  const errorBox = el('div', { className: 'aws-notice aws-notice-rose', role: 'alert', hidden: true });

  // ---- view: Agent Focus --------------------------------------------------------------------
  const focusTitle = el('strong', { className: 'aws-canvas-title' });
  const focusSub = el('div', { className: 'aws-mono-sub' });
  const focusContext = el('div', { className: 'aws-context-body' });
  const composerReason = el('p', { id: 'aws-composer-reason', className: 'aws-reason', 'data-testid': 'focus-composer-disabled-reason', text: 'Checking whether live authoring is available…' });
  const browseBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-primary', 'data-testid': 'focus-browse-demos', text: 'Browse demos' });
  const focusRehearsalBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost', text: 'Open rehearsal frame', hidden: true });
  const viewFocus = el('section', { className: 'aws-view aws-view-focus', 'data-testid': 'view-focus', 'aria-labelledby': 'aws-focus-h' }, [
    el('aside', { className: 'aws-context', 'aria-label': 'Exercise context' }, [
      el('p', { className: 'aws-label', text: 'Context' }), focusContext,
    ]),
    el('div', { className: 'aws-canvas' }, [
      el('div', { className: 'aws-canvas-head' }, [
        el('div', {}, [el('h2', { id: 'aws-focus-h', className: 'aws-sr', text: 'Agent Focus' }), focusTitle, focusSub]),
        el('span', { className: 'aws-pill aws-pill-neutral', text: 'agent: not connected' }),
      ]),
      el('div', { className: 'aws-stream' }, [
        el('div', { className: 'aws-bubble' }, [
          el('div', { className: 'aws-role', text: 'Studio' }),
          el('p', { text: 'Live agent authoring is not part of this release. Nothing here pretends to be a model: use the Demo Catalog to open a curated exercise and run its rehearsal, then review the stored draft in the read-only Workbench.' }),
        ]),
      ]),
      el('div', { className: 'aws-composer' }, [
        el('label', { className: 'aws-sr', for: 'aws-composer-input', text: 'Agent prompt (unavailable)' }),
        el('div', { className: 'aws-composer-row' }, [
          el('textarea', { id: 'aws-composer-input', className: 'aws-input', rows: '1', disabled: true, 'aria-describedby': 'aws-composer-reason', placeholder: 'Live authoring unavailable offline' }),
          el('button', { type: 'button', className: 'aws-btn aws-btn-primary', disabled: true, 'aria-describedby': 'aws-composer-reason', text: 'Send' }),
        ]),
        composerReason,
        el('div', { className: 'aws-actions' }, [browseBtn, focusRehearsalBtn]),
      ]),
    ]),
  ]);

  // ---- view: Agent + Code -------------------------------------------------------------------
  const splitIdentity = el('span', { className: 'aws-badge' });
  const splitIdentityRight = el('span', { className: 'aws-badge' });
  const splitLeft = el('div', { id: 'aws-split-left', className: 'aws-split-left' }, [
    el('div', { className: 'aws-pane-top' }, [el('span', { text: 'Agent' }), splitIdentity]),
    el('div', { className: 'aws-stream' }, [
      el('div', { className: 'aws-bubble' }, [
        el('div', { className: 'aws-role', text: 'Studio' }),
        el('p', { text: 'Agent authoring is not connected in this release; the active exercise stays selected while you switch views.' }),
      ]),
    ]),
  ]);
  const separator = el('div', {
    className: 'aws-split-handle', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical',
    'aria-label': 'Resize agent and code panes', 'aria-controls': 'aws-split-left',
    'aria-valuemin': String(SPLIT_MIN), 'aria-valuemax': String(SPLIT_MAX), 'aria-valuenow': '50',
  });
  const splitRight = el('div', { className: 'aws-split-right' }, [
    el('div', { className: 'aws-pane-top' }, [el('span', { text: 'Code' }), splitIdentityRight]),
    el('div', { className: 'aws-pane-body' }, [
      el('p', { className: 'aws-reason', 'data-testid': 'split-ide-unavailable-reason',
        text: 'The browser IDE is not installed in this release slice (it arrives with learner copies in slice B). Your active exercise is kept; nothing was changed.' }),
    ]),
  ]);
  const splitWrap = el('div', { className: 'aws-split' }, [splitLeft, separator, splitRight]);
  const viewSplit = el('section', { className: 'aws-view aws-view-split', 'data-testid': 'view-split', 'aria-label': 'Agent + Code' }, [splitWrap]);

  // ---- view: Demo Catalog -------------------------------------------------------------------
  const kpiPublished = el('div', { className: 'aws-kpi-val', text: '—' });
  const kpiRunnable = el('div', { className: 'aws-kpi-val', text: '—' });
  const kpiRepos = el('div', { className: 'aws-kpi-val', text: '—' });
  const kpis = el('div', { className: 'aws-kpis' }, [
    el('div', { className: 'aws-kpi', 'data-testid': 'kpi-published' }, [el('div', { className: 'aws-label', text: 'Published workshops' }), kpiPublished]),
    el('div', { className: 'aws-kpi', 'data-testid': 'kpi-live-runnable' }, [el('div', { className: 'aws-label', text: 'Live runnable' }), kpiRunnable]),
    el('div', { className: 'aws-kpi', 'data-testid': 'kpi-internal-repos' }, [el('div', { className: 'aws-label', text: 'Internal repos' }), kpiRepos]),
  ]);
  const search = el('input', {
    type: 'search', id: 'aws-cat-search', className: 'aws-input aws-search', 'data-testid': 'catalog-search',
    placeholder: 'Search by title, workshop or capability', autocomplete: 'off',
  });
  const filterButtons = {};
  const filterGroup = el('div', { className: 'aws-filters', role: 'group', 'aria-label': 'Filter catalog' },
    FILTERS.map((f) => {
      const b = el('button', { type: 'button', className: 'aws-filter', 'data-testid': f.testid, 'aria-pressed': 'false', text: f.label });
      b.addEventListener('click', () => { state.filter = f.id; renderCatalog(); });
      filterButtons[f.id] = b;
      return b;
    }));
  const resultCount = el('p', { className: 'aws-count', 'data-testid': 'catalog-result-count', role: 'status', 'aria-live': 'polite' });
  const grid = el('div', { className: 'aws-grid', 'aria-label': 'Catalog entries', role: 'list' });
  const viewCatalog = el('section', { className: 'aws-view aws-view-scroll aws-view-catalog', 'data-testid': 'view-catalog', 'aria-labelledby': 'aws-cat-h' }, [
    el('div', {}, [
      el('p', { className: 'aws-eyebrow', text: 'Demo catalog · this release' }),
      el('h2', { id: 'aws-cat-h', className: 'aws-h2', text: 'AetherWorks Demo Catalog' }),
      el('p', { className: 'aws-summary', text: 'Workshops and curated exercises packaged with this release. "Live demo" means launchable as a local rehearsal, not live inference.' }),
    ]),
    kpis,
    el('div', { className: 'aws-toolbar' }, [
      el('label', { className: 'aws-sr', for: 'aws-cat-search', text: 'Search the catalog' }),
      search, filterGroup,
    ]),
    resultCount,
    grid,
  ]);

  // ---- view: rehearsal frame ----------------------------------------------------------------
  const rehearsalHeading = el('h2', { className: 'aws-h3', tabindex: '-1', text: 'Live Demo Rehearsal' });
  const scenario = el('select', { id: 'aws-scenario', className: 'aws-select' });
  const runBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-primary', 'data-testid': 'run-button', 'aria-describedby': 'aws-run-reason', text: 'Run rehearsal' });
  const runReason = el('p', { id: 'aws-run-reason', className: 'aws-reason' });
  const runSlot = el('div', { className: 'aws-run-slot' });
  const rehearsalFacts = el('dl', { className: 'aws-facts' });
  const timelineList = el('ol', { className: 'aws-timeline', 'aria-label': 'Runs for this exercise, newest first' });
  const timelineEmpty = el('p', { className: 'aws-meta', text: 'No runs yet. Press Run to start one; browsing and copying prompts start nothing.' });
  const detail = el('div', { className: 'aws-detail-body' });
  const viewRehearsal = el('section', { className: 'aws-view aws-view-scroll aws-view-rehearsal', 'data-testid': 'view-rehearsal', 'aria-label': 'Live Demo Rehearsal' }, [
    el('div', { className: 'aws-banner', 'data-testid': 'rehearsal-banner', role: 'note' }, [
      el('span', { text: '⚠ Local rehearsal mode: deterministic worker (fake Hermes controller) with the template writer. This is not live inference, and nothing is ever sent.' }),
      el('span', { className: 'aws-mono', text: 'mode=rehearsal' }),
    ]),
    el('div', { className: 'aws-rh-toolbar' }, [
      el('div', { className: 'aws-row aws-wrap' }, [
        rehearsalHeading,
        el('label', { className: 'aws-label', for: 'aws-scenario', text: 'Scenario' }),
        scenario,
      ]),
    ]),
    el('div', { className: 'aws-rh-body' }, [
      el('div', { className: 'aws-trace' }, [
        runSlot,
        rehearsalFacts,
        el('h3', { className: 'aws-h4', text: 'Timeline' }),
        el('p', { className: 'aws-meta', text: 'Select a run to open its own stored draft and evidence in the read-only Workbench.' }),
        timelineEmpty,
        timelineList,
      ]),
      el('aside', { className: 'aws-detail', 'aria-label': 'Selected run' }, [
        el('h3', { className: 'aws-h4', text: 'Selected run' }),
        detail,
      ]),
    ]),
  ]);

  const views = { focus: viewFocus, split: viewSplit, catalog: viewCatalog, rehearsal: viewRehearsal };
  const main = el('main', { id: 'aws-main', className: 'aws-main', tabindex: '-1', 'aria-label': 'AetherWorks Studio' }, [
    consentBox, errorBox,
    el('div', { className: 'aws-stage' }, [viewFocus, viewSplit, viewCatalog, viewRehearsal]),
  ]);

  const root = el('div', {
    id: ROOT_ID, className: 'aws', 'data-testid': 'studio-root', 'data-theme': state.theme,
    'data-view': 'focus', 'data-rail': state.railOpen ? 'open' : 'closed',
  }, [skip, el('h1', { className: 'aws-sr', text: 'AetherWorks Studio' }), topbar, rail, backdrop, main, live]);

  const reopen = el('button', { type: 'button', id: 'aw-studio-toggle', className: 'aws-reopen', text: 'Studio' });

  // ---- chrome -------------------------------------------------------------------------------
  function setOpen(open) {
    state.open = open;
    root.hidden = !open;
    document.documentElement.classList.toggle(OPEN_CLASS, open);
    if (open) renderAll();
  }

  function setView(view) {
    if (!views[view]) return;
    state.view = view;
    renderChrome();
  }

  function setRail(open) {
    state.railOpen = open;
    renderChrome();
  }

  function renderChrome() {
    root.setAttribute('data-theme', state.theme);
    root.setAttribute('data-view', state.view);
    root.setAttribute('data-rail', state.railOpen ? 'open' : 'closed');
    rail.hidden = !state.railOpen;
    backdrop.hidden = !(state.railOpen && window.innerWidth < 900);
    railToggle.setAttribute('aria-expanded', String(state.railOpen));
    Object.entries(views).forEach(([id, node]) => { node.hidden = id !== state.view; });
    Object.entries(switchButtons).forEach(([id, b]) => b.setAttribute('aria-pressed', String(id === state.view)));
    Object.entries(railNavButtons).forEach(([id, b]) => {
      if (id === state.view) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    railNavButtons.rehearsal.hidden = !state.activeExercise;
    crumb.textContent = VIEW_TITLES[state.view];
    const next = state.theme === 'dark' ? 'light' : 'dark';
    themeToggle.textContent = next === 'light' ? 'Light' : 'Dark';
    themeToggle.setAttribute('aria-label', 'Switch to ' + next + ' theme');
  }

  // ---- data ---------------------------------------------------------------------------------
  function entries() {
    return (state.catalog && Array.isArray(state.catalog.entries)) ? state.catalog.entries : [];
  }

  function cardKey(entry) {
    return entry.exercise_id || entry.workshop_id;
  }

  function activeEntry() {
    return entries().find((e) => e.exercise_id && e.exercise_id === state.activeExercise) || null;
  }

  function kpiValue(name) {
    const k = state.catalog && state.catalog.kpis ? state.catalog.kpis[name] : undefined;
    if (k && typeof k === 'object') return k;
    return { value: k === undefined ? null : k };
  }

  function sortedRuns() {
    return Array.from(state.runs.values()).sort((a, b) => String(acceptedAt(b)).localeCompare(String(acceptedAt(a))));
  }

  function acceptedAt(run) {
    return (run.timestamps && run.timestamps.accepted_at) || run.accepted_at || run._seen || '';
  }

  function upsertRun(run) {
    if (!run || typeof run.run_id !== 'string') return null;
    const prev = state.runs.get(run.run_id);
    const merged = Object.assign({}, prev || { _seen: new Date().toISOString() }, run);
    state.runs.set(run.run_id, merged);
    return merged;
  }

  async function refreshAll() {
    const [ready, cat, list] = await Promise.all([
      api('GET', 'readiness'), api('GET', 'catalog'), api('GET', 'runs?limit=50'),
    ]);
    const denied = [ready, cat, list].find(consentProblem);
    if (denied) {
      state.consent = 'missing';
      state.consentReason = errorText(denied.body) || 'proxy consent required';
      state.loadError = '';
      state.loaded = true;
      renderAll();
      return;
    }
    state.consent = 'ok';
    const problems = [];
    if (ready.status === 200 && ready.body) state.readiness = ready.body;
    else problems.push(failureText(ready, 'readiness'));
    if (cat.status === 200 && cat.body) state.catalog = cat.body;
    else problems.push(failureText(cat, 'catalog'));
    if (list.status === 200 && list.body) {
      const runs = Array.isArray(list.body) ? list.body : (list.body.runs || []);
      runs.forEach(upsertRun);
      // Restore the active exercise and run from the newest stored run (T-A35).
      const newest = runs[0];
      if (newest && !state.activeExercise) state.activeExercise = newest.exercise_id || null;
      if (newest && !state.selectedRun) state.selectedRun = newest.run_id;
      runs.filter((r) => !TERMINAL.has(r.status)).forEach((r) => poll(r.run_id));
    } else {
      problems.push(failureText(list, 'runs'));
    }
    state.loadError = problems.join(' ');
    state.loaded = true;
    renderAll();
  }

  async function refreshReadiness() {
    const res = await api('GET', 'readiness');
    if (consentProblem(res)) { state.consent = 'missing'; state.consentReason = errorText(res.body); }
    else if (res.status === 200 && res.body) { state.consent = 'ok'; state.readiness = res.body; }
    renderAll();
  }

  // ---- render: notices, rail, focus, split --------------------------------------------------
  function renderNotices() {
    const missing = state.consent === 'missing';
    consentBox.hidden = !missing;
    if (missing) {
      if (!consentBox.hasAttribute('data-testid')) consentBox.setAttribute('data-testid', 'studio-consent-required');
      consentBox.replaceChildren(
        el('strong', { text: 'Run unavailable: the Studio has no proxy consent yet.' }),
        el('p', { text: 'WebUI only forwards Studio requests to its control sidecar after you grant proxy consent for "aetherworks-studio" in Settings → Extensions (a WebUI password must be set). Until then nothing can be started. Server reason: ' + (state.consentReason || 'consent required') + '.' }),
      );
    } else {
      consentBox.removeAttribute('data-testid');
      consentBox.replaceChildren();
    }
    errorBox.hidden = !state.loadError;
    errorBox.textContent = state.loadError;
  }

  function renderRail() {
    const r = state.readiness;
    const release = r && r.release_id ? r.release_id : (state.catalog && state.catalog.release_id) || null;
    releasePill.textContent = 'release ' + (release ? short(release, 18) : '—');
    railRelease.textContent = release ? 'Release ' + release : 'Release not known yet.';
    const entry = activeEntry();
    railExercise.replaceChildren(...(state.activeExercise ? [
      el('strong', { text: entry ? entry.title : state.activeExercise }),
      el('span', { className: 'aws-mono-sub', text: state.activeExercise + (entry ? ' · ' + entry.workshop_id : '') }),
      el('span', { className: 'aws-pill aws-pill-amber', text: 'mode: rehearsal' }),
    ] : [el('span', { className: 'aws-meta', text: 'None yet. Pick an exercise in the Demo Catalog.' })]));

    if (!state.loaded) {
      readinessList.replaceChildren(el('li', { className: 'aws-meta', text: 'Checking readiness…' }));
      return;
    }
    readinessList.replaceChildren(...AREAS.map(([area, label]) => {
      let st = 'error';
      let reason = 'Unknown: the Studio control service is not reachable.';
      if (state.consent === 'missing') {
        reason = 'Unknown until proxy consent is granted.';
      } else if (r && r[area]) {
        st = ['ready', 'disabled', 'error'].includes(r[area].state) ? r[area].state : 'error';
        reason = st === 'ready' ? 'ready' : (r[area].repair || r[area].code || st);
      }
      return el('li', { className: 'aws-ready-item', 'data-testid': 'readiness-' + area, 'data-state': st }, [
        el('span', { className: 'aws-ready-mark aws-ready-' + st, 'aria-hidden': 'true', text: st === 'ready' ? '●' : (st === 'disabled' ? '○' : '✕') }),
        el('span', { className: 'aws-ready-label', text: label + ': ' }),
        el('span', { className: 'aws-ready-state', text: st === 'ready' ? 'ready' : st + ' — ' + reason }),
      ]);
    }));
  }

  function renderFocusSplit() {
    const entry = activeEntry();
    const name = entry ? entry.title : (state.activeExercise || 'No exercise selected');
    focusTitle.textContent = 'Session: ' + name;
    focusSub.textContent = state.activeExercise
      ? state.activeExercise + ' · starter ' + short(entry && (entry.starter_revision || entry.subject_revision), 12) + ' · read-only starter'
      : 'Pick an exercise in the Demo Catalog to make it active.';
    focusContext.replaceChildren(...(state.activeExercise ? [
      el('strong', { text: name }),
      el('p', { className: 'aws-meta', text: entry ? entry.summary : '' }),
      el('p', { className: 'aws-mono-sub', text: 'workshop ' + (entry ? entry.workshop_id : '—') }),
    ] : [el('p', { className: 'aws-meta', text: 'No active exercise.' })]));
    focusRehearsalBtn.hidden = !state.activeExercise;
    const identity = state.activeExercise ? state.activeExercise : 'no exercise selected';
    splitIdentity.textContent = identity;
    splitIdentityRight.textContent = identity;

    const r = state.readiness;
    let reason;
    if (state.consent === 'missing') {
      reason = 'Live authoring is unavailable: the Studio has no proxy consent yet, and live models are not part of this release.';
    } else if (r && r.authoring) {
      const a = r.authoring.repair || r.authoring.code || r.authoring.state;
      const l = r.live ? (r.live.repair || r.live.code || r.live.state) : 'not configured';
      reason = 'Live authoring is unavailable offline (authoring: ' + a + '; live models: ' + l + '). Browse the demos to run a local rehearsal instead.';
    } else if (state.loaded) {
      reason = 'Live authoring is unavailable: Studio readiness could not be read.';
    } else {
      reason = 'Live authoring is unavailable while Studio checks readiness.';
    }
    composerReason.textContent = reason;
  }

  // ---- render: catalog ----------------------------------------------------------------------
  function matches(entry, q) {
    if (!q) return true;
    const hay = [entry.title, entry.summary, entry.label, entry.workshop_id, entry.exercise_id,
      entry.kind, entry.maturity, entry.mode].concat(entry.capabilities || []).join(' ').toLowerCase();
    return q.split(/\s+/).every((word) => hay.includes(word));
  }

  function starterPrompt(entry) {
    if (entry.exercise_id) {
      return 'In AetherWorks Studio, open the "' + entry.title + '" exercise (' + entry.exercise_id
        + ', workshop ' + entry.workshop_id + '). Explain what its local rehearsal run does, what it stores, '
        + 'and what I should check in the read-only Workbench before any human review.';
    }
    return 'Summarise the "' + entry.title + '" workshop (' + entry.workshop_id + '): what it teaches, '
      + 'what it needs on this machine, and where I should start.';
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      const area = el('textarea', { className: 'aws-offscreen', 'aria-hidden': 'true', readonly: true });
      area.value = text;
      root.appendChild(area);
      area.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      area.remove();
      return ok;
    }
  }

  function kindLabel(entry) {
    if (entry.kind === 'live-demo') return 'Live demo · rehearsal';
    if (entry.kind === 'starter') return 'Starter';
    return 'Workshop';
  }

  function card(entry) {
    const key = cardKey(entry);
    const titleId = 'aws-card-' + key.replace(/[^A-Za-z0-9_-]/g, '-');
    const copyBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-sm', 'data-testid': 'card-copy-prompt', text: 'Copy prompt' });
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(starterPrompt(entry));
      copyBtn.textContent = ok ? 'Copied' : 'Copy failed';
      announce(ok ? 'Prompt copied to the clipboard. Nothing was started.' : 'Copy failed. Select the text manually.');
      window.setTimeout(() => { copyBtn.textContent = 'Copy prompt'; }, 1500);
    });
    const actions = [];
    if (entry.launchable && entry.exercise_id && state.consent === 'ok') {
      const launch = el('button', { type: 'button', className: 'aws-btn aws-btn-primary aws-btn-sm', 'data-testid': 'card-launch', text: 'Launch rehearsal' });
      launch.addEventListener('click', () => openRehearsal(entry.exercise_id));
      actions.push(launch);
    } else {
      actions.push(el('p', { className: 'aws-reason', 'data-testid': 'card-disabled-reason',
        text: entry.disabled_reason || (entry.launchable ? 'Run unavailable: proxy consent missing.' : 'Cannot run in this release.') }));
    }
    actions.push(copyBtn);
    const maturity = String(entry.maturity || 'unknown');
    return el('article', {
      className: 'aws-card', role: 'listitem', tabindex: '0', 'aria-labelledby': titleId,
      'data-testid': 'catalog-card-' + key,
    }, [
      el('div', { className: 'aws-card-top' }, [
        el('span', { className: 'aws-eyebrow', text: entry.label || entry.workshop_id }),
        el('span', { className: 'aws-row aws-gap-sm' }, [
          el('span', { className: 'aws-pill ' + (maturity === 'built' ? 'aws-pill-teal' : maturity === 'planned' ? 'aws-pill-neutral' : 'aws-pill-amber'), text: maturity }),
          el('span', { className: 'aws-pill ' + (entry.kind === 'live-demo' ? 'aws-pill-teal' : 'aws-pill-neutral'), text: kindLabel(entry) }),
        ]),
      ]),
      el('h3', { id: titleId, className: 'aws-card-title', text: entry.title }),
      el('p', { className: 'aws-summary', text: entry.summary || '' }),
      el('div', { className: 'aws-chips' }, (entry.capabilities || []).map((c) => el('span', { className: 'aws-chip', text: c }))),
      el('div', { className: 'aws-card-meta' }, [
        el('span', { className: 'aws-badge', text: entry.workshop_id }),
        el('span', { text: entry.mode ? 'mode: ' + entry.mode : 'no run mode' }),
      ]),
      el('div', { className: 'aws-card-actions' }, actions),
    ]);
  }

  function renderCatalog() {
    Object.entries(filterButtons).forEach(([id, b]) => b.setAttribute('aria-pressed', String(id === state.filter)));
    if (search.value !== state.query) search.value = state.query;
    if (state.consent === 'missing') {
      [kpiPublished, kpiRunnable, kpiRepos].forEach((k) => { k.textContent = '—'; });
      resultCount.textContent = 'Catalog unavailable until proxy consent is granted.';
      grid.replaceChildren();
      return;
    }
    if (!state.catalog) {
      resultCount.textContent = state.loaded ? 'Catalog unavailable.' : 'Loading catalog…';
      grid.replaceChildren();
      return;
    }
    const published = kpiValue('published');
    const runnable = kpiValue('live_runnable');
    const repos = kpiValue('internal_repos');
    kpiPublished.textContent = published.value === null || published.value === undefined ? 'unknown' : String(published.value);
    kpiRunnable.textContent = runnable.value === null || runnable.value === undefined ? 'unknown' : String(runnable.value);
    kpiRepos.textContent = repos.value === null || repos.value === undefined ? (repos.reason || 'not configured') : String(repos.value);

    const all = entries();
    const q = state.query.trim().toLowerCase();
    const filter = FILTERS.find((f) => f.id === state.filter) || FILTERS[0];
    const shown = all.filter((e) => filter.test(e) && matches(e, q));
    resultCount.textContent = 'Showing ' + shown.length + ' of ' + all.length + ' entries'
      + (q ? ' matching "' + state.query.trim() + '"' : '') + (filter.id !== 'all' ? ' · filter: ' + filter.label : '') + '.';
    if (!shown.length) {
      const reset = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-sm', text: 'Clear search and filter' });
      reset.addEventListener('click', () => { state.query = ''; state.filter = 'all'; renderCatalog(); search.focus(); });
      grid.replaceChildren(el('div', { className: 'aws-empty' }, [
        el('p', { text: 'No catalog entries match. Other entries are still available.' }), reset,
      ]));
      return;
    }
    grid.replaceChildren(...shown.map(card));
  }

  // ---- render: rehearsal --------------------------------------------------------------------
  function stepsFor(run) {
    const ts = run.timestamps || run;
    const steps = [{ label: 'Fixture selected', at: ts.queued_at || ts.accepted_at }];
    if (ts.running_at) steps.push({ label: 'Job running', at: ts.running_at });
    if (run.status === 'awaiting_review') steps.push({ label: 'Awaiting review', at: ts.finished_at });
    else if (run.status === 'failed') steps.push({ label: 'Run failed — ' + (run.reason || run.error_code || 'no reason recorded'), at: ts.finished_at, bad: true });
    else if (run.status === 'interrupted') steps.push({ label: 'Interrupted — run again', at: ts.finished_at, bad: true });
    return steps;
  }

  const timelineItems = new Map(); // run_id -> {li, button, steps, meta}

  function timelineItem(run) {
    let item = timelineItems.get(run.run_id);
    if (!item) {
      const button = el('button', { type: 'button', className: 'aws-tl-item', 'data-testid': 'timeline-item-' + run.run_id });
      const meta = el('span', { className: 'aws-tl-meta' });
      const steps = el('span', { className: 'aws-tl-steps' });
      button.append(meta, steps);
      button.addEventListener('click', () => selectRun(run.run_id));
      item = { li: el('li', {}, [button]), button, steps, meta };
      timelineItems.set(run.run_id, item);
    }
    item.meta.textContent = run.run_id + ' · ' + (run.mode || 'rehearsal') + ' · ' + (clockTime(acceptedAt(run)) || 'just now');
    const signature = JSON.stringify([run.status, run.timestamps, run.reason]);
    if (item.steps.getAttribute('data-sig') !== signature) {
      item.steps.setAttribute('data-sig', signature);
      const parts = [];
      stepsFor(run).forEach((s, i) => {
        if (i) parts.push(el('span', { className: 'aws-tl-arrow', 'aria-hidden': 'true', text: ' → ' }));
        parts.push(el('span', { className: 'aws-tl-step' + (s.bad ? ' aws-tl-bad' : ''), text: s.label }));
        if (s.at) parts.push(el('span', { className: 'aws-tl-time', text: ' ' + clockTime(s.at) }));
      });
      item.steps.replaceChildren(...parts);
    }
    item.button.setAttribute('data-status', String(run.status || ''));
    if (state.selectedRun === run.run_id) item.button.setAttribute('aria-current', 'true');
    else item.button.removeAttribute('aria-current');
    return item;
  }

  function runInProgress() {
    return sortedRuns().some((r) => !TERMINAL.has(r.status));
  }

  function renderRunControl() {
    if (state.consent === 'missing') {
      runSlot.replaceChildren(el('p', { className: 'aws-reason aws-reason-rose', text: 'Run unavailable: grant proxy consent for "aetherworks-studio" in Settings → Extensions, then reload.' }));
      return;
    }
    const entry = activeEntry();
    const ready = state.readiness && state.readiness.rehearsal;
    let blocked = '';
    let busy = false;
    if (!state.loaded) blocked = 'Checking readiness…';
    else if (!entry) blocked = 'Pick a runnable exercise in the Demo Catalog.';
    else if (!ready) blocked = 'Rehearsal readiness is unknown; use "Check again" in the rail.';
    else if (ready.state !== 'ready') blocked = 'Runner unavailable: ' + (ready.repair || ready.code || ready.state) + '.';
    else if (!entry.launchable) blocked = entry.disabled_reason || 'This exercise cannot run in this release.';
    else if (state.posting) { busy = true; blocked = 'Starting the run…'; }
    else if (runInProgress()) { busy = true; blocked = 'A run is in progress; wait until it finishes.'; }
    // Static reasons use `disabled`; a run in flight uses aria-disabled so keyboard focus stays.
    runBtn.disabled = Boolean(blocked) && !busy;
    if (busy) runBtn.setAttribute('aria-disabled', 'true');
    else runBtn.removeAttribute('aria-disabled');
    runReason.textContent = state.runMessage || blocked || 'Starts one curated run of fixture priya-001 for persona pd-priya. Nothing is sent.';
    if (runSlot.firstChild !== runBtn) runSlot.replaceChildren(runBtn, runReason);
  }

  function renderRehearsal() {
    const runnable = entries().filter((e) => e.exercise_id && e.kind === 'live-demo');
    const options = runnable.map((e) => e.exercise_id).join('|');
    if (scenario.getAttribute('data-options') !== options) {
      scenario.setAttribute('data-options', options);
      scenario.replaceChildren(...(runnable.length ? runnable.map((e) => el('option', { value: e.exercise_id, text: e.title })) : [el('option', { value: '', text: 'No runnable exercise' })]));
    }
    if (state.activeExercise && scenario.value !== state.activeExercise) scenario.value = state.activeExercise;
    const entry = activeEntry();
    rehearsalFacts.replaceChildren(...[
      ['Exercise', state.activeExercise || '—'], ['Fixture', 'priya-001'], ['Persona', 'pd-priya'],
      ['Controller / writer', 'fake Hermes (deterministic) / template'],
      ['Starter revision', entry ? short(entry.starter_revision || entry.subject_revision, 16) : '—'],
    ].flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { className: 'aws-mono', text: v })]));
    renderRunControl();

    const runs = sortedRuns().filter((r) => !state.activeExercise || r.exercise_id === state.activeExercise || !r.exercise_id);
    timelineEmpty.hidden = runs.length > 0;
    const wanted = runs.map((r) => timelineItem(r).li);
    const current = Array.from(timelineList.children);
    if (wanted.length !== current.length || wanted.some((li, i) => current[i] !== li)) {
      // Reorder without recreating nodes, so a focused item keeps focus.
      wanted.forEach((li, i) => {
        if (timelineList.children[i] !== li) timelineList.insertBefore(li, timelineList.children[i] || null);
      });
      Array.from(timelineList.children).slice(wanted.length).forEach((li) => li.remove());
    }
    renderDetail();
  }

  function renderDetail() {
    const run = state.selectedRun ? state.runs.get(state.selectedRun) : null;
    if (!run) {
      detail.replaceChildren(el('p', { className: 'aws-meta', text: 'No run selected.' }));
      return;
    }
    const refs = Array.isArray(run.policy_refs) ? run.policy_refs : [];
    const rows = [
      ['Run', run.run_id], ['Status', String(run.status || '').replace(/_/g, ' ')],
      ['Mode', run.mode], ['Controller', run.controller], ['Writer', run.writer],
      ['Job', run.job_id], ['Draft', run.draft_id], ['Artifact hash', run.artifact_hash],
      ['Fixture hash', run.fixture_hash], ['Release', run.release_id],
    ].concat(refs.map((p) => [p.id, 'v' + p.version + ' · ' + p.hash]));
    detail.replaceChildren(
      el('dl', { className: 'aws-facts' }, rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { className: 'aws-mono', text: v === undefined || v === null || v === '' ? '—' : String(v) })])),
      el('p', { className: 'aws-meta', text: 'Verification: not checked. Independent checks arrive in a later slice; a run is never graded here.' }),
    );
  }

  function renderAll() {
    renderChrome();
    renderNotices();
    renderRail();
    renderFocusSplit();
    renderCatalog();
    renderRehearsal();
  }

  // ---- actions ------------------------------------------------------------------------------
  function openRehearsal(exerciseId) {
    if (exerciseId) state.activeExercise = exerciseId;
    const newest = sortedRuns().find((r) => r.exercise_id === state.activeExercise);
    if (newest && (!state.selectedRun || (state.runs.get(state.selectedRun) || {}).exercise_id !== state.activeExercise)) state.selectedRun = newest.run_id;
    state.view = 'rehearsal';
    renderAll();
    rehearsalHeading.focus();
  }

  async function startRun() {
    if (runBtn.disabled || runBtn.getAttribute('aria-disabled') === 'true') return;
    const entry = activeEntry();
    const revision = entry && (entry.starter_revision || entry.subject_revision);
    if (!entry || !revision) return;
    state.posting = true;
    state.runMessage = '';
    renderRunControl();
    const res = await api('POST', 'runs', {
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': newIdempotencyKey() },
      body: JSON.stringify({ exercise_id: entry.exercise_id, subject_revision: revision, mode: 'rehearsal' }),
    });
    state.posting = false;
    if ((res.status === 202 || res.status === 200) && res.body && res.body.run_id) {
      upsertRun({
        run_id: res.body.run_id, status: res.body.status || 'queued', exercise_id: res.body.exercise_id || entry.exercise_id,
        mode: res.body.mode, controller: res.body.controller, writer: res.body.writer, release_id: res.body.release_id,
      });
      state.selectedRun = res.body.run_id;
      announce('Run ' + res.body.run_id + ' accepted: fixture selected.');
      renderAll();
      poll(res.body.run_id);
      return;
    }
    if (consentProblem(res) && res.status === 403 && /consent/i.test(errorText(res.body))) {
      state.consent = 'missing';
      state.consentReason = errorText(res.body);
    } else if (res.status === 409 && res.body && res.body.error === 'stale_revision') {
      state.runMessage = 'The starter changed since the catalog loaded. The catalog was refreshed; press Run again.';
      const cat = await api('GET', 'catalog');
      if (cat.status === 200 && cat.body) state.catalog = cat.body;
    } else if (res.status === 409 && res.body && res.body.error === 'runner_busy') {
      state.runMessage = 'The runner is busy with another run; nothing new was started. Try again when it finishes.';
    } else if (res.status === 503) {
      state.runMessage = 'Runner unavailable: ' + (errorText(res.body) || 'start the runner and retry') + '. Nothing was started.';
    } else {
      state.runMessage = failureText(res, 'start run') + ' Check the timeline before trying again.';
      refreshRuns();
    }
    announce(state.runMessage || 'Run unavailable.');
    renderAll();
  }

  async function refreshRuns() {
    const res = await api('GET', 'runs?limit=50');
    if (res.status === 200 && res.body) {
      const runs = Array.isArray(res.body) ? res.body : (res.body.runs || []);
      runs.forEach(upsertRun);
      runs.filter((r) => !TERMINAL.has(r.status)).forEach((r) => poll(r.run_id));
      renderRehearsal();
    }
  }

  function poll(runId) {
    if (polling.has(runId)) return;
    polling.add(runId);
    let delay = POLL_MS;
    const tick = async () => {
      const res = await api('GET', 'runs/' + encodeURIComponent(runId));
      if (res.status === 200 && res.body) {
        delay = POLL_MS;
        const run = upsertRun(res.body);
        if (run && TERMINAL.has(run.status)) {
          polling.delete(runId);
          const last = stepsFor(run).slice(-1)[0];
          announce('Run ' + runId + ': ' + last.label + '.');
          renderRehearsal();
          return;
        }
        renderRehearsal();
      } else if (res.status === 404) {
        polling.delete(runId);
        return;
      } else {
        delay = Math.min(delay * 2, 5000);
      }
      window.setTimeout(tick, delay);
    };
    window.setTimeout(tick, POLL_MS);
  }

  async function selectRun(runId) {
    state.selectedRun = runId;
    renderRehearsal();
    // Display fields come from this run's own record, read fresh (contract §4).
    const res = await api('GET', 'runs/' + encodeURIComponent(runId));
    let run = state.runs.get(runId);
    if (res.status === 200 && res.body && res.body.run_id === runId) run = upsertRun(res.body);
    if (!run || state.selectedRun !== runId) return;
    renderRehearsal();
    document.dispatchEvent(new CustomEvent('aetherworks:select-job', {
      detail: {
        run_id: run.run_id, job_id: run.job_id || null, mode: run.mode || null,
        controller: run.controller || null, writer: run.writer || null,
      },
    }));
  }

  // ---- split separator ----------------------------------------------------------------------
  function setSplit(value) {
    state.split = Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, Math.round(value)));
    splitWrap.style.setProperty('--aws-split', state.split + '%');
    separator.setAttribute('aria-valuenow', String(state.split));
    separator.setAttribute('aria-valuetext', 'Agent pane ' + state.split + ' percent');
  }

  separator.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 5;
    let next = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = state.split - step;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = state.split + step;
    else if (e.key === 'Home') next = SPLIT_MIN;
    else if (e.key === 'End') next = SPLIT_MAX;
    if (next === null) return;
    e.preventDefault();
    setSplit(next);
  });
  separator.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    separator.setPointerCapture(e.pointerId);
    separator.classList.add('aws-dragging');
  });
  separator.addEventListener('pointermove', (e) => {
    if (!separator.hasPointerCapture(e.pointerId)) return;
    const rect = splitWrap.getBoundingClientRect();
    if (rect.width > 0) setSplit(((e.clientX - rect.left) / rect.width) * 100);
  });
  const endDrag = (e) => {
    if (separator.hasPointerCapture(e.pointerId)) separator.releasePointerCapture(e.pointerId);
    separator.classList.remove('aws-dragging');
  };
  separator.addEventListener('pointerup', endDrag);
  separator.addEventListener('pointercancel', endDrag);

  // ---- wiring -------------------------------------------------------------------------------
  skip.addEventListener('click', (e) => {
    e.preventDefault(); // a fragment href would navigate away under WebUI's <base href>
    main.focus();
  });
  railToggle.addEventListener('click', () => setRail(!state.railOpen));
  backdrop.addEventListener('click', () => { setRail(false); railToggle.focus(); });
  themeToggle.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    writeTheme(state.theme);
    renderChrome();
  });
  exitBtn.addEventListener('click', () => { setOpen(false); reopen.focus(); });
  reopen.addEventListener('click', () => { setOpen(true); railToggle.focus(); });
  readinessRefresh.addEventListener('click', () => refreshReadiness());
  browseBtn.addEventListener('click', () => { setView('catalog'); search.focus(); });
  focusRehearsalBtn.addEventListener('click', () => openRehearsal(null));
  search.addEventListener('input', () => { state.query = search.value; renderCatalog(); });
  scenario.addEventListener('change', () => { if (scenario.value) openRehearsal(scenario.value); });
  runBtn.addEventListener('click', () => { startRun(); });

  document.addEventListener('keydown', (e) => {
    if (!state.open || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape' && state.railOpen && !state.railWide) {
      setRail(false);
      railToggle.focus();
      return;
    }
    if (isEditable(e.target)) return;
    if (e.key === '[') {
      e.preventDefault();
      setRail(!state.railOpen);
    } else if (e.key === '\\') {
      e.preventDefault();
      setView(state.view === 'split' ? 'focus' : 'split');
    }
  });

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      const wide = window.innerWidth >= 1280;
      if (wide !== state.railWide) {
        state.railWide = wide;
        state.railOpen = wide;
      }
      renderChrome();
    }, 100);
  });

  setSplit(50);
  document.body.appendChild(reopen);
  document.body.appendChild(root);
  setOpen(true);
  refreshAll();
})();
