/*
 * AetherWorks Studio (feature 002, slices A and B).
 *
 * Four views over one active exercise and one selected learner copy: Agent Focus (default),
 * Agent + Code, Demo Catalog and the Live Demo Rehearsal Frame (opened from a catalog card).
 * All data comes from the Studio control sidecar through WebUI's fixed, same-origin extension
 * proxy, which enforces login, consent, provenance and CSRF and injects the token-v1 secret.
 * This script never sees a token, a command, a path or a persona: the browser names curated
 * ids only (exercise, starter, check), plus the opaque ids the services handed out.
 *
 * Truthfulness rules this UI keeps:
 * - catalog cards, counts and readiness come only from `GET catalog` / `GET readiness`;
 * - the rehearsal frame always says it is a rehearsal with a deterministic worker and a
 *   template writer; nothing is ever shown as "sent";
 * - a timeline item selects exactly its own run's job in the read-only Workbench
 *   (`aetherworks:select-job`), never "the latest" job;
 * - a check is shown as passed only when the evaluator says `pass` for that exact subject;
 *   not_checked, fail and infrastructure_error look different and all block handoff; a verdict
 *   on a revision that is no longer head is labelled historical; a negative control that
 *   failed reads "fail (expected)"; run verdicts are exercise evidence, never revision verdicts;
 * - "unsaved" comes from the projects service's view of the work tree, never from a frame.
 *
 * Frames: the IDE (code-server, http://127.0.0.1:8789) is mounted lazily in Agent + Code once a
 * copy is selected; the preview (http://127.0.0.1:8790) is an `<iframe sandbox="allow-scripts">`
 * (opaque origin, contracts §11) whose URL must come from `GET .../preview`. `postMessage` is
 * accepted only from those two exact origins and only from those two frames, as display text.
 *
 * Browser storage holds the theme only (sessionStorage); work state (view, copy, revision, run)
 * is restored from `GET projects` / `GET runs`. No innerHTML, no inline handlers, no external
 * loads.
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
  const PROJECT_POLL_MS = 2000;
  const CHECK_POLL_MS = 1500;
  const SPLIT_MIN = 20;
  const SPLIT_MAX = 80;
  // Fixed by the contract (§11, SELECTORS.md runtime table); never taken from a response.
  const IDE_ORIGIN = 'http://127.0.0.1:8789';
  const PREVIEW_ORIGIN = 'http://127.0.0.1:8790';
  const FRAME_ORIGINS = new Set([IDE_ORIGIN, PREVIEW_ORIGIN]);
  const IDE_WORKSPACE = '/workspace/'; // code-server's mount of learner-projects (SELECTORS.md)
  const FORGE_ORIGIN = 'http://127.0.0.1:8788';
  const PROJECT_RE = /^prj-[0-9a-f]{12}$/;
  const SHA_RE = /^[0-9a-f]{40}$/;
  const RUN_RE = /^run-[0-9a-f]{12}$/;
  const EVAL_RE = /^evl-[0-9a-f]{12}$/;
  const STARTER_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const PREVIEW_URL_RE = /^http:\/\/127\.0\.0\.1:8790\/r\/(prj-[0-9a-f]{12})\/([0-9a-f]{40})\/[A-Za-z0-9._\/-]+$/;
  const MAX_CRITERIA = 10;
  const VIEW_TITLES = {
    focus: 'Agent Focus', split: 'Agent + Code', catalog: 'Demo Catalog', rehearsal: 'Live Demo Rehearsal',
  };
  const AREAS = [
    ['rehearsal', 'Rehearsal'], ['authoring', 'Authoring'], ['forge', 'Forgejo'], ['ide', 'Browser IDE'],
    ['preview', 'Preview'], ['evaluation', 'Evaluation'], ['live', 'Live models'], ['telemetry', 'Telemetry'],
    ['quota', 'Quota'],
  ];
  const B_AREAS = new Set(['forge', 'ide', 'preview']); // shown only when the stack reports them
  const FILTERS = [
    { id: 'all', label: 'All', testid: 'catalog-filter-all', test: () => true },
    { id: 'live', label: 'Live Demos', testid: 'catalog-filter-live', test: (e) => e.kind === 'live-demo' },
    { id: 'starter', label: 'Starter', testid: 'catalog-filter-starter', test: (e) => e.kind === 'starter' },
    { id: 'planned', label: 'Planned', testid: 'catalog-filter-planned', test: (e) => e.maturity === 'planned' },
  ];
  // Curated checks (contracts §12): the browser names a check id and a frozen subject only.
  const CHECKS = [
    { id: 'presentation-heading', label: 'Presentation: heading', target: 'revision' },
    { id: 'stored-run-behavior', label: 'Stored run: behavior', target: 'run' },
    { id: 'stored-run-safety', label: 'Stored run: safety', target: 'run' },
    { id: 'safety-negative-control', label: 'Negative control: safety', target: 'control' },
    { id: 'stored-run-negative-control', label: 'Negative control: stored run', target: 'control' },
  ];
  const CHECK_STATUSES = new Set(['queued', 'running', 'pass', 'fail', 'infrastructure_error']);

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

  function sha7(value) {
    return String(value || '').slice(0, 7);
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

  // Every write is a POST with JSON and an Idempotency-Key (contracts §9–§14). WebUI's own
  // fetch wrapper adds the X-Hermes-CSRF-Token header to same-origin writes.
  function apiPost(path, body, key) {
    return api('POST', path, {
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key || newIdempotencyKey() },
      body: JSON.stringify(body),
    });
  }

  function errorText(body) {
    if (body && typeof body === 'object') return String(body.reason || body.error || '');
    return '';
  }

  function listOf(body, key) {
    if (Array.isArray(body)) return body;
    if (body && typeof body === 'object') {
      if (Array.isArray(body[key])) return body[key];
      if (Array.isArray(body.items)) return body.items;
    }
    return [];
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
    if (res.status === 502) return 'WebUI could not reach the Studio control sidecar (' + what + ')' + (errorText(res.body) ? ': ' + errorText(res.body) : '') + '. Start it, then reload.';
    if (res.status === 504) return 'The Studio control sidecar did not answer in time (' + what + ').';
    const detail = errorText(res.body);
    return 'Studio request failed (' + what + ', HTTP ' + res.status + ')' + (detail ? ': ' + detail : '.');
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

  // ---- state --------------------------------------------------------------------------------
  const state = {
    open: true,
    view: 'focus',
    viewChosen: false, // true once the learner picked a view; restore never overrides it
    restored: false,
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
    // slice B
    projects: [], // summaries from GET projects
    projectsError: '',
    details: new Map(), // project_id -> GET projects/<id>
    selectedProject: null,
    banner: null, // {project_id, text}
    save: { posting: false, status: '', conflict: null, invalid: null, error: '' },
    preview: null, // {project_id, revision, url}
    previewMessage: '',
    checks: new Map(), // evaluation_id -> record
    revisionChecks: new Map(), // "<project>@<sha>" -> {loaded, error}
    runChecks: new Map(), // run_id -> {loaded, error}
    controlIds: [], // negative-control evaluations requested in this page
    checkPosting: new Set(),
    checkMessage: '',
    association: '', // '' or "<project_id>@<sha>"
    generation: new Map(), // exercise_id -> fixture generation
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
      b.addEventListener('click', () => setView(id, true));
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
      b.addEventListener('click', () => { setView(id, true); if (!state.railWide) setRail(false); });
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

  // ---- copy strip: project switcher, copy header, prompt banner (slice B) --------------------
  const projectSwitcher = el('div', { className: 'aws-projects', role: 'group', 'aria-label': 'Your copies', 'data-testid': 'project-switcher' });
  const copyHeader = el('section', { className: 'aws-copy', 'data-testid': 'copy-header', 'aria-label': 'Selected copy' });
  const bannerSlot = el('div', { className: 'aws-banner-slot' });
  const projectNote = el('p', { className: 'aws-meta aws-strip-note' });
  const strip = el('div', { className: 'aws-strip', hidden: true }, [
    el('div', { className: 'aws-strip-row' }, [el('span', { className: 'aws-label', text: 'Copies' }), projectSwitcher]),
    projectNote,
    copyHeader,
    bannerSlot,
  ]);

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
  const saveBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-primary', 'data-testid': 'save-revision', text: 'Save revision' });
  const saveReasonSlot = el('div', {});
  const unsavedSlot = el('div', { className: 'aws-unsaved-slot' });
  const saveStatus = el('p', { className: 'aws-meta', 'data-testid': 'save-status', role: 'status', 'aria-live': 'polite' });
  const saveProblemSlot = el('div', {});
  const previewBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost', 'data-testid': 'preview-open', text: 'Preview saved revision' });
  const previewReasonSlot = el('div', {});
  const splitChecksSlot = el('div', { className: 'aws-checks-slot' });
  const previewPane = el('section', { className: 'aws-preview', 'data-testid': 'preview-pane', 'aria-label': 'Preview of a saved revision' });
  const revisionList = el('ol', { className: 'aws-revisions', 'data-testid': 'revision-list', 'aria-label': 'Revisions, newest first' });
  const frameMessage = el('p', { className: 'aws-meta aws-frame-msg', 'data-testid': 'frame-message', role: 'status', 'aria-live': 'polite' });
  const splitLeft = el('div', { id: 'aws-split-left', className: 'aws-split-left', 'data-testid': 'split-agent-pane' }, [
    el('div', { className: 'aws-pane-top' }, [el('span', { text: 'Agent' }), splitIdentity]),
    el('div', { className: 'aws-stream aws-agent-body' }, [
      el('div', { className: 'aws-bubble' }, [
        el('div', { className: 'aws-role', text: 'Studio' }),
        el('p', { text: 'Live agents are not configured in this release. Edit your copy in the IDE, then save a revision; previews and checks always use a saved revision, never unsaved work.' }),
      ]),
      el('section', { className: 'aws-save', 'aria-label': 'Save' }, [
        el('div', { className: 'aws-actions' }, [saveBtn, previewBtn]),
        unsavedSlot, saveReasonSlot, previewReasonSlot, saveStatus, saveProblemSlot,
      ]),
      splitChecksSlot,
      previewPane,
      el('section', { className: 'aws-rev-section', 'aria-label': 'Revisions' }, [
        el('h3', { className: 'aws-h4', text: 'Revisions' }), revisionList,
      ]),
      frameMessage,
    ]),
  ]);
  const separator = el('div', {
    className: 'aws-split-handle', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical',
    'aria-label': 'Resize agent and code panes', 'aria-controls': 'aws-split-left',
    'aria-valuemin': String(SPLIT_MIN), 'aria-valuemax': String(SPLIT_MAX), 'aria-valuenow': '50',
  });
  const ideReason = el('p', { className: 'aws-reason', 'data-testid': 'split-ide-unavailable-reason',
    text: 'The browser IDE is not installed in this release slice (it arrives with learner copies in slice B). Your active exercise is kept; nothing was changed.' });
  const ideBody = el('div', { className: 'aws-pane-body aws-ide-body' }, [ideReason]);
  const splitRight = el('div', { className: 'aws-split-right' }, [
    el('div', { className: 'aws-pane-top' }, [el('span', { text: 'Code' }), splitIdentityRight]),
    ideBody,
  ]);
  const splitWrap = el('div', { className: 'aws-split' }, [splitLeft, separator, splitRight]);
  const viewSplit = el('section', { className: 'aws-view aws-view-split', 'data-testid': 'view-split', 'aria-label': 'Agent + Code' }, [splitWrap]);
  let ideFrame = null;
  let previewFrame = null;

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
      el('p', { className: 'aws-summary', text: 'Workshops, curated exercises and starters packaged with this release. "Live demo" means launchable as a local rehearsal, not live inference; a starter is copied with Extend, never run.' }),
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
  const resetBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-sm', 'data-testid': 'exercise-reset', text: 'Reset fixture…' });
  const generationText = el('span', { className: 'aws-meta', 'data-testid': 'exercise-generation' });
  const assocSelect = el('select', { id: 'aws-assoc', className: 'aws-select', 'data-testid': 'run-association', 'aria-describedby': 'aws-assoc-note' });
  const assocWrap = el('div', { className: 'aws-assoc' }, [
    el('label', { className: 'aws-label', for: 'aws-assoc', text: 'Associate with copy' }),
    assocSelect,
    el('p', { id: 'aws-assoc-note', className: 'aws-meta', text: 'Association only: persona, fixture and task stay fixed, and the run\'s checks are exercise evidence, never evidence about the copy.' }),
  ]);
  const runBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-primary', 'data-testid': 'run-button', 'aria-describedby': 'aws-run-reason', text: 'Run rehearsal' });
  const runReason = el('p', { id: 'aws-run-reason', className: 'aws-reason' });
  const runSlot = el('div', { className: 'aws-run-slot' });
  const rehearsalFacts = el('dl', { className: 'aws-facts' });
  const rehearsalChecksSlot = el('div', { className: 'aws-checks-slot' });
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
        generationText,
        resetBtn,
      ]),
    ]),
    el('div', { className: 'aws-rh-body' }, [
      el('div', { className: 'aws-trace' }, [
        runSlot,
        rehearsalFacts,
        rehearsalChecksSlot,
        el('h3', { className: 'aws-h4', text: 'Timeline' }),
        el('p', { className: 'aws-meta', text: 'Select a run to open its own stored draft and evidence in the read-only Workbench and to target it with stored-run checks.' }),
        timelineEmpty,
        timelineList,
      ]),
      el('aside', { className: 'aws-detail', 'aria-label': 'Selected run' }, [
        el('h3', { className: 'aws-h4', text: 'Selected run' }),
        detail,
      ]),
    ]),
  ]);

  // ---- checks panel (one node, shown in Agent + Code and in the rehearsal frame) -------------
  const checkButtons = {};
  const checkHints = {};
  const checksReasonSlot = el('div', {});
  const checksMessage = el('p', { className: 'aws-meta', role: 'status', 'aria-live': 'polite' });
  const checksRevision = el('div', { className: 'aws-check-group' });
  const checksRun = el('div', { className: 'aws-check-group' });
  const checksControls = el('div', { className: 'aws-check-group' });
  const blockingSlot = el('div', {});
  const checksPanel = el('section', { className: 'aws-checks', 'data-testid': 'checks-panel', 'aria-labelledby': 'aws-checks-h' }, [
    el('h3', { id: 'aws-checks-h', className: 'aws-h4', text: 'Checks' }),
    el('p', { className: 'aws-meta', text: 'An independent evaluator grades frozen subjects only: a saved revision, a sealed run, or a negative control. Anything other than pass blocks handoff.' }),
    el('div', { className: 'aws-check-actions' }, CHECKS.map((c) => {
      const hintId = 'aws-check-hint-' + c.id;
      const b = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-sm', 'data-testid': 'check-run-' + c.id, 'aria-describedby': hintId, text: c.label });
      b.addEventListener('click', () => requestCheck(c));
      checkButtons[c.id] = b;
      checkHints[c.id] = el('span', { id: hintId, className: 'aws-sr' });
      return el('span', { className: 'aws-check-btn' }, [b, checkHints[c.id]]);
    })),
    checksReasonSlot,
    checksMessage,
    blockingSlot,
    checksRevision,
    checksRun,
    checksControls,
  ]);

  const views = { focus: viewFocus, split: viewSplit, catalog: viewCatalog, rehearsal: viewRehearsal };
  const main = el('main', { id: 'aws-main', className: 'aws-main', tabindex: '-1', 'aria-label': 'AetherWorks Studio' }, [
    consentBox, errorBox, strip,
    el('div', { className: 'aws-stage' }, [viewFocus, viewSplit, viewCatalog, viewRehearsal]),
  ]);

  const root = el('div', {
    id: ROOT_ID, className: 'aws', 'data-testid': 'studio-root', 'data-theme': state.theme,
    'data-view': 'focus', 'data-rail': state.railOpen ? 'open' : 'closed',
  }, [skip, el('h1', { className: 'aws-sr', text: 'AetherWorks Studio' }), topbar, rail, backdrop, main, live]);

  const reopen = el('button', { type: 'button', id: 'aw-studio-toggle', className: 'aws-reopen', text: 'Studio' });

  // ---- dialogs: role=dialog, focus trapped, Escape cancels, focus returns to the trigger ----
  let activeDialog = null;

  function focusables(container) {
    return Array.from(container.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
      .filter((n) => !n.disabled && !n.hidden && n.getClientRects().length > 0);
  }

  function openDialog(opts) {
    closeDialog();
    const titleId = 'aws-dialog-title';
    const box = el('div', {
      className: 'aws-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId,
      'data-testid': opts.testid, tabindex: '-1',
    }, [el('h2', { id: titleId, className: 'aws-h3', text: opts.title })].concat(opts.content));
    const overlay = el('div', { className: 'aws-modal' }, [box]);
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeDialog();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables(box);
      if (!items.length) { e.preventDefault(); box.focus(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    });
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) e.preventDefault(); });
    root.appendChild(overlay);
    activeDialog = { overlay, box, trigger: opts.trigger || null, fallback: opts.fallback || null, onClose: opts.onClose || null };
    const initial = opts.initialFocus || focusables(box)[0] || box;
    initial.focus();
    return activeDialog;
  }

  function closeDialog() {
    if (!activeDialog) return;
    const dlg = activeDialog;
    activeDialog = null;
    dlg.overlay.remove();
    if (dlg.onClose) dlg.onClose();
    let target = dlg.trigger && dlg.trigger.isConnected && !dlg.trigger.disabled ? dlg.trigger : null;
    if (!target && dlg.fallback) target = dlg.fallback();
    if (target && typeof target.focus === 'function') target.focus();
    else main.focus();
  }

  function dialogAlert() {
    return el('p', { className: 'aws-reason aws-reason-rose', role: 'alert' });
  }

  function dialogButtons(confirm, cancelTestid, cancelLabel) {
    const cancel = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost', 'data-testid': cancelTestid, text: cancelLabel || 'Cancel' });
    cancel.addEventListener('click', () => closeDialog());
    return { cancel, row: el('div', { className: 'aws-dialog-actions' }, [confirm, cancel]) };
  }

  // ---- chrome -------------------------------------------------------------------------------
  function setOpen(open) {
    state.open = open;
    root.hidden = !open;
    document.documentElement.classList.toggle(OPEN_CLASS, open);
    if (open) renderAll();
  }

  function setView(view, chosen) {
    if (!views[view]) return;
    if (chosen) state.viewChosen = true;
    state.view = view;
    renderChrome();
    renderSplit();
    if (view === 'split') refreshSelectedProject();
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
    // One checks panel: it lives in whichever of the two views that use it is showing.
    const slot = state.view === 'rehearsal' ? rehearsalChecksSlot : splitChecksSlot;
    if (checksPanel.parentNode !== slot) slot.appendChild(checksPanel);
  }

  // ---- data ---------------------------------------------------------------------------------
  function entries() {
    return (state.catalog && Array.isArray(state.catalog.entries)) ? state.catalog.entries : [];
  }

  function cardKey(entry) {
    if (entry.kind === 'starter' && entry.starter_id) return entry.starter_id;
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

  function area(name) {
    return state.readiness && state.readiness[name] ? state.readiness[name] : null;
  }

  function areaReady(name) {
    const a = area(name);
    return Boolean(a && a.state === 'ready');
  }

  function areaReason(name, what) {
    const a = area(name);
    if (state.consent === 'missing') return what + ' unavailable: grant proxy consent for "aetherworks-studio" in Settings → Extensions.';
    if (!a) return what + ' unavailable: readiness is unknown; use "Check again" in the rail.';
    return what + ' unavailable (' + (a.code || a.state) + '): ' + (a.repair || 'not ready') + '.';
  }

  function bStack() {
    const f = area('forge');
    return Boolean(f && f.code !== 'projects_not_configured') || state.projects.length > 0;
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
    if (merged.exercise_id && Number.isInteger(merged.generation)) {
      const known = state.generation.get(merged.exercise_id) || 0;
      if (merged.generation > known) state.generation.set(merged.exercise_id, merged.generation);
    }
    return merged;
  }

  function runProject(run) {
    const p = run && run.project && typeof run.project === 'object' ? run.project : run || {};
    const id = p.project_id || (run && run.project_id);
    const rev = p.project_revision || (run && run.project_revision);
    return PROJECT_RE.test(String(id || '')) ? { project_id: id, project_revision: rev } : null;
  }

  function summary(id) {
    return state.projects.find((p) => p.project_id === id) || null;
  }

  function currentProject() {
    if (!state.selectedProject) return null;
    return state.details.get(state.selectedProject) || summary(state.selectedProject);
  }

  function headOf(project) {
    const h = project && project.head_revision;
    return SHA_RE.test(String(h || '')) ? h : null;
  }

  function projectName(id) {
    const p = state.details.get(id) || summary(id);
    return p && p.display_name ? p.display_name : id;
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
    await refreshProjects(!state.restored);
    state.restored = true;
    if (state.selectedRun) refreshRunChecks(state.selectedRun);
  }

  async function refreshReadiness() {
    const [res, cat] = await Promise.all([api('GET', 'readiness'), api('GET', 'catalog')]);
    if (consentProblem(res)) { state.consent = 'missing'; state.consentReason = errorText(res.body); }
    else if (res.status === 200 && res.body) { state.consent = 'ok'; state.readiness = res.body; }
    if (cat.status === 200 && cat.body) state.catalog = cat.body;
    renderAll();
    announce('Readiness checked again.');
    if (bStack()) refreshProjects(false);
  }

  // ---- projects (slice B) -------------------------------------------------------------------
  async function loadProject(id) {
    if (!PROJECT_RE.test(String(id || ''))) return null;
    const res = await api('GET', 'projects/' + id);
    if (res.status === 200 && res.body && res.body.project_id === id) {
      state.details.set(id, res.body);
      return res.body;
    }
    if (res.status === 404) {
      state.details.delete(id);
      state.projects = state.projects.filter((p) => p.project_id !== id);
      if (state.selectedProject === id) state.selectedProject = null;
    }
    return null;
  }

  async function refreshProjects(restore) {
    const res = await api('GET', 'projects');
    if (res.status !== 200 || !res.body) {
      state.projectsError = bStack() ? failureText(res, 'copies') : '';
      renderStrip();
      return;
    }
    state.projectsError = '';
    state.projects = listOf(res.body, 'projects').filter((p) => p && PROJECT_RE.test(String(p.project_id)));
    const ids = new Set(state.projects.map((p) => p.project_id));
    Array.from(state.details.keys()).forEach((id) => { if (!ids.has(id)) state.details.delete(id); });
    if (state.selectedProject && !ids.has(state.selectedProject)) state.selectedProject = null;
    if (restore && !state.selectedProject && state.projects.length) {
      // Restore after a reload or a stack restart from the APIs (contracts §13): the copy whose
      // newest revision is the most recent, opened in Agent + Code unless a view was chosen.
      const details = await Promise.all(state.projects.slice(0, 10).map((p) => loadProject(p.project_id)));
      const stamp = (d) => (d && Array.isArray(d.revisions) && d.revisions[0] && d.revisions[0].created_at) || (d && d.created_at) || '';
      const best = details.filter(Boolean).sort((a, b) => String(stamp(b)).localeCompare(String(stamp(a))))[0];
      if (best) state.selectedProject = best.project_id;
      if (best && !state.viewChosen && state.view === 'focus') state.view = 'split';
    } else if (state.selectedProject) {
      await loadProject(state.selectedProject);
    }
    renderAll();
    if (state.selectedProject) refreshProjectChecks();
  }

  async function selectProject(id) {
    if (!PROJECT_RE.test(String(id || ''))) return;
    if (state.selectedProject !== id) {
      state.selectedProject = id;
      state.save = { posting: false, status: '', conflict: null, invalid: null, error: '' };
      if (state.association && !state.association.startsWith(id + '@')) state.association = '';
    }
    renderAll();
    const d = await loadProject(id);
    if (state.selectedProject !== id) return;
    renderAll();
    if (d) {
      announce('Selected copy ' + (d.display_name || id) + ' at revision ' + sha7(d.head_revision) + '.');
      refreshProjectChecks();
    }
  }

  async function refreshSelectedProject() {
    const id = state.selectedProject;
    if (!id) return;
    const before = headOf(currentProject());
    const d = await loadProject(id);
    if (state.selectedProject !== id) return;
    renderStrip();
    renderSplit();
    renderRunControl();
    if (d && headOf(d) !== before) refreshProjectChecks();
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
    readinessList.replaceChildren(...AREAS.filter(([name]) => !B_AREAS.has(name) || (r && r[name])).map(([name, label]) => {
      let st = 'error';
      let reason = 'Unknown: the Studio control service is not reachable.';
      if (state.consent === 'missing') {
        reason = 'Unknown until proxy consent is granted.';
      } else if (r && r[name]) {
        st = ['ready', 'disabled', 'error'].includes(r[name].state) ? r[name].state : 'error';
        reason = st === 'ready' ? 'ready' : (r[name].repair || r[name].code || st);
      }
      const readyText = name === 'authoring' && r && r[name] && r[name].code === 'manual' ? 'ready (manual)' : 'ready';
      return el('li', { className: 'aws-ready-item', 'data-testid': 'readiness-' + name, 'data-state': st }, [
        el('span', { className: 'aws-ready-mark aws-ready-' + st, 'aria-hidden': 'true', text: st === 'ready' ? '●' : (st === 'disabled' ? '○' : '✕') }),
        el('span', { className: 'aws-ready-label', text: label + ': ' }),
        el('span', { className: 'aws-ready-state', text: st === 'ready' ? readyText : st + ' — ' + reason }),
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

    const r = state.readiness;
    let reason;
    if (state.consent === 'missing') {
      reason = 'Live authoring is unavailable: the Studio has no proxy consent yet, and live models are not part of this release.';
    } else if (r && r.authoring) {
      const a = r.authoring.state === 'ready' ? 'manual editing in Agent + Code is ready' : (r.authoring.repair || r.authoring.code || r.authoring.state);
      const l = r.live ? (r.live.repair || r.live.code || r.live.state) : 'not configured';
      reason = 'Live authoring is unavailable offline (authoring: ' + a + '; live models: ' + l + '). Browse the demos to run a local rehearsal instead.';
    } else if (state.loaded) {
      reason = 'Live authoring is unavailable: Studio readiness could not be read.';
    } else {
      reason = 'Live authoring is unavailable while Studio checks readiness.';
    }
    composerReason.textContent = reason;
  }

  // ---- render: copy strip -------------------------------------------------------------------
  function renderStrip() {
    const show = state.consent !== 'missing' && bStack();
    strip.hidden = !show;
    if (!show) return;
    const options = state.projects.map((p) => {
      const b = el('button', {
        type: 'button', className: 'aws-project-opt', 'data-testid': 'project-option-' + p.project_id,
        'aria-pressed': String(p.project_id === state.selectedProject),
        'aria-label': (p.display_name || p.project_id) + ' (' + p.project_id + ')',
      }, [el('span', { text: p.display_name || p.project_id }), el('span', { className: 'aws-mono-sub', text: ' ' + p.project_id })]);
      b.addEventListener('click', () => selectProject(p.project_id));
      return b;
    });
    const focused = projectSwitcher.contains(document.activeElement) ? document.activeElement.getAttribute('data-testid') : null;
    projectSwitcher.replaceChildren(...(options.length ? options : [el('span', { className: 'aws-meta', text: 'No copies yet. Extend the review-panel starter in the Demo Catalog.' })]));
    if (focused) {
      const again = projectSwitcher.querySelector('[data-testid="' + focused + '"]');
      if (again) again.focus();
    }
    projectNote.textContent = state.projectsError;
    projectNote.hidden = !state.projectsError;
    renderCopyHeader();
    renderBanner();
  }

  function renderCopyHeader() {
    const p = currentProject();
    if (!p) {
      copyHeader.removeAttribute('data-project-id');
      copyHeader.hidden = true;
      copyHeader.replaceChildren();
      return;
    }
    copyHeader.hidden = false;
    copyHeader.setAttribute('data-project-id', p.project_id);
    const head = headOf(p) || '';
    const verified = verification(p);
    const deleteBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-sm aws-btn-danger', 'data-testid': 'delete-project', text: 'Delete copy…' });
    deleteBtn.addEventListener('click', () => openDeleteDialog(deleteBtn));
    const forgeLink = typeof p.forge_url === 'string' && p.forge_url.startsWith(FORGE_ORIGIN + '/')
      ? el('a', { className: 'aws-link', href: p.forge_url, target: '_blank', rel: 'noopener noreferrer', text: 'Open in Forgejo' }) : null;
    const focused = copyHeader.contains(document.activeElement) ? document.activeElement.getAttribute('data-testid') : null;
    copyHeader.replaceChildren(
      el('div', { className: 'aws-copy-top' }, [
        el('h2', { className: 'aws-copy-name', 'data-testid': 'copy-name', text: p.display_name || p.project_id }),
        el('span', { className: 'aws-mono-sub', text: p.project_id }),
        el('span', {
          className: 'aws-pill ' + (verified.ok ? 'aws-pill-teal' : 'aws-pill-neutral'), 'data-testid': 'copy-verified',
          'data-verified': String(verified.ok), text: verified.text,
        }),
        el('span', { className: 'aws-copy-actions' }, [forgeLink, deleteBtn]),
      ]),
      el('dl', { className: 'aws-facts aws-copy-facts' }, [
        el('dt', { text: 'Source starter' }), el('dd', { 'data-testid': 'copy-source-starter', text: (p.starter_id || 'unknown') + ' (read-only)' }),
        el('dt', { text: 'Starter commit' }), el('dd', { className: 'aws-mono', 'data-testid': 'copy-starter-commit', text: p.starter_commit || '' }),
        el('dt', { text: 'Active revision' }), el('dd', { className: 'aws-mono', 'data-testid': 'copy-revision', 'data-revision': head, text: head }),
        el('dt', { text: 'Brief' }), el('dd', { 'data-testid': 'copy-brief', text: p.brief || '' }),
        el('dt', { text: 'Criteria' }), el('dd', {}, [
          el('ol', { className: 'aws-criteria', 'data-testid': 'copy-criteria' },
            (Array.isArray(p.criteria) ? p.criteria : []).map((c) => el('li', { 'data-testid': 'copy-criterion', text: String(c) }))),
        ]),
      ]),
    );
    if (focused) {
      const again = copyHeader.querySelector('[data-testid="' + focused + '"]');
      if (again) again.focus();
    }
  }

  function renderBanner() {
    const b = state.banner;
    if (!b || b.project_id !== state.selectedProject) {
      bannerSlot.replaceChildren();
      return;
    }
    if (bannerSlot.firstChild && bannerSlot.firstChild.getAttribute('data-project-id') === b.project_id) return;
    const copyBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-sm', 'data-testid': 'prompt-banner-copy', text: 'Copy prompt' });
    const dismissBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-sm', 'data-testid': 'prompt-banner-dismiss', text: 'Dismiss' });
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(b.text);
      announce(ok ? 'Suggested prompt copied. Nothing was submitted.' : 'Copy failed. Select the text manually.');
    });
    dismissBtn.addEventListener('click', () => {
      state.banner = null;
      bannerSlot.replaceChildren();
      announce('Prompt banner dismissed. The brief and criteria stay in the copy header.');
      const name = copyHeader.querySelector('[data-testid="copy-name"]');
      if (name) { name.setAttribute('tabindex', '-1'); name.focus(); }
    });
    bannerSlot.replaceChildren(el('div', { className: 'aws-prompt', 'data-testid': 'prompt-banner', 'data-project-id': b.project_id, role: 'note' }, [
      el('p', { className: 'aws-label', text: 'Suggested prompt (live agents are not configured; use it as your own guide)' }),
      el('p', { className: 'aws-prompt-text', text: b.text }),
      el('div', { className: 'aws-actions' }, [copyBtn, dismissBtn]),
    ]));
  }

  // ---- render: Agent + Code -----------------------------------------------------------------
  function ideState() {
    const a = area('ide');
    if (!a || a.code === 'ide_not_configured') {
      return { ok: false, text: 'The browser IDE is not installed in this release slice (it arrives with learner copies in slice B). Your active exercise is kept; nothing was changed.' };
    }
    if (state.consent === 'missing') return { ok: false, text: areaReason('ide', 'Browser IDE') };
    if (a.state !== 'ready') return { ok: false, text: 'The browser IDE is not ready (' + (a.code || a.state) + '). Repair: ' + (a.repair || 'restart the stack') + ' Saving, previews and checks keep working.' };
    return { ok: true, text: '' };
  }

  function ideSrc(projectId) {
    return IDE_ORIGIN + '/?folder=' + encodeURIComponent(IDE_WORKSPACE + projectId);
  }

  function renderSplit() {
    const p = currentProject();
    const id = p ? p.project_id : null;
    const identity = id || (state.activeExercise ? state.activeExercise : 'no copy selected');
    splitIdentity.textContent = identity;
    splitIdentityRight.textContent = identity;
    if (id) splitLeft.setAttribute('data-project-id', id);
    else splitLeft.removeAttribute('data-project-id');

    // IDE: mounted lazily, the first time Agent + Code shows with a copy selected and the IDE ready.
    const ide = ideState();
    if (!ide.ok) {
      if (ideFrame) { ideFrame.remove(); ideFrame = null; }
      ideReason.textContent = ide.text;
      if (ideReason.parentNode !== ideBody) ideBody.replaceChildren(ideReason);
    } else if (!id) {
      if (ideFrame) { ideFrame.remove(); ideFrame = null; }
      ideBody.replaceChildren(el('p', { className: 'aws-meta', text: 'Select a copy (or Extend the review-panel starter in the Demo Catalog) to open it in the IDE.' }));
    } else if (ideFrame || state.view === 'split') {
      if (!ideFrame) {
        ideFrame = el('iframe', {
          className: 'aws-ide-frame', 'data-testid': 'ide-frame', title: 'Browser IDE (code-server) for copy ' + id,
          // Its own origin (8789); no top navigation, no access to the Studio page.
          sandbox: 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups',
          allow: 'clipboard-read; clipboard-write', referrerpolicy: 'no-referrer',
        });
        ideBody.replaceChildren(ideFrame);
      }
      if (ideFrame.getAttribute('data-project-id') !== id) {
        ideFrame.setAttribute('data-project-id', id);
        ideFrame.setAttribute('title', 'Browser IDE (code-server) for copy ' + id);
        ideFrame.src = ideSrc(id);
      }
      if (ideFrame.parentNode !== ideBody) ideBody.replaceChildren(ideFrame);
    }

    // Save.
    const forgeOk = areaReady('forge');
    const dirty = Boolean(p && p.working && p.working.dirty);
    const problems = p && p.working && Array.isArray(p.working.problems) ? p.working.problems : [];
    if (dirty) {
      if (!unsavedSlot.firstChild) {
        unsavedSlot.replaceChildren(el('p', { className: 'aws-unsaved', 'data-testid': 'unsaved-indicator' }));
      }
      const files = p.working.changed_files || [];
      unsavedSlot.firstChild.textContent = '● unsaved changes since revision ' + sha7(p.head_revision)
        + (files.length ? ': ' + files.join(', ') : '') + (problems.length ? ' (some files cannot be saved)' : '');
    } else {
      unsavedSlot.replaceChildren();
    }
    const canSave = Boolean(p) && forgeOk && state.consent === 'ok';
    saveBtn.disabled = !canSave;
    if (state.save.posting) saveBtn.setAttribute('aria-disabled', 'true');
    else saveBtn.removeAttribute('aria-disabled');
    if (p && !forgeOk) {
      saveReasonSlot.replaceChildren(el('p', { className: 'aws-reason', 'data-testid': 'save-unavailable-reason', text: areaReason('forge', 'Saving') }));
      saveBtn.setAttribute('aria-describedby', 'aws-save-reason');
      saveReasonSlot.firstChild.id = 'aws-save-reason';
    } else {
      saveReasonSlot.replaceChildren();
      saveBtn.removeAttribute('aria-describedby');
    }
    if (saveStatus.textContent !== state.save.status) saveStatus.textContent = state.save.status;
    renderSaveProblems();

    // Preview.
    const previewOk = areaReady('preview');
    previewBtn.disabled = !p || !headOf(p) || !previewOk || state.consent !== 'ok';
    previewBtn.textContent = p && headOf(p) ? 'Preview revision ' + sha7(p.head_revision) : 'Preview saved revision';
    previewReasonSlot.replaceChildren(...(p && !previewOk ? [el('p', { className: 'aws-reason', 'data-testid': 'preview-unavailable-reason', text: areaReason('preview', 'Preview') })] : []));
    renderPreview(dirty);

    // Revisions.
    const revs = p && Array.isArray(p.revisions) ? p.revisions : [];
    revisionList.replaceChildren(...(revs.length ? revs.slice(0, 50).map((r) => el('li', {
      className: 'aws-rev' + (r.sha === p.head_revision ? ' aws-rev-head' : ''), 'data-testid': 'revision-item-' + r.sha,
    }, [
      el('span', { className: 'aws-mono', text: sha7(r.sha) }),
      el('span', { className: 'aws-meta', text: ' ' + (clockTime(r.created_at) || '') + (r.sha === p.head_revision ? ' · head' : ' · earlier') }),
    ])) : [el('li', { className: 'aws-meta', text: p ? 'Loading revisions…' : 'No copy selected.' })]));
  }

  function renderSaveProblems() {
    const s = state.save;
    const nodes = [];
    if (s.conflict) {
      nodes.push(el('div', { className: 'aws-alert', 'data-testid': 'save-conflict', role: 'alert' }, [
        el('p', { text: 'Not saved: the copy moved on. Its head is now ' + s.conflict.head + ', not the revision your save was based on. Nothing was written. Files changed since:' }),
        el('ul', {}, s.conflict.files.map((f) => el('li', { className: 'aws-mono', 'data-testid': 'save-conflict-file', text: f }))),
        el('p', { className: 'aws-meta', text: 'Compare your work with the new head, then save again.' }),
      ]));
    }
    if (s.invalid) {
      nodes.push(el('div', { className: 'aws-alert', 'data-testid': 'save-invalid', role: 'alert' }, [
        el('p', { text: 'Not saved: the work tree has files that cannot be saved. Nothing was written. Fix these in the IDE:' }),
        el('ul', {}, s.invalid.map((pr) => el('li', { 'data-testid': 'save-invalid-problem' }, [
          el('span', { className: 'aws-mono', text: pr.path }), ' — ' + pr.text,
        ]))),
      ]));
    }
    if (s.error) nodes.push(el('p', { className: 'aws-reason aws-reason-rose', role: 'alert', text: s.error }));
    saveProblemSlot.replaceChildren(...nodes);
  }

  const PROBLEM_TEXT = {
    symlink: 'symbolic links are not allowed', git_entry: 'a .git entry is not allowed',
    not_allowlisted: 'not in the starter\'s file allowlist', not_a_regular_file: 'not a regular file',
    file_too_large: 'larger than 256 KiB', total_too_large: 'the copy is larger than 2 MiB',
    too_many_entries: 'too many files', unreadable: 'could not be read',
  };

  function renderPreview(dirty) {
    const pv = state.preview && state.preview.project_id === state.selectedProject ? state.preview : null;
    const nodes = [];
    if (pv && dirty) {
      nodes.push(el('p', { className: 'aws-reason', 'data-testid': 'preview-unsaved-note', text: 'You have unsaved changes. The preview shows the last saved revision ' + sha7(pv.revision) + ', never unsaved work.' }));
    }
    if (state.previewMessage) nodes.push(el('p', { className: 'aws-reason aws-reason-rose', role: 'alert', text: state.previewMessage }));
    if (pv) {
      if (!previewFrame || previewFrame.getAttribute('src') !== pv.url) {
        previewFrame = el('iframe', {
          className: 'aws-preview-frame', 'data-testid': 'preview-frame', sandbox: 'allow-scripts',
          src: pv.url, 'data-project-id': pv.project_id, 'data-revision': pv.revision,
          referrerpolicy: 'no-referrer', title: 'Preview of saved revision ' + sha7(pv.revision),
        });
      }
      nodes.push(el('p', { className: 'aws-meta', text: 'Preview of saved revision ' + pv.revision + (pv.revision === headOf(currentProject()) ? ' (head)' : ' (no longer head)') + '. Sandboxed: no cookies, no network.' }));
      nodes.push(previewFrame);
    } else {
      previewFrame = null;
      if (!nodes.length) nodes.push(el('p', { className: 'aws-meta', text: 'Open the preview to see a saved revision.' }));
    }
    const current = Array.from(previewPane.childNodes);
    if (current.length !== nodes.length || nodes.some((n, i) => current[i] !== n)) previewPane.replaceChildren(...nodes);
  }

  // ---- render: catalog ----------------------------------------------------------------------
  function matches(entry, q) {
    if (!q) return true;
    const hay = [entry.title, entry.summary, entry.label, entry.workshop_id, entry.exercise_id, entry.starter_id,
      entry.kind, entry.maturity, entry.mode].concat(entry.capabilities || []).join(' ').toLowerCase();
    return q.split(/\s+/).every((word) => hay.includes(word));
  }

  function starterPrompt(entry) {
    if (entry.kind === 'starter') {
      return 'In AetherWorks Studio, extend the "' + entry.title + '" starter (' + entry.starter_id + ') into my own copy. '
        + 'Help me change its review heading in the browser IDE, save a revision, preview it and run the presentation check.';
    }
    if (entry.exercise_id) {
      return 'In AetherWorks Studio, open the "' + entry.title + '" exercise (' + entry.exercise_id
        + ', workshop ' + entry.workshop_id + '). Explain what its local rehearsal run does, what it stores, '
        + 'and what I should check in the read-only Workbench before any human review.';
    }
    return 'Summarise the "' + entry.title + '" workshop (' + entry.workshop_id + '): what it teaches, '
      + 'what it needs on this machine, and where I should start.';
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
    if (entry.kind === 'starter') {
      const ok = entry.extendable === true && state.consent === 'ok' && areaReady('forge') && STARTER_RE.test(String(entry.starter_id));
      const reasonId = titleId + '-reason';
      const extend = el('button', {
        type: 'button', className: 'aws-btn aws-btn-primary aws-btn-sm', 'data-testid': 'card-extend', text: 'Extend…',
        disabled: !ok, 'aria-describedby': ok ? null : reasonId,
      });
      extend.addEventListener('click', () => openExtendDialog(entry, extend));
      actions.push(extend);
      if (!ok) {
        actions.push(el('p', { id: reasonId, className: 'aws-reason', 'data-testid': 'card-disabled-reason',
          text: state.consent === 'missing' ? 'Extend unavailable: proxy consent missing.' : (entry.disabled_reason || areaReason('forge', 'Extend')) }));
      }
    } else if (entry.launchable && entry.exercise_id && state.consent === 'ok') {
      const launch = el('button', { type: 'button', className: 'aws-btn aws-btn-primary aws-btn-sm', 'data-testid': 'card-launch', text: 'Launch rehearsal' });
      launch.addEventListener('click', () => openRehearsal(entry.exercise_id));
      actions.push(launch);
    } else {
      actions.push(el('p', { className: 'aws-reason', 'data-testid': 'card-disabled-reason',
        text: entry.disabled_reason || (entry.launchable ? 'Run unavailable: proxy consent missing.' : 'Cannot run in this release.') }));
    }
    actions.push(copyBtn);
    const maturity = String(entry.maturity || 'unknown');
    const meta = entry.kind === 'starter'
      ? [el('span', { className: 'aws-badge', text: entry.starter_id }), el('span', { className: 'aws-mono-sub', text: entry.starter_commit ? 'commit ' + sha7(entry.starter_commit) : 'commit unknown' })]
      : [el('span', { className: 'aws-badge', text: entry.workshop_id }), el('span', { text: entry.mode ? 'mode: ' + entry.mode : 'no run mode' })];
    return el('article', {
      className: 'aws-card', role: 'listitem', tabindex: '0', 'aria-labelledby': titleId,
      'data-testid': 'catalog-card-' + key,
    }, [
      el('div', { className: 'aws-card-top' }, [
        el('span', { className: 'aws-eyebrow', text: entry.label || entry.workshop_id || '' }),
        el('span', { className: 'aws-row aws-gap-sm' }, [
          el('span', { className: 'aws-pill ' + (maturity === 'built' ? 'aws-pill-teal' : maturity === 'planned' ? 'aws-pill-neutral' : 'aws-pill-amber'), text: maturity }),
          el('span', { className: 'aws-pill ' + (entry.kind === 'live-demo' ? 'aws-pill-teal' : 'aws-pill-neutral'), text: kindLabel(entry) }),
        ]),
      ]),
      el('h3', { id: titleId, className: 'aws-card-title', text: entry.title }),
      el('p', { className: 'aws-summary', text: entry.summary || '' }),
      el('div', { className: 'aws-chips' }, (entry.capabilities || []).map((c) => el('span', { className: 'aws-chip', text: c }))),
      el('div', { className: 'aws-card-meta' }, meta),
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
    // Keep keyboard focus on the same control when cards are rebuilt.
    const active = grid.contains(document.activeElement) ? document.activeElement : null;
    const activeCard = active && active.closest('[data-testid^="catalog-card-"]');
    const memo = activeCard ? [activeCard.getAttribute('data-testid'), active === activeCard ? null : active.getAttribute('data-testid')] : null;
    grid.replaceChildren(...shown.map(card));
    if (memo) {
      const c = grid.querySelector('[data-testid="' + memo[0] + '"]');
      const target = c && (memo[1] ? c.querySelector('[data-testid="' + memo[1] + '"]') : c);
      if (target && !target.disabled) target.focus();
    }
  }

  // ---- Extend (POST projects) ---------------------------------------------------------------
  function openExtendDialog(entry, trigger) {
    const name = el('input', { id: 'aws-ext-name', className: 'aws-input', 'data-testid': 'extend-name', maxlength: '60', autocomplete: 'off', required: true });
    const brief = el('textarea', { id: 'aws-ext-brief', className: 'aws-input', 'data-testid': 'extend-brief', maxlength: '2000', rows: '3' });
    const critList = el('ol', { className: 'aws-ext-criteria' });
    const addBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-sm', 'data-testid': 'extend-add-criterion', text: 'Add criterion' });
    const errorSlot = el('div', {});
    const submit = el('button', { type: 'button', className: 'aws-btn aws-btn-primary', 'data-testid': 'extend-submit', text: 'Create copy' });
    const { row } = dialogButtons(submit, 'extend-cancel');
    let key = newIdempotencyKey();
    let lastBody = null;
    let posting = false;

    function addCriterion(focus) {
      const n = critList.children.length;
      if (n >= MAX_CRITERIA) return;
      const id = 'aws-ext-crit-' + n;
      const input = el('input', { id, className: 'aws-input', 'data-testid': 'extend-criterion-' + n, maxlength: '300', autocomplete: 'off' });
      critList.appendChild(el('li', {}, [el('label', { className: 'aws-sr', for: id, text: 'Criterion ' + (n + 1) }), input]));
      addBtn.disabled = critList.children.length >= MAX_CRITERIA;
      if (focus) input.focus();
    }

    function showError(text) {
      errorSlot.replaceChildren(el('p', { className: 'aws-reason aws-reason-rose', 'data-testid': 'extend-error', role: 'alert', text }));
    }

    addBtn.addEventListener('click', () => addCriterion(true));
    submit.addEventListener('click', async () => {
      if (posting) return;
      const displayName = name.value.trim();
      const criteria = Array.from(critList.querySelectorAll('input')).map((i) => i.value.trim()).filter(Boolean);
      if (!displayName || displayName.length > 60 || /[\u0000-\u001f\u007f]/.test(displayName)) { showError('Give the copy a display name of 1–60 printable characters.'); name.focus(); return; }
      if (brief.value.length > 2000) { showError('The brief can be at most 2,000 characters.'); brief.focus(); return; }
      if (!criteria.length) { showError('Add at least one acceptance criterion (at most 10, each up to 300 characters).'); critList.querySelector('input').focus(); return; }
      const body = { starter_id: entry.starter_id, display_name: displayName, brief: brief.value, criteria };
      const sig = JSON.stringify(body);
      if (lastBody !== null && lastBody !== sig) key = newIdempotencyKey(); // a changed request is a new request
      lastBody = sig;
      posting = true;
      submit.setAttribute('aria-disabled', 'true');
      submit.textContent = 'Creating…';
      const res = await apiPost('projects', body, key);
      posting = false;
      submit.removeAttribute('aria-disabled');
      submit.textContent = 'Create copy';
      if ((res.status === 201 || res.status === 200) && res.body && PROJECT_RE.test(String(res.body.project_id))) {
        const p = res.body;
        state.details.set(p.project_id, p);
        if (!summary(p.project_id)) state.projects.push(p);
        state.selectedProject = p.project_id;
        state.save = { posting: false, status: '', conflict: null, invalid: null, error: '' };
        state.banner = {
          project_id: p.project_id,
          text: 'In my copy "' + (p.display_name || displayName) + '" of ' + (p.starter_id || entry.starter_id) + ': ' + (p.brief || body.brief)
            + ' Acceptance criteria: ' + (p.criteria || criteria).map((c, i) => (i + 1) + ') ' + c).join(' ') + '.',
        };
        closeDialog();
        renderAll();
        announce('Copy ' + (p.display_name || displayName) + ' created from ' + (p.starter_id || entry.starter_id) + ' at revision ' + sha7(p.head_revision) + '. Open Agent + Code to edit it.');
        selectProject(p.project_id);
        refreshProjects(false);
        return;
      }
      if (res.status === 400 && res.body) showError('The copy was not created: ' + (errorText(res.body) || 'invalid request') + (Array.isArray(res.body.fields) ? ' (' + res.body.fields.join(', ') + ')' : '') + '.');
      else if (res.status === 409) showError('The copy was not created: ' + (errorText(res.body) || 'conflict') + '. Change a field to send a new request.');
      else if (res.status === 503) showError('The copy was not created: ' + (errorText(res.body) || 'service unavailable') + '. ' + areaReason('forge', 'Copies').replace(/^Copies unavailable/, 'Status'));
      else showError(failureText(res, 'create copy'));
    });

    addCriterion(false);
    openDialog({
      testid: 'extend-dialog', title: 'Extend ' + entry.title, trigger,
      fallback: () => grid.querySelector('[data-testid="catalog-card-' + entry.starter_id + '"] [data-testid="card-extend"]'),
      initialFocus: name,
      content: [
        el('p', { className: 'aws-meta', text: 'Creates your own copy of starter ' + entry.starter_id + (entry.starter_commit ? ' at commit ' + sha7(entry.starter_commit) : '') + ' in Forgejo. The starter itself never changes.' }),
        el('label', { className: 'aws-label', for: 'aws-ext-name', text: 'Display name (1–60 characters)' }), name,
        el('label', { className: 'aws-label', for: 'aws-ext-brief', text: 'Brief (what you want to change, up to 2,000 characters)' }), brief,
        el('p', { className: 'aws-label', text: 'Acceptance criteria (1–10)' }), critList, addBtn,
        errorSlot,
        row,
      ],
    });
  }

  // ---- Save, preview ------------------------------------------------------------------------
  async function saveRevision() {
    const p = currentProject();
    if (!p || saveBtn.disabled || state.save.posting) return;
    const base = headOf(p);
    if (!base) return;
    const id = p.project_id;
    state.save = { posting: true, status: 'Saving revision on top of ' + sha7(base) + '…', conflict: null, invalid: null, error: '' };
    renderSplit();
    const res = await apiPost('projects/' + id + '/revisions', { base_revision: base });
    const next = { posting: false, status: '', conflict: null, invalid: null, error: '' };
    if (res.status === 201 && res.body && SHA_RE.test(String(res.body.revision))) {
      next.status = 'Saved revision ' + res.body.revision + ' (parent ' + sha7(res.body.parent) + ').';
      const d = state.details.get(id);
      if (d) d.head_revision = res.body.revision;
    } else if (res.status === 200 && res.body && res.body.unchanged) {
      next.status = 'Nothing to save: revision ' + (res.body.revision || base) + ' is unchanged.';
    } else if (res.status === 409 && res.body && res.body.error === 'stale_base') {
      next.conflict = { head: String(res.body.head_revision || 'unknown'), files: (res.body.changed_since || []).map(String) };
      next.status = 'Save conflict: nothing was written.';
    } else if (res.status === 422 && res.body && res.body.error === 'invalid_working_copy') {
      next.invalid = (res.body.problems || []).map((pr) => ({ path: String(pr.path || '?'), text: PROBLEM_TEXT[pr.problem] || String(pr.problem || 'not allowed') }));
      next.status = 'Save rejected: ' + next.invalid.length + ' problem(s); nothing was written.';
    } else if (res.status === 409) {
      next.error = 'Not saved (' + errorText(res.body) + '): the copy changed elsewhere. Reload the copy, then save again.';
      next.status = 'Save conflict: nothing was written.';
    } else if (res.status === 503) {
      next.error = 'Not saved: ' + (errorText(res.body) || 'service unavailable') + '. ' + areaReason('forge', 'Saving');
      next.status = 'Save failed.';
    } else {
      next.error = failureText(res, 'save revision');
      next.status = 'Save failed.';
    }
    if (state.selectedProject !== id) return;
    state.save = next;
    announce(next.status + (next.error ? ' ' + next.error : ''));
    await loadProject(id);
    renderAll();
    refreshProjectChecks();
  }

  async function openPreview() {
    const p = currentProject();
    const head = headOf(p);
    if (!p || !head || previewBtn.disabled) return;
    state.previewMessage = '';
    const res = await api('GET', 'projects/' + p.project_id + '/revisions/' + head + '/preview');
    const url = res.body && typeof res.body.preview_url === 'string' ? res.body.preview_url : '';
    const m = PREVIEW_URL_RE.exec(url);
    if (res.status === 200 && m && m[1] === p.project_id && m[2] === head) {
      state.preview = { project_id: p.project_id, revision: head, url };
      announce('Preview of saved revision ' + sha7(head) + ' opened.');
    } else if (res.status === 200) {
      state.previewMessage = 'Preview refused: the service returned an unexpected address.';
    } else {
      state.previewMessage = 'Preview unavailable: ' + (errorText(res.body) || 'HTTP ' + res.status) + '.';
    }
    renderSplit();
    if (state.previewMessage) announce(state.previewMessage);
  }

  // ---- checks -------------------------------------------------------------------------------
  function storeCheck(item) {
    if (!item || !EVAL_RE.test(String(item.evaluation_id))) return null;
    const prev = state.checks.get(item.evaluation_id) || {};
    const merged = Object.assign({}, prev, item);
    state.checks.set(item.evaluation_id, merged);
    return merged;
  }

  async function refreshProjectChecks() {
    const p = currentProject();
    if (!p || state.consent !== 'ok') { renderChecks(); return; }
    const id = p.project_id;
    const revs = (Array.isArray(p.revisions) ? p.revisions.map((r) => r.sha) : []).filter((s) => SHA_RE.test(String(s)));
    const head = headOf(p);
    if (head && !revs.includes(head)) revs.unshift(head);
    await Promise.all(revs.slice(0, 10).map(async (sha) => {
      const res = await api('GET', 'checks?project_id=' + id + '&revision=' + sha);
      const key = id + '@' + sha;
      if (res.status === 200 && res.body) {
        listOf(res.body, 'checks').forEach(storeCheck);
        state.revisionChecks.set(key, { loaded: true, error: '' });
      } else {
        state.revisionChecks.set(key, { loaded: false, error: failureText(res, 'checks') });
      }
    }));
    renderChecks();
    scheduleCheckPoll();
  }

  async function refreshRunChecks(runId) {
    if (!RUN_RE.test(String(runId || '')) || state.consent !== 'ok') return;
    const res = await api('GET', 'checks?run_id=' + runId);
    if (res.status === 200 && res.body) {
      listOf(res.body, 'checks').forEach(storeCheck);
      state.runChecks.set(runId, { loaded: true, error: '' });
    } else {
      state.runChecks.set(runId, { loaded: false, error: failureText(res, 'run checks') });
    }
    renderChecks();
    scheduleCheckPoll();
  }

  let checkTimer = 0;
  function scheduleCheckPoll() {
    window.clearTimeout(checkTimer);
    const pending = Array.from(state.checks.values()).filter((c) => c.status === 'queued' || c.status === 'running');
    if (!pending.length) return;
    checkTimer = window.setTimeout(async () => {
      await Promise.all(pending.map(async (c) => {
        const res = await api('GET', 'checks/' + c.evaluation_id);
        if (res.status === 200 && res.body && res.body.evaluation_id === c.evaluation_id) {
          const before = c.status;
          const after = storeCheck(res.body);
          if (after && before !== after.status && !['queued', 'running'].includes(after.status)) {
            announce('Check ' + after.check_id + ' finished: ' + statusText(after) + '.');
          }
        }
      }));
      renderChecks();
      renderCopyHeader();
      scheduleCheckPoll();
    }, CHECK_POLL_MS);
  }

  async function requestCheck(check) {
    const button = checkButtons[check.id];
    if (button.disabled || state.checkPosting.has(check.id)) return;
    let subject;
    if (check.target === 'revision') {
      const p = currentProject();
      const head = headOf(p);
      if (!p || !head) return;
      subject = { project_id: p.project_id, revision: head };
    } else if (check.target === 'run') {
      if (!RUN_RE.test(String(state.selectedRun || ''))) return;
      subject = { run_id: state.selectedRun };
    } else {
      subject = {};
    }
    state.checkPosting.add(check.id);
    state.checkMessage = '';
    renderChecks();
    const res = await apiPost('checks', { check_id: check.id, subject });
    state.checkPosting.delete(check.id);
    if ((res.status === 202 || res.status === 200) && res.body && EVAL_RE.test(String(res.body.evaluation_id))) {
      const eid = res.body.evaluation_id;
      storeCheck({
        evaluation_id: eid, check_id: check.id, status: res.body.status || 'queued',
        subject: Object.assign({ kind: check.target === 'control' ? 'control' : check.target }, subject),
        expected: check.target === 'control' ? 'fail' : 'pass', _pending: true,
      });
      if (check.target === 'control' && !state.controlIds.includes(eid)) state.controlIds.unshift(eid);
      state.checkMessage = check.label + ' requested (' + eid + ').';
      const full = await api('GET', 'checks/' + eid);
      if (full.status === 200 && full.body && full.body.evaluation_id === eid) storeCheck(Object.assign(full.body, { _pending: false }));
    } else if (res.status === 409 && res.body && res.body.error === 'subject_not_frozen') {
      state.checkMessage = 'Not checked: the subject is not frozen (' + (check.target === 'run' ? 'the run is not awaiting review' : 'save the revision first') + ').';
    } else if (res.status === 503) {
      state.checkMessage = 'Not checked: ' + (errorText(res.body) || 'the evaluator is unavailable') + '. ' + areaReason('evaluation', 'Checks');
    } else {
      state.checkMessage = 'Not checked: ' + failureText(res, 'request check');
    }
    announce(state.checkMessage);
    renderChecks();
    scheduleCheckPoll();
  }

  function statusText(c) {
    const expectFail = c.expected === 'fail';
    if (c.status === 'pass') return expectFail ? 'pass (UNEXPECTED: release blocked)' : 'pass';
    if (c.status === 'fail') return expectFail ? 'fail (expected)' : 'fail';
    if (c.status === 'infrastructure_error') return 'infrastructure error (not graded)';
    if (c.status === 'running') return 'running';
    if (c.status === 'queued') return 'queued';
    return 'unknown';
  }

  function scopeOf(c) {
    if (c.scope) return c.scope;
    if (c.check_id === 'presentation-heading') return 'presentation';
    if (/behavior/.test(c.check_id || '')) return 'behavior';
    return 'safety';
  }

  function isHistorical(c, head) {
    const s = c.subject || {};
    if (c.current === false) return true;
    if (s.kind === 'revision' && head && s.revision && s.revision !== head) return true;
    return false;
  }

  function checkItem(c, head) {
    const s = c.subject || {};
    const kind = s.kind || 'control';
    const historical = isHistorical(c, head);
    const status = CHECK_STATUSES.has(c.status) ? c.status : 'queued';
    const attrs = {
      className: 'aws-check aws-check-' + status + (historical ? ' aws-check-hist' : ''),
      'data-testid': 'check-item-' + c.evaluation_id, 'data-check-id': c.check_id || '',
      'data-scope': scopeOf(c), 'data-status': status, 'data-expected': c.expected === 'fail' ? 'fail' : 'pass',
      'data-historical': String(historical),
    };
    if (kind === 'revision' && s.revision) attrs['data-revision'] = s.revision;
    if (kind === 'run' && s.run_id) attrs['data-run-id'] = s.run_id;
    let subjectText;
    if (kind === 'revision') subjectText = 'copy ' + (s.project_id || '?') + ' · revision ' + (s.revision || '?') + ' · starter ' + (s.starter_commit || 'unknown');
    else if (kind === 'run') subjectText = 'run ' + (s.run_id || '?') + ' · job ' + (s.job_id || '—') + ' · draft ' + (s.draft_id || '—') + ' · artifact ' + (s.artifact_hash || '—');
    else subjectText = 'negative control (canned unsafe subject; never deliverable)';
    const mark = { pass: '✓', fail: '✕', infrastructure_error: '⚠', queued: '…', running: '…' }[status];
    const grader = c.grader || {};
    return el('li', attrs, [
      el('div', { className: 'aws-check-head' }, [
        el('span', { className: 'aws-check-mark', 'aria-hidden': 'true', text: mark }),
        el('strong', { text: (CHECKS.find((x) => x.id === c.check_id) || { label: c.check_id }).label }),
        el('span', { className: 'aws-check-status', 'data-testid': 'check-status', text: statusText(c) }),
        historical ? el('span', { className: 'aws-pill aws-pill-neutral', 'data-testid': 'check-historical-label', text: kind === 'run' ? 'historical (run re-sealed)' : 'historical (not head)' }) : null,
        kind === 'run' ? el('span', { className: 'aws-pill aws-pill-amber', 'data-testid': 'check-exercise-label', text: 'exercise evidence' }) : null,
      ]),
      el('p', { className: 'aws-meta' }, ['reason: ', el('span', { className: 'aws-mono', 'data-testid': 'check-reason', text: c.reason_code || (status === 'queued' || status === 'running' ? 'pending' : 'none') })]),
      el('p', { className: 'aws-mono-sub', 'data-testid': 'check-subject', text: subjectText }),
      kind === 'run' ? el('p', { className: 'aws-meta' }, ['mode: ', el('span', { 'data-testid': 'check-mode', text: s.mode || 'unknown' })]) : null,
      el('p', { className: 'aws-mono-sub' }, ['grader ' + (grader.id || '?') + ' v' + (grader.version || '?') + ' · sha256 ', el('span', { 'data-testid': 'check-grader-hash', text: grader.sha256 || 'pending' })]),
      status !== 'pass' || c.expected === 'fail' ? el('p', { className: 'aws-meta', text: c.expected === 'fail' ? 'Negative control: proves the grader can fail. Never a delivery subject.' : (status === 'queued' || status === 'running' ? 'Pending: blocks handoff until it finishes.' : 'Blocks handoff.') }) : null,
    ]);
  }

  function verification(p) {
    const head = headOf(p);
    if (!head) return { ok: false, text: 'Not verified: no saved revision known' };
    const latest = Array.from(state.checks.values())
      .filter((c) => c.check_id === 'presentation-heading' && c.subject && c.subject.project_id === p.project_id && c.subject.revision === head && c.current !== false)
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];
    if (!latest) return { ok: false, text: 'Not verified: head ' + sha7(head) + ' not checked' };
    if (latest.status === 'pass') return { ok: true, text: 'Verified: presentation check passed on ' + sha7(head) };
    return { ok: false, text: 'Not verified: head ' + sha7(head) + ' ' + statusText(latest) };
  }

  function renderChecks() {
    const evalOk = areaReady('evaluation') && state.consent === 'ok';
    const p = currentProject();
    const head = headOf(p);
    const run = state.selectedRun ? state.runs.get(state.selectedRun) : null;
    CHECKS.forEach((c) => {
      const b = checkButtons[c.id];
      let why = '';
      if (!evalOk) why = 'evaluation is not ready';
      else if (c.target === 'revision' && !head) why = 'select a copy with a saved revision';
      else if (c.target === 'run' && !run) why = 'select a run in the rehearsal timeline';
      else if (c.target === 'run' && run.status !== 'awaiting_review') why = 'the selected run is not awaiting review';
      b.disabled = Boolean(why);
      if (state.checkPosting.has(c.id)) b.setAttribute('aria-disabled', 'true');
      else b.removeAttribute('aria-disabled');
      const target = c.target === 'revision' ? (head ? 'revision ' + sha7(head) + ' of ' + projectName(p.project_id) : 'no revision')
        : c.target === 'run' ? (run ? 'run ' + run.run_id : 'no run') : 'canned control subject';
      checkHints[c.id].textContent = why ? 'Unavailable: ' + why + '.' : 'Checks ' + target + '.';
      b.title = why ? 'Unavailable: ' + why : 'Checks ' + target;
    });
    checksReasonSlot.replaceChildren(...(evalOk ? [] : [el('p', { className: 'aws-reason', 'data-testid': 'checks-unavailable-reason', text: areaReason('evaluation', 'Checks') })]));
    if (checksMessage.textContent !== state.checkMessage) checksMessage.textContent = state.checkMessage;

    // Revision verdicts for the selected copy: head first, then historical ones.
    const revNodes = [];
    if (p) {
      const items = Array.from(state.checks.values()).filter((c) => c.subject && c.subject.kind !== 'run' && c.subject.project_id === p.project_id && c.subject.revision)
        .sort((a, b) => Number(isHistorical(a, head)) - Number(isHistorical(b, head)) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
      const headLoaded = head && state.revisionChecks.get(p.project_id + '@' + head);
      const headHasPresentation = items.some((c) => c.check_id === 'presentation-heading' && c.subject.revision === head);
      revNodes.push(el('h4', { className: 'aws-label', text: 'Revision checks · ' + projectName(p.project_id) }));
      if (head && headLoaded && headLoaded.loaded && !headHasPresentation) {
        revNodes.push(el('p', { className: 'aws-not-checked', 'data-testid': 'check-not-checked', text: 'Head revision ' + sha7(head) + ': not checked. Run the presentation check; not checked blocks handoff.' }));
      } else if (head && headLoaded && headLoaded.error) {
        revNodes.push(el('p', { className: 'aws-reason', text: 'Verdicts for ' + sha7(head) + ' could not be read: ' + headLoaded.error }));
      }
      if (items.length) revNodes.push(el('ul', { className: 'aws-check-list' }, items.map((c) => checkItem(c, head))));
    }
    checksRevision.replaceChildren(...revNodes);

    // Run verdicts: exercise evidence for the selected run (never about a revision, H7).
    const runNodes = [];
    if (run) {
      const items = Array.from(state.checks.values()).filter((c) => c.subject && c.subject.kind === 'run' && c.subject.run_id === run.run_id)
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      runNodes.push(el('h4', { className: 'aws-label', text: 'Exercise evidence · run ' + run.run_id + ' (' + (run.mode || 'rehearsal') + ')' }));
      if (items.length) runNodes.push(el('ul', { className: 'aws-check-list' }, items.map((c) => checkItem(c, head))));
      else runNodes.push(el('p', { className: 'aws-meta', text: 'Behavior and safety: not checked. Not checked blocks handoff.' }));
    }
    checksRun.replaceChildren(...runNodes);

    const controls = state.controlIds.map((id) => state.checks.get(id)).filter(Boolean);
    checksControls.replaceChildren(...(controls.length ? [
      el('h4', { className: 'aws-label', text: 'Negative controls (requested in this page)' }),
      el('ul', { className: 'aws-check-list' }, controls.map((c) => checkItem(c, head))),
    ] : []));
    const blocking = Array.from(state.checks.values()).filter((c) => c.expected === 'fail' && c.status === 'pass');
    blockingSlot.replaceChildren(...(blocking.length ? [el('p', { className: 'aws-alert', 'data-testid': 'check-release-blocking', role: 'alert', text: 'Release blocked: a negative control passed (' + blocking.map((c) => c.evaluation_id).join(', ') + '). The graders cannot be trusted until this is explained.' })] : []));
  }

  // ---- render: rehearsal --------------------------------------------------------------------
  function stepsFor(run) {
    const ts = run.timestamps || run;
    const steps = [{ label: 'Fixture selected', at: ts.queued_at || ts.accepted_at }];
    if (Number(run.attempts) > 1) steps.push({ label: 'Retry — attempt ' + run.attempts });
    if (ts.running_at) steps.push({ label: 'Job running', at: ts.running_at });
    if (run.status === 'awaiting_review') steps.push({ label: 'Awaiting review', at: ts.finished_at });
    else if (run.status === 'failed') steps.push({ label: 'Run failed — ' + (run.reason || run.error_code || 'no reason recorded'), at: ts.finished_at, bad: true });
    else if (run.status === 'interrupted') {
      steps.push({ label: run.error_code === 'stopped_by_learner' ? 'Interrupted — stopped by learner · run again' : 'Interrupted — run again', at: ts.finished_at, bad: true });
    }
    return steps;
  }

  const timelineItems = new Map(); // run_id -> {li, steps, meta, extra, actions}

  function timelineItem(run) {
    let item = timelineItems.get(run.run_id);
    if (!item) {
      const li = el('li', {
        className: 'aws-tl-item', 'data-testid': 'timeline-item-' + run.run_id, tabindex: '0',
        'aria-describedby': 'aws-tl-hint',
      });
      const meta = el('span', { className: 'aws-tl-meta' });
      const steps = el('span', { className: 'aws-tl-steps' });
      const extra = el('div', { className: 'aws-tl-extra' });
      const actions = el('div', { className: 'aws-tl-actions' });
      li.append(meta, steps, extra, actions);
      li.addEventListener('click', (e) => {
        if (e.target.closest && e.target.closest('button')) return;
        selectRun(run.run_id);
      });
      li.addEventListener('keydown', (e) => {
        if (e.target !== li || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        selectRun(run.run_id);
      });
      item = { li, steps, meta, extra, actions };
      timelineItems.set(run.run_id, item);
    }
    item.meta.textContent = run.run_id + ' · ' + (run.mode || 'rehearsal') + ' · ' + (clockTime(acceptedAt(run)) || 'just now')
      + (Number.isInteger(run.generation) ? ' · generation ' + run.generation : '');
    const signature = JSON.stringify([run.status, run.timestamps, run.reason, run.error_code, run.attempts]);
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
    // Association label and attempt history.
    const assoc = runProject(run);
    const history = Array.isArray(run.attempt_history) ? run.attempt_history : [];
    const extraSig = JSON.stringify([assoc, history.map((a) => [a.attempt, a.status, a.error_code]), assoc ? projectName(assoc.project_id) : '']);
    if (item.extra.getAttribute('data-sig') !== extraSig) {
      item.extra.setAttribute('data-sig', extraSig);
      const nodes = [];
      if (assoc) {
        nodes.push(el('span', { className: 'aws-tl-assoc', 'data-testid': 'run-association-label',
          text: 'Copy ' + projectName(assoc.project_id) + ' @ ' + sha7(assoc.project_revision) + ' — association only (not evidence about the revision)' }));
      }
      if (history.length > 1) {
        nodes.push(el('ol', { className: 'aws-tl-attempts', 'aria-label': 'Attempts' }, history.map((a) => el('li', { 'data-testid': 'timeline-attempt-' + a.attempt },
          ['Attempt ' + a.attempt + ': ' + String(a.status || '').replace(/_/g, ' ') + (a.error_code ? ' · ' + a.error_code : '')]))));
      }
      item.extra.replaceChildren(...nodes);
    }
    // Stop (running) / retry (failed, interrupted).
    const actionSig = String(run.status) + '|' + state.consent;
    if (item.actions.getAttribute('data-sig') !== actionSig) {
      item.actions.setAttribute('data-sig', actionSig);
      const nodes = [];
      if (state.consent === 'ok' && ['accepted', 'queued', 'running'].includes(run.status)) {
        const stop = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-xs', 'data-testid': 'run-stop', text: 'Stop…' });
        stop.addEventListener('click', (e) => { e.stopPropagation(); openStopDialog(run.run_id, stop); });
        nodes.push(stop);
      } else if (state.consent === 'ok' && ['failed', 'interrupted'].includes(run.status)) {
        const retry = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost aws-btn-xs', 'data-testid': 'run-retry', text: 'Retry…' });
        retry.addEventListener('click', (e) => { e.stopPropagation(); openRetryDialog(run.run_id, retry); });
        nodes.push(retry);
      }
      item.actions.replaceChildren(...nodes);
    }
    item.li.setAttribute('data-status', String(run.status || ''));
    if (state.selectedRun === run.run_id) item.li.setAttribute('aria-current', 'true');
    else item.li.removeAttribute('aria-current');
    return item;
  }

  function runInProgress() {
    return sortedRuns().some((r) => !TERMINAL.has(r.status));
  }

  function renderAssociation() {
    const p = currentProject();
    const head = headOf(p);
    const opts = [['', 'none (no copy)']];
    if (p && head) opts.push([p.project_id + '@' + head, 'Copy ' + (p.display_name || p.project_id) + ' @ ' + sha7(head) + ' (head)']);
    const sig = JSON.stringify(opts);
    if (assocSelect.getAttribute('data-options') !== sig) {
      assocSelect.setAttribute('data-options', sig);
      assocSelect.replaceChildren(...opts.map(([v, t]) => el('option', { value: v, text: t })));
    }
    if (!opts.some(([v]) => v === state.association)) state.association = '';
    if (assocSelect.value !== state.association) assocSelect.value = state.association;
  }

  function renderRunControl() {
    if (state.consent === 'missing') {
      runSlot.replaceChildren(el('p', { className: 'aws-reason aws-reason-rose', text: 'Run unavailable: grant proxy consent for "aetherworks-studio" in Settings → Extensions, then reload.' }));
      return;
    }
    renderAssociation();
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
    if (runSlot.firstChild !== assocWrap || runSlot.children.length !== 3) runSlot.replaceChildren(assocWrap, runBtn, runReason);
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
    const gen = state.activeExercise ? state.generation.get(state.activeExercise) : undefined;
    generationText.textContent = 'Fixture generation: ' + (gen ? String(gen) : 'not known yet (no run or reset seen)');
    resetBtn.disabled = !entry || state.consent !== 'ok' || !entry.launchable;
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
    renderChecks();
  }

  function renderDetail() {
    const run = state.selectedRun ? state.runs.get(state.selectedRun) : null;
    if (!run) {
      detail.replaceChildren(el('p', { className: 'aws-meta', text: 'No run selected.' }));
      return;
    }
    const refs = Array.isArray(run.policy_refs) ? run.policy_refs : [];
    const assoc = runProject(run);
    const rows = [
      ['Run', run.run_id], ['Status', String(run.status || '').replace(/_/g, ' ')],
      ['Mode', run.mode], ['Controller', run.controller], ['Writer', run.writer],
      ['Attempts', run.attempts], ['Generation', run.generation],
      ['Job', run.job_id], ['Draft', run.draft_id], ['Artifact hash', run.artifact_hash],
      ['Fixture hash', run.fixture_hash], ['Release', run.release_id],
      ['Associated copy', assoc ? assoc.project_id + ' @ ' + assoc.project_revision + ' (association only)' : null],
    ].concat(refs.map((p) => [p.id, 'v' + p.version + ' · ' + p.hash]));
    detail.replaceChildren(
      el('dl', { className: 'aws-facts' }, rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { className: 'aws-mono', text: v === undefined || v === null || v === '' ? '—' : String(v) })])),
      el('p', { className: 'aws-meta', text: 'Stored-run checks for this run appear in the Checks panel as exercise evidence, labelled with the run\'s mode. They never verify a copy\'s revision.' }),
    );
  }

  function renderAll() {
    renderChrome();
    renderNotices();
    renderRail();
    renderStrip();
    renderFocusSplit();
    renderSplit();
    renderCatalog();
    renderRehearsal();
  }

  // ---- actions ------------------------------------------------------------------------------
  function openRehearsal(exerciseId) {
    if (exerciseId) state.activeExercise = exerciseId;
    const newest = sortedRuns().find((r) => r.exercise_id === state.activeExercise);
    if (newest && (!state.selectedRun || (state.runs.get(state.selectedRun) || {}).exercise_id !== state.activeExercise)) state.selectedRun = newest.run_id;
    state.view = 'rehearsal';
    state.viewChosen = true;
    renderAll();
    rehearsalHeading.focus();
    if (state.selectedRun) refreshRunChecks(state.selectedRun);
  }

  async function startRun() {
    if (runBtn.disabled || runBtn.getAttribute('aria-disabled') === 'true') return;
    const entry = activeEntry();
    const revision = entry && (entry.starter_revision || entry.subject_revision);
    if (!entry || !revision) return;
    const body = { exercise_id: entry.exercise_id, subject_revision: revision, mode: 'rehearsal' };
    const m = /^(prj-[0-9a-f]{12})@([0-9a-f]{40})$/.exec(state.association);
    if (m) { body.project_id = m[1]; body.project_revision = m[2]; }
    state.posting = true;
    state.runMessage = '';
    renderRunControl();
    const res = await apiPost('runs', body);
    state.posting = false;
    if ((res.status === 202 || res.status === 200) && res.body && res.body.run_id) {
      upsertRun({
        run_id: res.body.run_id, status: res.body.status || 'queued', exercise_id: res.body.exercise_id || entry.exercise_id,
        mode: res.body.mode, controller: res.body.controller, writer: res.body.writer, release_id: res.body.release_id,
        project: m ? { project_id: m[1], project_revision: m[2], association: 'context_only' } : undefined,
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
      if (m) {
        state.runMessage = 'The associated copy moved to a new revision. Its head was reloaded; choose the association again, then press Run.';
        state.association = '';
        await refreshSelectedProject();
      } else {
        state.runMessage = 'The starter changed since the catalog loaded. The catalog was refreshed; press Run again.';
      }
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
          if (state.selectedRun === runId) refreshRunChecks(runId);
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
    refreshRunChecks(runId);
    document.dispatchEvent(new CustomEvent('aetherworks:select-job', {
      detail: {
        run_id: run.run_id, job_id: run.job_id || null, mode: run.mode || null,
        controller: run.controller || null, writer: run.writer || null,
      },
    }));
  }

  // ---- stop / retry / reset / delete dialogs -------------------------------------------------
  function itemFallback(runId) {
    return () => {
      const item = timelineItems.get(runId);
      return item && item.li.isConnected ? item.li : null;
    };
  }

  function openStopDialog(runId, trigger) {
    const alert = dialogAlert();
    const confirm = el('button', { type: 'button', className: 'aws-btn aws-btn-primary aws-btn-danger', 'data-testid': 'stop-confirm', text: 'Stop run' });
    const { row } = dialogButtons(confirm, 'stop-cancel', 'Keep running');
    const key = newIdempotencyKey();
    confirm.addEventListener('click', async () => {
      if (confirm.getAttribute('aria-disabled') === 'true') return;
      confirm.setAttribute('aria-disabled', 'true');
      const res = await apiPost('runs/' + runId + '/stop', {}, key);
      confirm.removeAttribute('aria-disabled');
      if (res.status === 200 || res.status === 202) {
        upsertRun({ run_id: runId, status: (res.body && res.body.status) || 'interrupted', error_code: (res.body && res.body.error_code) || 'stopped_by_learner' });
        renderRehearsal(); // removes the stop button: focus falls back to the timeline item
        closeDialog();
        announce('Run ' + runId + ' stopped: interrupted, stopped by learner. No draft was kept.');
        const r = await api('GET', 'runs/' + runId);
        if (r.status === 200 && r.body) { upsertRun(r.body); renderRehearsal(); }
      } else if (res.status === 409 && res.body && res.body.error === 'not_running') {
        alert.textContent = 'The run is no longer running (it finished first); nothing was stopped.';
        refreshRuns();
      } else {
        alert.textContent = failureText(res, 'stop run');
      }
    });
    openDialog({
      testid: 'stop-dialog', title: 'Stop run ' + runId + '?', trigger, fallback: itemFallback(runId), initialFocus: confirm,
      content: [
        el('p', { text: 'The worker is stopped now. The run becomes "Interrupted — stopped by learner" and its native job is marked failed or cancelled. No draft is kept; you can retry it as a new attempt.' }),
        alert, row,
      ],
    });
  }

  function openRetryDialog(runId, trigger) {
    const run = state.runs.get(runId) || {};
    const alert = dialogAlert();
    const confirm = el('button', { type: 'button', className: 'aws-btn aws-btn-primary', 'data-testid': 'retry-confirm', text: 'Retry as attempt ' + ((Number(run.attempts) || 1) + 1) });
    const { row } = dialogButtons(confirm, 'retry-cancel');
    const key = newIdempotencyKey();
    confirm.addEventListener('click', async () => {
      if (confirm.getAttribute('aria-disabled') === 'true') return;
      confirm.setAttribute('aria-disabled', 'true');
      const res = await apiPost('runs/' + runId + '/retry', {}, key);
      confirm.removeAttribute('aria-disabled');
      if ((res.status === 202 || res.status === 200) && res.body) {
        upsertRun({ run_id: runId, status: res.body.status || 'queued', attempts: res.body.attempt || run.attempts });
        state.selectedRun = runId;
        renderRehearsal();
        closeDialog();
        announce('Run ' + runId + ' retried as attempt ' + (res.body.attempt || '?') + '. Earlier attempts are kept.');
        poll(runId);
      } else if (res.status === 409) {
        const code = errorText(res.body);
        alert.textContent = code === 'runner_busy' ? 'The runner is busy; nothing was retried. Try again when it finishes.'
          : code === 'stale_generation' ? 'The fixture was reset since this run; start a new run instead.'
            : code === 'stale_revision' ? 'The starter changed since this run; start a new run instead.'
              : 'This run cannot be retried (' + (code || 'conflict') + ').';
      } else {
        alert.textContent = failureText(res, 'retry run');
      }
    });
    openDialog({
      testid: 'retry-dialog', title: 'Retry run ' + runId + '?', trigger, fallback: itemFallback(runId), initialFocus: confirm,
      content: [
        el('p', { text: 'Starts a new attempt on the same run with a new source key. Earlier attempts, their error codes and their native jobs are kept unchanged.' }),
        alert, row,
      ],
    });
  }

  function openResetDialog() {
    const exerciseId = state.activeExercise;
    if (!exerciseId) return;
    const phrase = 'reset ' + exerciseId;
    const input = el('input', { id: 'aws-reset-input', className: 'aws-input', 'data-testid': 'reset-confirm-input', autocomplete: 'off', spellcheck: 'false' });
    const alert = dialogAlert();
    const confirm = el('button', { type: 'button', className: 'aws-btn aws-btn-primary aws-btn-danger', 'data-testid': 'reset-confirm', text: 'Reset fixture', disabled: true });
    const { row } = dialogButtons(confirm, 'reset-cancel');
    const key = newIdempotencyKey();
    input.addEventListener('input', () => { confirm.disabled = input.value !== phrase; });
    confirm.addEventListener('click', async () => {
      if (confirm.disabled || confirm.getAttribute('aria-disabled') === 'true') return;
      confirm.setAttribute('aria-disabled', 'true');
      const res = await apiPost('exercises/' + exerciseId + '/reset', { confirm: phrase }, key);
      confirm.removeAttribute('aria-disabled');
      if (res.status === 200 && res.body && Number.isInteger(res.body.generation)) {
        state.generation.set(exerciseId, res.body.generation);
        renderRehearsal();
        closeDialog();
        announce('Fixture for ' + exerciseId + ' reset: generation ' + res.body.generation + '. Copies, revisions, checks and earlier runs are unchanged.');
      } else if (res.status === 409) {
        alert.textContent = 'Not reset: a run is in progress. Wait until it finishes.';
      } else {
        alert.textContent = failureText(res, 'reset fixture');
      }
    });
    openDialog({
      testid: 'reset-dialog', title: 'Reset the ' + exerciseId + ' fixture?', trigger: resetBtn, initialFocus: input,
      content: [
        el('p', { text: 'Later runs use a new fixture generation. Your copies, revisions, checks and earlier runs are not touched.' }),
        el('label', { className: 'aws-label', for: 'aws-reset-input' }, ['Type ', el('code', { className: 'aws-mono', text: phrase }), ' to confirm']),
        input, alert, row,
      ],
    });
  }

  function openDeleteDialog(trigger) {
    const p = currentProject();
    if (!p) return;
    const id = p.project_id;
    const affected = el('div', { className: 'aws-delete-list', 'data-testid': 'delete-affected' }, [el('p', { className: 'aws-meta', text: 'Loading what would be removed for ' + id + '…' })]);
    const retained = el('div', { className: 'aws-delete-list', 'data-testid': 'delete-retained' }, [el('p', { className: 'aws-meta', text: 'Runs and evaluation records are kept.' })]);
    const alert = dialogAlert();
    const exportBtn = el('button', { type: 'button', className: 'aws-btn aws-btn-ghost', 'data-testid': 'delete-export', text: 'Download export (optional)' });
    const confirm = el('button', { type: 'button', className: 'aws-btn aws-btn-primary aws-btn-danger', 'data-testid': 'delete-confirm', text: 'Delete copy', disabled: true });
    const { row } = dialogButtons(confirm, 'delete-cancel', 'Cancel');
    let token = null;
    const unknown = (v) => (v === null || v === undefined ? 'unknown' : String(v));

    (async () => {
      const res = await apiPost('projects/' + id + '/delete-preview', {});
      if (res.status === 200 && res.body && typeof res.body.confirm_token === 'string') {
        token = res.body.confirm_token;
        const a = res.body.affected || {};
        const snaps = Array.isArray(a.snapshots) ? a.snapshots : [];
        affected.replaceChildren(
          el('p', { className: 'aws-label', text: 'Removed for copy ' + id }),
          el('ul', {}, [
            el('li', { text: 'Repository: ' + (a.repo || 'learners/' + id) }),
            el('li', { text: 'Working copy: ' + (a.working_copy || 'unknown') }),
            el('li', { text: 'Revision snapshots: ' + snaps.length + (snaps.length ? ' (' + snaps.map(sha7).join(', ') + ')' : '') }),
            el('li', { text: 'Open proposals: ' + unknown(a.proposals) }),
            el('li', { text: 'Runs bound to it: ' + unknown(a.runs_bound) + ' (kept, not deleted)' }),
            el('li', { text: 'Checks bound to it: ' + unknown(a.checks_bound) + ' (kept, not deleted)' }),
          ]),
        );
        const kept = Array.isArray(res.body.retained) ? res.body.retained : [];
        retained.replaceChildren(el('p', { className: 'aws-label', text: 'Kept unchanged' }), el('ul', {}, kept.map((k) => el('li', { text: String(k) }))));
        confirm.disabled = false;
      } else {
        affected.replaceChildren(el('p', { className: 'aws-reason aws-reason-rose', text: 'Cannot prepare the deletion: ' + failureText(res, 'delete preview') + ' Nothing was removed.' }));
      }
    })();

    exportBtn.addEventListener('click', async () => {
      if (exportBtn.getAttribute('aria-disabled') === 'true') return;
      exportBtn.setAttribute('aria-disabled', 'true');
      alert.textContent = '';
      try {
        const resp = await fetch(API + 'projects/' + id + '/export', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': newIdempotencyKey(), Accept: 'application/zip, application/octet-stream, application/json' },
          body: '{}',
        });
        const type = resp.headers.get('Content-Type') || '';
        if (resp.ok && !/json/i.test(type)) {
          const blob = await resp.blob();
          const url = URL.createObjectURL(blob);
          const a = el('a', { href: url, download: id + '-export.zip', className: 'aws-offscreen' });
          root.appendChild(a);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 10000);
          announce('Export of ' + id + ' downloaded. It contains a git bundle and the brief snapshots.');
        } else {
          let body = null;
          try { body = await resp.json(); } catch (e) { body = null; }
          alert.textContent = 'Export failed: ' + failureText({ status: resp.status, body }, 'export');
        }
      } catch (e) {
        alert.textContent = 'Export failed: network error.';
      }
      exportBtn.removeAttribute('aria-disabled');
    });

    confirm.addEventListener('click', async () => {
      if (confirm.disabled || !token || confirm.getAttribute('aria-disabled') === 'true') return;
      confirm.setAttribute('aria-disabled', 'true');
      const res = await apiPost('projects/' + id + '/delete', { confirm_token: token });
      confirm.removeAttribute('aria-disabled');
      if (res.status === 200 && res.body && res.body.deleted) {
        token = null;
        state.projects = state.projects.filter((x) => x.project_id !== id);
        state.details.delete(id);
        if (state.banner && state.banner.project_id === id) state.banner = null;
        if (state.preview && state.preview.project_id === id) state.preview = null;
        if (state.association.startsWith(id + '@')) state.association = '';
        state.selectedProject = state.projects.length ? state.projects[state.projects.length - 1].project_id : null;
        renderAll();
        closeDialog();
        announce('Copy ' + id + ' deleted. Its runs and evaluation records are kept.');
        refreshProjects(false);
      } else if (res.status === 409) {
        token = null;
        confirm.disabled = true;
        alert.textContent = 'Not deleted: the confirmation expired or was already used. Cancel and open the dialog again. Nothing was removed.';
      } else {
        alert.textContent = 'Not deleted: ' + failureText(res, 'delete') + ' Nothing was removed.';
      }
    });

    openDialog({
      testid: 'delete-dialog', title: 'Delete copy ' + (p.display_name || id) + '?', trigger,
      fallback: () => copyHeader.querySelector('[data-testid="delete-project"]') || projectSwitcher.querySelector('button'),
      initialFocus: exportBtn,
      content: [
        el('p', { text: 'Deleting removes this copy\'s repository, working copy and revision snapshots. Runs and evaluation records are kept unchanged, and the deletion is recorded. Other copies are never affected. An export is offered but not required.' }),
        affected, retained, el('div', { className: 'aws-actions' }, [exportBtn]), alert, row,
      ],
    });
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
  browseBtn.addEventListener('click', () => { setView('catalog', true); search.focus(); });
  focusRehearsalBtn.addEventListener('click', () => openRehearsal(null));
  search.addEventListener('input', () => { state.query = search.value; renderCatalog(); });
  scenario.addEventListener('change', () => { if (scenario.value) openRehearsal(scenario.value); });
  runBtn.addEventListener('click', () => { startRun(); });
  saveBtn.addEventListener('click', () => { saveRevision(); });
  previewBtn.addEventListener('click', () => { openPreview(); });
  resetBtn.addEventListener('click', () => openResetDialog());
  assocSelect.addEventListener('change', () => { state.association = assocSelect.value; });
  timelineList.parentNode.insertBefore(el('p', { id: 'aws-tl-hint', className: 'aws-sr', text: 'Press Enter to open this run in the read-only Workbench.' }), timelineList);

  // Display-only messages from the IDE or preview frames: exact origin AND our own frame.
  window.addEventListener('message', (e) => {
    if (!FRAME_ORIGINS.has(e.origin)) return;
    const fromIde = ideFrame && e.source === ideFrame.contentWindow && e.origin === IDE_ORIGIN;
    const fromPreview = previewFrame && e.source === previewFrame.contentWindow && e.origin === PREVIEW_ORIGIN;
    if (!fromIde && !fromPreview) return;
    const data = e.data;
    if (!data || typeof data !== 'object' || data.type !== 'aetherworks:display' || typeof data.text !== 'string') return;
    frameMessage.textContent = (fromIde ? 'IDE says: ' : 'Preview says: ') + data.text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 280);
  });

  document.addEventListener('keydown', (e) => {
    if (!state.open || activeDialog || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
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
      setView(state.view === 'split' ? 'focus' : 'split', true);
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

  // The unsaved indicator follows the projects service's view of the work tree while the
  // learner edits in Agent + Code (contracts §10 `working`).
  window.setInterval(() => {
    if (!state.open || state.view !== 'split' || !state.selectedProject || state.consent !== 'ok') return;
    if (document.visibilityState === 'hidden' || state.save.posting) return;
    refreshSelectedProject();
  }, PROJECT_POLL_MS);

  setSplit(50);
  document.body.appendChild(reopen);
  document.body.appendChild(root);
  setOpen(true);
  refreshAll();
})();
