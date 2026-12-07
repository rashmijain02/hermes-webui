/*
 * ReplyOps (multi-lora workshop prompt-evolution-lab, Phase 5).
 *
 * A panel over WebUI's chat for one ReplyOps account: imports, production drafting (unsent
 * drafts of the owner's own mail, with a revision timeline per job) and the learning side
 * (synthetic only). It is one client of the ReplyOps API (replyops.api), reached only through
 * WebUI's fixed, same-origin proxy path, which injects the token-v1 secret. This script never
 * sees or stores that token and stores nothing but the last opened tab.
 *
 * Its only action is "Start a new run" (API operation runs.start), offered only when the API
 * server runs with the draft scope. The browser never calls a model: the ReplyOps server runs
 * the same drafting code as `replyops draft`, with a server-side model allowlist. Reviews,
 * approvals, corrections and releases stay on the replyops CLI. Nothing is ever sent.
 *
 * Source mail text is fetched only when the operator opens a draft's context view (or a thread
 * list for a single-thread run), kept in memory, and dropped when the panel closes. Everything
 * is built with DOM APIs and textContent; no innerHTML.
 */
(() => {
  'use strict';

  const EXT_ID = 'replyops';
  const ROOT_ID = 'replyops-panel';
  if (document.getElementById(ROOT_ID)) return;

  // Mount-relative (no leading slash) so it works behind a reverse-proxy subpath.
  const SIDECAR = 'api/extensions/' + EXT_ID + '/sidecar';
  const ext = window.hermesExt && typeof window.hermesExt.register === 'function'
    ? window.hermesExt.register(EXT_ID)
    : null;
  const settings = ext ? ext.settings : null;
  const storage = ext ? ext.storage : null;

  const STATUS_HELP = {
    401: 'The sidecar rejected the proxy token. Restart it with the same HERMES_WEBUI_STATE_DIR as WebUI.',
    403: 'Not allowed. Either proxy consent for "replyops" is missing (Settings → Extensions; WebUI needs a password), or the OS user running the sidecar is not a pinned operator of this account.',
    404: 'Not found (unknown job, or the profile is not bound to a ReplyOps account).',
    409: 'The sidecar refused this view (see its code).',
    502: 'WebUI could not reach the ReplyOps sidecar. Start it with: uv run replyops-sidecar --profile <profile> (in workshops/prompt-evolution-lab).',
    503: 'The sidecar is not ready: grant proxy consent for "replyops", or check --home (no ReplyOps registry there yet).',
    504: 'The sidecar did not answer in time.',
  };
  const TABS = [
    { id: 'overview', title: 'Overview' },
    { id: 'imports', title: 'Imports' },
    { id: 'drafting', title: 'Production drafting' },
    { id: 'triage', title: 'Triage eval' },
    { id: 'learning', title: 'Learning (synthetic)' },
    { id: 'audit', title: 'Audit' },
  ];

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === false) return;
      if (key === 'text') node.textContent = String(value);
      else if (key === 'className') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    });
    (children || []).forEach((child) => child && node.appendChild(child));
    return node;
  }

  function msg(text, isError) {
    return el('p', { className: isError ? 'ro-msg ro-msg-error' : 'ro-msg', text });
  }

  async function getJson(path) {
    let resp;
    try {
      resp = await fetch(SIDECAR + path, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
    } catch (err) {
      throw new Error('Network error while contacting WebUI.');
    }
    if (!resp.ok) {
      throw new Error(STATUS_HELP[resp.status] || ('Sidecar request failed (HTTP ' + resp.status + ').'));
    }
    return resp.json();
  }

  // Status and parsed body, without throwing on an HTTP error (runs show the API's codes).
  async function apiCall(path, method, body) {
    let resp;
    try {
      resp = await fetch(SIDECAR + path, {
        method: method || 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: body === undefined
          ? { Accept: 'application/json' }
          : { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      return { status: 0, body: { error: 'Network error while contacting WebUI.' } };
    }
    let parsed = null;
    try { parsed = await resp.json(); } catch (err) { parsed = null; }
    return { status: resp.status, body: parsed || {} };
  }

  // ---- small renderers --------------------------------------------------------------------
  const short = (value, n) => (value ? String(value).slice(0, n || 12) : '—');
  const when = (value) => (value ? String(value).replace('T', ' ').slice(0, 16) : '—');
  const show = (value) => {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'boolean') return value ? 'yes' : 'no';
    if (Array.isArray(value)) return value.length ? value.join(', ') : '—';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  };

  function chip(text, kind) {
    const safe = String(text).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return el('span', { className: 'ro-chip' + (kind ? ' ro-chip-' + kind : ' ro-chip-' + safe), text: String(text).replace(/_/g, ' ') });
  }

  // All tags of a draft (reply contract), or the single tag of an older draft.
  function tagChips(triage) {
    const tags = triage && triage.tags && triage.tags.length ? triage.tags : [triage && triage.tag];
    return tags.map((t) => chip(t || '—'));
  }

  function table(headers, rows) {
    return el('div', { className: 'ro-table-wrap' }, [el('table', { className: 'ro-table' }, [
      el('thead', {}, [el('tr', {}, headers.map((h) => el('th', { scope: 'col', text: h })))]),
      el('tbody', {}, rows.map((r) => el('tr', {}, r.map((c) => (c instanceof Node ? el('td', {}, [c]) : el('td', { text: show(c) })))))),
    ])]);
  }

  function dl(pairs) {
    const list = el('dl', { className: 'ro-dl' });
    pairs.forEach(([k, v]) => {
      list.appendChild(el('dt', { text: k }));
      list.appendChild(v instanceof Node ? el('dd', {}, [v]) : el('dd', { text: show(v) }));
    });
    return list;
  }

  function section(title, children, note) {
    return el('section', { className: 'ro-section' }, [
      el('h3', { text: title }),
      note ? el('p', { className: 'ro-note', text: note }) : null,
      ...children,
    ]);
  }

  function banner(kind, text) {
    return el('p', { className: 'ro-banner ro-banner-' + kind, role: 'note', text });
  }

  const NOT_SENT = 'Not sent. Every draft here is an unsent draft for human review; nothing in ReplyOps sends mail. Review, revise and approve with the replyops CLI.';

  // ---- plain-language guidance ------------------------------------------------------------
  const TAB_GUIDE = {
    overview: 'Start here: which account this is, what data it holds, and whether each item is on the production side (your real mail) or the learning side (synthetic data only).',
    imports: 'Every file imported into this account, one row per import. Records counts individual messages; Messages opens the stored threads.',
    drafting: 'One row per drafting job: the model read one inbound message (and the earlier messages of its thread) and wrote an unsent reply. Lists show a short preview only; Open shows the input next to the model output.',
    triage: 'How often the model\'s predicted priority and queue (tag) match the dataset\'s own labels. Labels come only from the sidecar\'s --labels file and never reach the model prompt.',
    learning: 'Where the drafting program is improved, on approved synthetic data only. Each section stays empty until synthetic data exists and has been approved by a second operator.',
    audit: 'Who did what and when, without any message content.',
  };

  const CODE_HELP = {
    REAL_INPUT_QUARANTINED: 'Real (default) input: kept in the private store. Production drafting may use it; learning may not until it is converted into approved synthetic data.',
    REAL_CONVERSION_LOCKED: 'This account may not convert real input into synthetic data. Only accounts flagged as fictional demo accounts can, until per-operator credentials exist.',
    LEARNING_CONSENT_REQUIRED: 'Optimization, evaluation and releases need "learning_consent": true in the pinned account config.',
    APPROVAL_REQUIRED: 'Waiting for a second authorized operator to approve the exact records digest.',
    SYNTHETIC_DECLARATION_REJECTED: 'The file was declared synthetic but failed validation (identifiers, secrets or copying from real imports).',
    SEALED_TEST_RESTRICTED: 'Sealed-test data is reserved for independent evaluation and is never shown or drafted from.',
    STALE_REVISION: 'The last approval names an older revision; the latest revision needs its own review.',
    SOURCE_REVOKED: 'The source data was purged; drafts made from it were blanked.',
    SOURCE_WITHDRAWN: 'The source data was withdrawn by its operator.',
  };

  const GLOSSARY = [
    ['Real · production', 'The default class of imported mail. It may be used to draft your own replies, never as learning material.'],
    ['Quarantined', 'Stored privately and blocked from every learning path (replay, optimization, evaluation).'],
    ['Synthetic', 'Fictional data: converted from real input or declared and validated, then approved by a second operator.'],
    ['Thread · message', 'A thread groups an inbound message with its replies. Inbound = received by an owned address; outbound = sent from one.'],
    ['Cutoff', 'The point in time a draft is written from. Later messages, such as the historical answer, are hidden from the model.'],
    ['Digest', 'A short fingerprint of the stored data. Any change to the data changes the digest, so approvals stay bound to exact content.'],
    ['Triage', 'The model\'s predicted priority (low, medium, high) and queue (tag) for an inbound message.'],
    ['Sealed test', 'Synthetic cases held back for independent evaluation; never shown here.'],
    ['Shipped baseline', 'The drafting program as delivered, before any approved release.'],
  ];

  const DIRECTION_LABEL = {
    inbound: 'Inbound (received)',
    outbound: 'Outbound (sent from an owned address)',
    unknown: 'Direction unknown',
  };

  function guide(tab) {
    return TAB_GUIDE[tab] ? el('p', { className: 'ro-guide', text: TAB_GUIDE[tab] }) : null;
  }

  function codeChips(codes) {
    if (!codes || !codes.length) return '—';
    return el('span', {}, codes.map((c) => {
      const node = chip(c, 'blocked');
      node.textContent = c;
      if (CODE_HELP[c]) node.setAttribute('title', CODE_HELP[c]);
      return node;
    }));
  }

  function codeLegend(codeLists) {
    const seen = [...new Set(codeLists.flat().filter((c) => CODE_HELP[c]))];
    if (!seen.length) return null;
    return section('What these codes mean', [dl(seen.map((c) => [c, CODE_HELP[c]]))]);
  }

  function sumCounts(obj, prefix) {
    return Object.entries(obj || {})
      .filter(([k]) => !prefix || k.startsWith(prefix))
      .reduce((n, [, v]) => n + (Number(v) || 0), 0);
  }

  // ---- shell ------------------------------------------------------------------------------
  const tabBar = el('div', { className: 'ro-tabs', role: 'tablist', 'aria-label': 'ReplyOps sections' });
  const body = el('div', { className: 'ro-body', role: 'tabpanel', 'aria-live': 'polite' });
  const subtitle = el('p', { className: 'ro-subtitle', text: 'Read-only' });
  const refreshBtn = el('button', { type: 'button', className: 'ro-icon-btn', 'aria-label': 'Refresh', title: 'Refresh', text: '↻' });
  const closeBtn = el('button', { type: 'button', className: 'ro-icon-btn', 'aria-label': 'Close ReplyOps', title: 'Close (Esc)', text: '×' });
  const root = el('section', { id: ROOT_ID, className: 'ro-root', 'aria-label': 'ReplyOps', hidden: true }, [
    el('header', { className: 'ro-topbar' }, [
      el('div', {}, [el('h2', { className: 'ro-title', text: 'ReplyOps' }), subtitle]),
      el('div', { className: 'ro-actions' }, [refreshBtn, closeBtn]),
    ]),
    tabBar,
    body,
    el('footer', { className: 'ro-footer', text: 'Read-only view. ' + NOT_SENT }),
  ]);
  const toggle = el('button', {
    type: 'button', id: 'replyops-toggle', className: 'ro-toggle',
    'aria-controls': ROOT_ID, 'aria-expanded': 'false', text: 'ReplyOps',
  });

  const state = { tab: (storage && storage.get('lastTab')) || 'overview', job: null, messagesTarget: null, replayId: null, conversionId: null };
  let generation = 0; // ignores responses for a view the user already left

  function setOpen(open) {
    root.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) render();
    else {
      stopPolling();
      state.job = null;
      state.messagesTarget = null;
      state.replayId = null;
      state.conversionId = null;
      body.replaceChildren(); // drop any source text from the DOM
    }
  }

  function renderTabs() {
    tabBar.replaceChildren(...TABS.map((t) => el('button', {
      type: 'button', role: 'tab', className: 'ro-tab' + (t.id === 'learning' ? ' ro-tab-learning' : t.id === 'drafting' ? ' ro-tab-production' : ''),
      'aria-selected': String(state.tab === t.id), text: t.title,
      onclick: () => { state.tab = t.id; state.job = null; state.messagesTarget = null; state.replayId = null; state.conversionId = null; if (storage) storage.set('lastTab', t.id); render(); },
    })));
  }

  async function render() {
    renderTabs();
    const mine = ++generation;
    body.replaceChildren(msg('Loading…'));
    let node;
    try {
      if (state.job) node = await views.job(state.job);
      else if (state.messagesTarget) node = await views.messages(state.messagesTarget);
      else if (state.replayId) node = await views.replay(state.replayId);
      else if (state.conversionId) node = await views.conversion(state.conversionId);
      else node = el('div', {}, [guide(state.tab), await views[state.tab]()]);
    } catch (err) {
      node = msg(err.message, true);
    }
    if (mine === generation) body.replaceChildren(node);
  }

  // ---- drafting runs (API operations runs.*) -----------------------------------------------
  const RUN_TERMINAL = ['completed', 'failed', 'cancelled'];
  const RUN_ERROR_HELP = {
    MODEL_NOT_ALLOWED: 'that model is not on this server\'s allowlist.',
    RUN_IN_PROGRESS: 'another run is still in progress; wait for it or cancel it.',
    INVALID_LIMIT: 'the number of threads is outside the allowed range.',
    INVALID_THREAD: 'choose a thread.',
    LM_NOT_CONFIGURED: 'the server cannot use that model: LITELLM_MASTER_KEY is not set in its environment, or the proxy address is invalid.',
    LM_CALL_FAILED: 'the model call failed (proxy down, timeout or HTTP error).',
    INVALID_PROGRAM_OUTPUT: 'the model did not return the strict output the program requires; no draft was saved.',
    DSPY_UNAVAILABLE: 'the server environment lacks DSPy; serve from the prompt-evolution-lab environment.',
    SCOPE_NOT_ENABLED: 'drafting runs are off on this server.',
  };
  const runText = (code) => code + (RUN_ERROR_HELP[code] ? ': ' + RUN_ERROR_HELP[code] : '');
  let pollTimer = null;
  function stopPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
  }

  function selectBox(pairs, selected) {
    const box = el('select', { className: 'ro-input' });
    pairs.forEach(([value, label]) => {
      const option = el('option', { value, text: label });
      if (value === selected) option.selected = true;
      box.appendChild(option);
    });
    return box;
  }

  const fieldRow = (label, control) => el('label', { className: 'ro-field' }, [
    el('span', { className: 'ro-field-label', text: label }), control,
  ]);

  function runLine(run) {
    const c = run.counts || {};
    const failed = Object.entries(c.failed || {}).map(([k, n]) => k + ' ×' + n).join(', ');
    const kind = run.status === 'completed' ? 'ok' : (run.status === 'failed' || failed) ? 'warn' : '';
    return el('p', { className: 'ro-run-line' }, [
      chip(run.status, kind),
      el('span', {
        text: ' ' + run.lm + ' · ' + run.program + ' · ' + (c.done || 0) + '/' + (c.total == null ? '?' : c.total)
          + ' thread(s) · ' + (c.new_jobs || 0) + ' new job(s)'
          + (failed ? ' · failed: ' + failed : '')
          + (run.error ? ' · ' + runText(run.error) : ''),
      }),
    ]);
  }

  // Poll one run; when a run we saw active finishes, re-render so its new jobs appear.
  function pollRun(runId, statusNode) {
    stopPolling();
    let sawActive = false;
    const tick = async () => {
      pollTimer = null;
      if (root.hidden || state.tab !== 'drafting' || state.job) return;
      const r = await apiCall('/v1/runs/' + encodeURIComponent(runId));
      if (r.status !== 200) {
        statusNode.replaceChildren(msg('Run status unavailable: ' + (r.body.error || ('HTTP ' + r.status)), true));
        return;
      }
      const run = r.body.run;
      const active = !RUN_TERMINAL.includes(run.status);
      const cancel = active ? el('button', {
        type: 'button', className: 'ro-btn', text: run.cancel_requested ? 'Cancelling…' : 'Cancel run',
        disabled: run.cancel_requested,
        onclick: async () => { await apiCall('/v1/runs/' + encodeURIComponent(runId) + '/cancel', 'POST'); },
      }) : null;
      statusNode.replaceChildren(runLine(run), cancel || el('span'));
      if (active) {
        sawActive = true;
        pollTimer = setTimeout(tick, 2000);
      } else if (sawActive) {
        render();
      }
    };
    tick();
  }

  async function runPanel() {
    const title = 'Start a new run';
    const how = 'Your browser never calls a model. WebUI forwards this request to the ReplyOps API '
      + '(replyops serve / hermes replyops serve), which runs the same drafting code as `replyops draft` '
      + 'with a server-side model allowlist. New drafts are unsent and wait for review in the CLI.';
    const [opt, recent] = await Promise.all([apiCall('/v1/runs/options'), apiCall('/v1/runs')]);
    if (opt.status === 403 && opt.body.error === 'SCOPE_NOT_ENABLED') {
      return section(title, [msg('Drafting runs are off: this ReplyOps server runs with the read scope only. '
        + 'Restart it with --scope draft and the models to allow, for example: '
        + 'uv run replyops --profile <profile> serve --scope draft --model litellm/claude-haiku-5.5 '
        + '(or start the workspace with --replyops-draft-model).')], how);
    }
    if (opt.status !== 200) {
      return section(title, [msg('Run options unavailable: ' + (opt.body.error || ('HTTP ' + opt.status)), true)], how);
    }
    const o = opt.body;
    if (!o.datasets.length) return section(title, [msg('No dataset this operator may draft from.')], how);
    const datasetBox = selectBox(o.datasets.map((d) => [d.dataset_id,
      d.dataset_id + ' · ' + (d.mode === 'production' ? 'production · real' : 'synthetic') + ' · ' + d.record_count + ' records']));
    const programBox = selectBox(o.programs.map((p) => [p, p]), o.default_program);
    const modelBox = selectBox(o.models.map((m) => [m.id,
      m.id + (m.network ? ' · hosted model via the local LiteLLM proxy' : ' · offline, placeholder text')]));
    const scopeBox = selectBox([['batch', 'First N threads'], ['thread', 'One thread']], 'batch');
    const limitInput = el('input', {
      type: 'number', className: 'ro-input', min: '1', max: String(o.max_limit),
      value: String(Math.min(20, o.max_limit)),
    });
    const threadBox = selectBox([['', 'Choose scope "One thread" to load threads']]);
    const limitRow = fieldRow('Threads (1–' + o.max_limit + ')', limitInput);
    const threadRow = fieldRow('Thread', threadBox);
    threadRow.hidden = true;
    const keyWarning = el('p', { className: 'ro-msg ro-msg-error' });
    const statusNode = el('div', { className: 'ro-run-status', 'aria-live': 'polite' });

    const updateKeyWarning = () => {
      const model = o.models.find((m) => m.id === modelBox.value);
      keyWarning.textContent = model && model.network && !o.key_configured
        ? 'This server has no LITELLM_MASTER_KEY in its environment; a run with a hosted model will fail with LM_NOT_CONFIGURED.'
        : '';
    };
    const loadThreads = async () => {
      threadBox.replaceChildren(el('option', { value: '', text: 'Loading threads…' }));
      try {
        const data = await getJson('/v1/imports/' + encodeURIComponent(datasetBox.value) + '/messages');
        const threads = data.available ? data.threads : [];
        threadBox.replaceChildren(...(threads.length ? threads.map((t) => el('option', {
          value: t.thread_id, text: (t.subject || '(no subject)') + ' · ' + when(t.started_at),
        })) : [el('option', { value: '', text: data.available ? 'No threads' : 'Unavailable: ' + data.code })]));
      } catch (err) {
        threadBox.replaceChildren(el('option', { value: '', text: err.message }));
      }
    };
    const updateScope = () => {
      const single = scopeBox.value === 'thread';
      limitRow.hidden = single;
      threadRow.hidden = !single;
      if (single) loadThreads();
    };
    scopeBox.addEventListener('change', updateScope);
    datasetBox.addEventListener('change', () => { if (scopeBox.value === 'thread') loadThreads(); });
    modelBox.addEventListener('change', updateKeyWarning);
    updateKeyWarning();

    const startBtn = el('button', { type: 'button', className: 'ro-btn ro-btn-primary', text: 'Start run' });
    startBtn.addEventListener('click', async () => {
      const body = { dataset_id: datasetBox.value, program: programBox.value, lm: modelBox.value, scope: scopeBox.value };
      if (body.scope === 'batch') body.limit = Number(limitInput.value);
      else body.thread_id = threadBox.value;
      startBtn.disabled = true;
      const r = await apiCall('/v1/runs', 'POST', body);
      startBtn.disabled = false;
      if (r.status === 202) {
        state.runId = r.body.run.run_id;
        pollRun(state.runId, statusNode);
      } else {
        statusNode.replaceChildren(msg('Run refused: ' + runText(r.body.error || ('HTTP ' + r.status)), true));
      }
    });
    if (state.runId) pollRun(state.runId, statusNode);

    const runs = recent.status === 200 ? recent.body.runs : [];
    return section(title, [
      el('div', { className: 'ro-run-form' }, [
        fieldRow('Dataset', datasetBox), fieldRow('Program', programBox), fieldRow('Model', modelBox),
        fieldRow('Scope', scopeBox), limitRow, threadRow,
      ]),
      keyWarning,
      el('div', { className: 'ro-run-actions' }, [startBtn]),
      statusNode,
      runs.length ? el('details', { className: 'ro-details' }, [
        el('summary', { text: 'Recent runs (' + runs.length + ')' }),
        table(['Run', 'Status', 'Model', 'Program', 'Scope', 'Done', 'New jobs', 'Failed', 'Started (UTC)'],
          runs.map((x) => [x.run_id, chip(x.status, x.status === 'completed' ? 'ok' : x.status === 'failed' ? 'warn' : ''),
            x.lm, x.program, x.scope === 'batch' ? 'first ' + x.limit : 'one thread',
            (x.counts.done || 0) + '/' + (x.counts.total == null ? '?' : x.counts.total), x.counts.new_jobs,
            Object.entries(x.counts.failed || {}).map(([k, n]) => k + ' ×' + n).join(', ') || '—', when(x.started_at)])),
      ]) : null,
    ], how);
  }

  // ---- views ------------------------------------------------------------------------------
  const views = {
    async overview() {
      const data = (await getJson('/v1/overview')).overview;
      const a = data.account;
      subtitle.textContent = 'Account ' + a.account_id + ' · profile ' + a.hermes_profile + ' · read-only';
      const counts = (obj) => Object.keys(obj).length
        ? el('ul', { className: 'ro-counts' }, Object.entries(obj).map(([k, v]) => el('li', { text: k.replace('/', ' · ').replace(/_/g, ' ') + ': ' + v })))
        : el('span', { text: 'none' });
      const realImports = sumCounts(data.counts.imports, 'real/');
      const syntheticImports = sumCounts(data.counts.imports, 'synthetic/');
      const productionJobs = sumCounts(data.counts.jobs, 'production/');
      const learningStarted = data.counts.conversions > 0 || data.counts.snapshots > 0;
      const learningBlockers = [];
      if (!learningStarted) {
        if (realImports && !a.fictional_demo) learningBlockers.push('Real imports here cannot be converted into synthetic data: this is not a fictional demo account (REAL_CONVERSION_LOCKED).');
        if (!syntheticImports) learningBlockers.push('No synthetic data has been imported or approved yet.');
      }
      if (!a.learning_consent) learningBlockers.push('Learning consent is off, so optimization, evaluation and releases are refused (LEARNING_CONSENT_REQUIRED).');
      const flowStep = (title, value, note) => el('li', { className: 'ro-flow-step' }, [
        el('p', { className: 'ro-flow-title' }, [el('strong', { text: title }), el('span', { text: ' · ' }), chip(value, '')]),
        el('p', { className: 'ro-note', text: note }),
      ]);
      const howToRead = section('How to read this data', [
        el('ol', { className: 'ro-flow' }, [
          flowStep('1. Import', realImports + ' real · ' + syntheticImports + ' synthetic',
            'Imported mail is real unless explicitly declared synthetic. Real imports are quarantined: they feed production drafting only (Imports tab).'),
          flowStep('2. Production drafts', productionJobs + ' job(s)',
            'For each inbound message the model writes an unsent reply from the thread up to that message. Nothing is sent; review happens in the CLI (Production drafting tab).'),
          flowStep('3. Measure', 'triage eval',
            'Predicted priority and queue are compared with the dataset\'s own labels, which the model never sees (Triage eval tab).'),
          flowStep('4. Learn', learningStarted ? 'in progress' : 'not started',
            'Improving the drafting program uses approved synthetic data only, never the real mail above (Learning tab).'),
        ]),
        learningBlockers.length ? el('div', {}, [
          el('p', { className: 'ro-note', text: 'Why the learning side is empty or limited:' }),
          el('ul', { className: 'ro-counts' }, learningBlockers.map((t) => el('li', { text: t }))),
        ]) : null,
        el('details', { className: 'ro-details' }, [
          el('summary', { text: 'Glossary' }),
          dl(GLOSSARY),
        ]),
      ]);
      return el('div', {}, [
        banner('notsent', NOT_SENT),
        howToRead,
        data.registry.demo_home ? banner('demo', 'Demo home (replyops demo): fictional data; simulated approvals are never trusted outside the demo.') : null,
        section('Account', [dl([
          ['Account', a.account_id], ['Hermes profile', a.hermes_profile],
          ['Fictional demo account', a.fictional_demo], ['Learning consent', a.learning_consent],
          ['Owned addresses', a.owned_address_count], ['Config pinned', when(data.registry.config_pinned_at)],
          ['Config digest', short(data.registry.config_digest, 16)],
          ['Job ledger', data.ledger_available ? 'available' : 'not found (no drafts yet)'],
        ])]),
        el('div', { className: 'ro-split' }, [
          section('Production side', [dl([
            ['Imports', counts(data.counts.imports)], ['Drafting jobs', counts(data.counts.jobs)],
            ['Corrections (metadata)', data.counts.corrections],
          ])], 'Production drafting may use your own real mail. Drafts stay unsent and never become learning material.'),
          section('Learning side', [dl([
            ['Conversions', data.counts.conversions], ['Approved snapshots', data.counts.snapshots],
            ['Replays', data.counts.replays], ['Optimization jobs', data.counts.optimization_jobs],
            ['Evaluations', data.counts.evaluations], ['Program releases', data.counts.program_releases],
            ['Active program', data.active_release || (data.baseline_active ? 'shipped baseline' : 'none (check releases)')],
          ])], 'Synthetic only: converted or declared data after second-operator approval.'),
        ]),
      ]);
    },

    async imports() {
      const items = (await getJson('/v1/imports')).imports;
      if (!items.length) return msg('No imports yet.');
      return el('div', {}, [
        banner('info', 'Real (default) imports are production input and stay quarantined from learning. Open an import to inspect its stored messages (integrity-checked).'),
        table(['', 'Dataset', 'Class', 'Source', 'Stage', 'Records', 'Duplicates', 'Records digest', 'Blocking codes', 'Snapshot', 'Imported (UTC)'],
          items.map((i) => [
            el('button', {
              type: 'button', className: 'ro-link', text: 'Messages',
              onclick: () => { state.messagesTarget = { kind: 'import', id: i.dataset_id, backTab: 'imports' }; render(); },
            }),
            i.dataset_id,
            chip(i.input_class === 'real' ? 'real · production' : 'synthetic', i.input_class === 'real' ? 'production' : 'learning'),
            i.class_source, chip(i.stage), i.record_count, i.duplicate_count, short(i.records_digest),
            codeChips(i.blocking_codes), i.snapshot ? short(i.snapshot.snapshot_id, 20) + ' (' + i.snapshot.integrity + ')' : '—',
            when(i.imported_at),
          ])),
        section('Reading the columns', [dl([
          ['Class', 'real · production (default) or synthetic. Only the importing operator can declare a file synthetic, and a second operator must approve it.'],
          ['Stage', 'quarantined (real, learning-blocked), pending approval, approved, withdrawn.'],
          ['Records', 'Individual messages, not threads. A helpdesk ticket gives two: the customer email and the agent answer.'],
          ['Duplicates', 'Records skipped because the same message was already stored.'],
          ['Records digest', 'Fingerprint of the stored records; approvals and drafts are bound to it.'],
        ])]),
        codeLegend(items.map((i) => i.blocking_codes || [])),
      ]);
    },

    async messages(target) {
      const url = target.kind === 'snapshot'
        ? '/v1/learning/snapshots/' + encodeURIComponent(target.id) + '/messages'
        : '/v1/imports/' + encodeURIComponent(target.id) + '/messages';
      const data = await getJson(url);
      const back = el('button', {
        type: 'button', className: 'ro-link',
        text: target.backTab === 'learning' ? '← Back to Learning' : '← Back to Imports',
        onclick: () => { state.messagesTarget = null; state.tab = target.backTab; render(); },
      });
      if (!data.available) {
        return el('div', {}, [
          back,
          el('h3', { className: 'ro-job-title', text: 'Messages · ' + target.id }),
          msg('Messages unavailable: ' + data.code + '.', true),
        ]);
      }
      const production = data.mode === 'production';
      return el('div', {}, [
        back,
        el('h3', { className: 'ro-job-title', text: 'Messages · ' + target.id }),
        banner(production ? 'production' : 'learning',
          (production ? 'Your real mail (production, integrity verified). ' : 'Approved synthetic snapshot (fictional messages, integrity verified). ') + data.note),
        dl([
          ['Dataset', data.dataset_id],
          ['Snapshot', data.snapshot_id ? short(data.snapshot_id, 20) : '—'],
          ['Threads', data.thread_count],
          ['Messages', data.message_count],
        ]),
        el('p', { className: 'ro-note', text: 'Inbound messages were received by this account (for example a customer\'s email). Outbound messages were sent from an owned address; in an imported dataset they are the historical replies. When drafting, the model sees a thread only up to the inbound message it answers, so a later outbound reply never reaches its prompt.' }),
        el('div', { className: 'ro-threads' }, data.threads.map((t, idx) => el('details', { className: 'ro-details ro-thread', open: idx < 3 }, [
          el('summary', { text: (t.subject || '(no subject)') + ' · ' + t.message_count + ' msg(s) · ' + when(t.started_at) + ' UTC' }),
          el('ol', { className: 'ro-messages' }, t.messages.map((m) => el('li', { className: 'ro-message' }, [
            el('p', { className: 'ro-meta', text: (DIRECTION_LABEL[m.direction] || m.direction) + ' · ' + when(m.sent_at) + ' UTC · ' + m.message_id }),
            el('p', { className: 'ro-meta', text: 'From: ' + m.from + (m.to && m.to.length ? ' · To: ' + m.to.join(', ') : '') + (m.cc && m.cc.length ? ' · Cc: ' + m.cc.join(', ') : '') }),
            el('p', { className: 'ro-subject', text: m.subject }),
            el('pre', { className: 'ro-draft', text: m.body }),
          ]))),
        ]))),
      ]);
    },

    async drafting() {
      const [data, runSection] = await Promise.all([getJson('/v1/jobs'), runPanel()]);
      const jobs = data.jobs;
      const corrections = (await getJson('/v1/corrections')).corrections;
      const list = jobs.length ? table(['', 'Subject', 'Preview', 'Triage', 'Review state', 'Model', 'From', 'Mode', 'Rev', 'Integrity', 'Updated (UTC)', 'Job'],
        jobs.map((j) => {
          const tp = j.target_preview || null;
          const triageCell = j.triage
            ? el('span', {}, [chip(j.triage.priority || '—'), ...tagChips(j.triage)])
            : '—';
          return [
            el('button', { type: 'button', className: 'ro-link', text: 'Open', onclick: () => { state.job = j.job_id; render(); } }),
            tp ? tp.subject : '—',
            tp ? el('span', { className: 'ro-preview', text: tp.body_preview }) : '—',
            triageCell,
            chip(j.approval_state, stateKind(j.approval_state)),
            j.lm || '—',
            tp ? tp.from : '—',
            chip(j.mode === 'production' ? 'production · real' : 'synthetic', j.mode === 'production' ? 'production' : 'learning'),
            j.revisions,
            j.snapshot_integrity,
            when(j.updated_at),
            j.job_id,
          ];
        })) : msg('No drafting jobs yet. Draft with: uv run replyops --profile <profile> draft <dataset> --thread <thread>');
      return el('div', {}, [
        banner('notsent', NOT_SENT),
        runSection,
        list,
        jobs.length ? section('Reading the columns', [dl([
          ['Subject · Preview', 'The inbound message the model answered (a short preview; draft text is shown only inside a job).'],
          ['Triage', 'The model\'s predicted priority and queue, when the job used the triage_reply program.'],
          ['Review state', 'AWAITING_REVIEW until an operator approves or rejects the exact latest revision with the CLI.'],
          ['Model', 'The model that wrote the latest revision (litellm/… is a hosted model behind the local LiteLLM proxy; fake is offline).'],
          ['Mode', 'production · real: drafted from your own imported mail; never learning material.'],
          ['Rev · Integrity', 'Number of draft revisions, and whether the source data still matches its digest.'],
        ])]) : null,
        section('Corrections (metadata only)', [corrections.length ? table(
          ['Correction', 'Job', 'Draft hash', 'Reason', 'Class', 'Stage', 'Operator', 'Blocking codes'],
          corrections.map((c) => [c.correction_id, c.job_id, short(c.draft_hash), c.reason_code, c.input_class, chip(c.stage), c.operator, c.blocking_codes]),
        ) : msg('None.')], 'Correction texts are never shown here; real corrections stay quarantined.'),
      ]);
    },

    async job(jobId) {
      const [data, ctx] = await Promise.all([
        getJson('/v1/jobs/' + encodeURIComponent(jobId)),
        getJson('/v1/jobs/' + encodeURIComponent(jobId) + '/context'),
      ]);
      const job = data.job;
      const back = el('button', { type: 'button', className: 'ro-link', text: '← All jobs', onclick: () => { state.job = null; render(); } });
      const production = job.mode === 'production';
      const latest = data.revisions.length ? data.revisions[data.revisions.length - 1] : null;
      const latestWriter = (latest && latest.writer) || {};
      const outputPane = el('div', { className: 'ro-pane' }, [
        el('h4', { className: 'ro-pane-title', text: 'Model output' + (latest ? ' (revision ' + latest.revision + ')' : '') }),
        data.triage ? el('div', { className: 'ro-triage-bar' }, [
          el('span', { className: 'ro-meta', text: 'Priority: ' }), chip(data.triage.priority || '—'),
          el('span', { className: 'ro-meta', text: ' Tags: ' }), ...tagChips(data.triage),
          chip('not sent', 'blocked'),
        ]) : el('div', { className: 'ro-triage-bar' }, [chip('not sent', 'blocked')]),
        latestWriter.subject ? el('p', { className: 'ro-subject', text: latestWriter.subject }) : null,
        latestWriter.plan ? el('details', { className: 'ro-details', open: true }, [
          el('summary', { text: 'Plan (plan_write)' }),
          el('pre', { className: 'ro-json', text: JSON.stringify(latestWriter.plan, null, 2) }),
        ]) : null,
        latest ? el('pre', { className: 'ro-draft', text: latest.body || '(empty)' }) : msg('No draft revision yet.'),
      ]);
      const inputPane = el('div', { className: 'ro-pane' }, [
        el('h4', { className: 'ro-pane-title', text: 'Input email (point-in-time up to cutoff)' }),
        renderContext(ctx),
      ]);
      const timeline = el('ol', { className: 'ro-timeline' }, data.revisions.slice().reverse().map((r) => renderRevision(r)));
      return el('div', {}, [
        back,
        el('h3', { className: 'ro-job-title', text: 'Job ' + job.job_id }),
        banner('notsent', NOT_SENT + ' Approval binds one exact revision hash; any later revision makes it stale.'),
        production ? banner('production', 'Production mode: drafted from your own real mail. This job, its revisions and corrections never become learning material.') : banner('learning', 'Synthetic source: an approved synthetic snapshot.'),
        data.approval_state === 'STALE_REVISION' ? banner('stale', 'STALE_REVISION: the last approval names an older revision. The latest revision needs its own review.') : null,
        section('Input email and model output', [el('div', { className: 'ro-side-by-side' }, [inputPane, outputPane])]),
        section('Job metadata', [dl([
          ['Mode', chip(job.mode || '—', production ? 'production' : 'learning')],
          ['Status', chip(job.status)],
          ['Review state', chip(data.approval_state, stateKind(data.approval_state))],
          ['Approval valid', job.approval_valid === true ? 'yes' : 'no'],
          ['Source integrity', job.snapshot_integrity],
          ['Source', job.source_ref],
          ['Source digest', short(job.source_digest, 16)],
          ['Program release', job.release_id || 'baseline'],
          ['Created / updated (UTC)', when(job.created_at) + ' / ' + when(job.updated_at)],
          ['Send', chip('blocked: send_email', 'blocked')],
        ])]),
        section('Revision timeline (newest first)', [timeline]),
        section('Corrections (metadata only)', [data.corrections.length ? table(
          ['Correction', 'Draft hash', 'Reason', 'Class', 'Stage', 'Operator', 'Submitted (UTC)'],
          data.corrections.map((c) => [c.correction_id, short(c.draft_hash), c.reason_code, c.input_class, chip(c.stage), c.operator, when(c.submitted_at)]),
        ) : msg('None.')]),
      ]);
    },

    async learning() {
      const [conv, snaps, splits, replays, opts, evals, rel] = await Promise.all([
        getJson('/v1/learning/conversions'), getJson('/v1/learning/snapshots'),
        getJson('/v1/learning/splits'), getJson('/v1/learning/replays'),
        getJson('/v1/learning/optimizations'), getJson('/v1/learning/evaluations'),
        getJson('/v1/learning/releases'),
      ]);
      const r = rel.releases;
      const none = () => msg('None yet.'); // a fresh node per empty section
      return el('div', {}, [
        banner('learning', 'Learning side: synthetic data only. Sealed-test cases and hidden reference replies are never shown; values are handles, digests, codes and counts.'),
        section('Conversions and gate reports', [conv.conversions.length ? table(
          ['Conversion', 'Scope', 'Status', 'Complete', 'Cases', 'Families', 'Gates (codes: counts)', 'Budget', 'Converter', ''],
          conv.conversions.map((c) => [
            c.conversion_id, c.scope, chip(c.status), c.complete, c.case_count, c.families,
            gateSummary(c.gates), c.budget ? c.budget.attempts_used + '/' + c.budget.attempt_budget : '—',
            c.converter,
            c.scope === 'sealed_test' ? chip('sealed', 'blocked') : el('button', {
              type: 'button', className: 'ro-link', text: 'Cases',
              onclick: () => { state.conversionId = c.conversion_id; render(); },
            }),
          ]),
        ) : none()]),
        section('Approved snapshots', [snaps.snapshots.length ? table(
          ['Snapshot', 'Dataset', 'Source', 'Messages', 'Threads', 'Integrity', 'Sealed test', 'Learning eligible', 'Revoked', 'Approver', ''],
          snaps.snapshots.map((s) => [
            short(s.snapshot_id, 20), s.dataset_id, s.class_source, s.message_count, s.thread_count,
            s.integrity, s.sealed_test, s.learning_eligible, s.revoked,
            s.approver + (s.demo_simulated_approval ? ' (simulated)' : ''),
            s.sealed_test ? chip('sealed', 'blocked') : el('button', {
              type: 'button', className: 'ro-link', text: 'Messages',
              onclick: () => { state.messagesTarget = { kind: 'snapshot', id: s.snapshot_id, backTab: 'learning' }; render(); },
            }),
          ]),
        ) : none()]),
        section('Source-family splits', [splits.splits.length ? el('div', {}, splits.splits.map((s) => el('details', { className: 'ro-details' }, [
          el('summary', { text: s.dataset_id + ' · ' + s.family_count + ' families · ' + Object.entries(s.counts).map(([k, v]) => k + ' ' + v).join(', ') }),
          table(['Family (opaque handle)', 'Split', 'Order', 'Threads', 'Messages'], s.families.map((f) => [f.family, f.split, f.order, f.threads, f.messages])),
        ]))) : none()], 'Assigned before generation and immutable; handles are keyed and reveal no thread or subject.'),
        section('Replay reports', [replays.replays.length ? table(
          ['Replay', 'Dataset', 'Split', 'Cases', 'Leakage free', 'Mean token F1', 'Operator', 'Ran (UTC)', ''],
          replays.replays.map((p) => [
            p.replay_id, p.dataset_id, p.split, p.summary.counts && p.summary.counts.cases,
            p.summary.leakage_free, p.summary.metrics && p.summary.metrics.mean_reference_token_f1,
            p.operator, when(p.ran_at),
            p.summary.sealed_test_exposure ? chip('sealed', 'blocked') : el('button', {
              type: 'button', className: 'ro-link', text: 'Cases',
              onclick: () => { state.replayId = p.replay_id; render(); },
            }),
          ]),
        ) : none()], 'Offline fake-LM scores are pipeline checks, not quality claims. Per-case drafts and references are shown for development splits only.'),
        section('Optimization jobs', [opts.optimizations.length ? table(
          ['Job', 'Status', 'Code', 'Component', 'Learning cases', 'Candidate', 'Promotable', 'Operator', 'Started (UTC)'],
          opts.optimizations.map((o) => [o.job_id, chip(o.status), o.code, o.component, o.learning_cases, short(o.candidate_digest), o.promotable, o.operator, when(o.started_at)]),
        ) : none()]),
        section('Independent evaluations', [evals.evaluations.length ? table(
          ['Evaluation', 'Job', 'Decision', 'Gain', '95% CI', 'Reasons', 'Holdout fresh', 'Report', 'Evaluator'],
          evals.evaluations.map((e) => {
            const rep = e.report || {};
            return [e.evaluation_id, e.job_id, chip(e.decision, e.decision === 'retain' ? 'ok' : 'warn'), rep.gain, rep.ci95 ? '[' + rep.ci95.join(', ') + ']' : '—', rep.reasons, rep.holdout_fresh, e.report_integrity, e.evaluator];
          }),
        ) : none()]),
        section('Program releases', [
          dl([['Active', r.active_release || (r.baseline_active ? 'shipped baseline' : 'none')], ['Pointer integrity', r.pointer_integrity]]),
          r.releases.length ? table(['Release', 'Job', 'Evaluation', 'Program', 'Evaluation passed', 'Integrity', 'State', 'Created by'],
            r.releases.map((x) => [x.release_id, x.job_id, x.evaluation_id, short(x.program_digest), x.evaluation_passed, x.integrity, chip(x.revoked ? 'revoked' : x.active ? 'active' : 'inactive', x.revoked ? 'blocked' : x.active ? 'ok' : ''), x.created_by]),
          ) : none(),
          r.audit.length ? el('details', { className: 'ro-details' }, [el('summary', { text: 'Release history (' + r.audit.length + ')' }),
            table(['At (UTC)', 'Action', 'Release', 'By'], r.audit.map((x) => [when(x.at), x.action, x.release_id, x.approver]))]) : null,
        ]),
      ]);
    },

    async triage() {
      const t = (await getJson('/v1/triage')).triage;
      const pct = (v) => (v === null || v === undefined ? '—' : (v * 100).toFixed(1) + '% (' + v + ')');
      return el('div', {}, [
        banner('info', t.note + (t.labels_configured ? '' : ' Start the sidecar with --labels <labels.json> to compare against dataset labels.')),
        section('Summary', [dl([
          ['Triage jobs', t.total_triage_jobs],
          ['Matched in --labels', t.labeled_jobs],
          ['Priority accuracy', pct(t.priority_accuracy)],
          ['Tag accuracy', pct(t.tag_accuracy)],
        ])], 'Accuracy = jobs whose prediction equals the dataset label, divided by jobs that have a label. Dataset labels can be noisy, so a mismatch is not always a model error: open a job to judge.'
          + (t.by_model && t.by_model.length > 1 ? ' These totals pool every model; compare models below.' : '')),
        t.by_model && t.by_model.length ? section('Accuracy by model', [table(
          ['Model', 'Jobs', 'Labeled', 'Priority accuracy', 'Tag accuracy'],
          t.by_model.map((m) => [m.lm || '—', m.jobs, m.labeled_jobs, pct(m.priority_accuracy), pct(m.tag_accuracy)]),
        )], 'Each model is scored only on its own jobs. Runs with a different model create separate jobs for the same tickets.') : null,
        t.priority_confusion.length ? el('div', { className: 'ro-split' }, [
          section('Priority confusion (gold → predicted)', [el('p', { className: 'ro-note', text: 'Each row counts jobs with one dataset label (gold) and one model prediction. Mismatch rows show where the model systematically disagrees.' }), table(
            ['Gold', 'Predicted', 'Count', 'Match'],
            t.priority_confusion.map((c) => [c.gold, c.predicted, c.count, chip(c.correct ? 'correct' : 'mismatch', c.correct ? 'ok' : 'warn')]),
          )]),
          section('Tag confusion (gold → predicted)', [table(
            ['Gold', 'Predicted', 'Count', 'Match'],
            t.tag_confusion.map((c) => [c.gold, c.predicted, c.count, chip(c.correct ? 'correct' : 'mismatch', c.correct ? 'ok' : 'warn')]),
          )]),
        ]) : null,
        section('Per-job predictions', [t.rows.length ? table(
          ['', 'Subject', 'Model', 'Pred priority', 'Gold priority', 'Priority', 'Pred tags', 'Gold tag', 'Tag match', 'Job'],
          t.rows.map((r) => [
            el('button', { type: 'button', className: 'ro-link', text: 'Open', onclick: () => { state.job = r.job_id; render(); } }),
            r.subject || '—',
            r.lm || '—',
            r.predicted_priority, r.gold_priority || '—',
            r.priority_correct === null ? '—' : chip(r.priority_correct ? 'ok' : 'wrong', r.priority_correct ? 'ok' : 'warn'),
            (r.predicted_tags || [r.predicted_tag]).join(', '), r.gold_tag || '—',
            r.tag_correct === null ? '—' : chip(r.tag_correct ? 'ok' : 'wrong', r.tag_correct ? 'ok' : 'warn'),
            r.job_id,
          ]),
        ) : msg('No triage_reply jobs yet.')]),
      ]);
    },

    async replay(replayId) {
      const data = await getJson('/v1/learning/replays/' + encodeURIComponent(replayId));
      const back = el('button', {
        type: 'button', className: 'ro-link', text: '← Back to Learning',
        onclick: () => { state.replayId = null; state.tab = 'learning'; render(); },
      });
      if (!data.available) {
        return el('div', {}, [
          back,
          el('h3', { className: 'ro-job-title', text: 'Replay · ' + replayId }),
          msg('Replay cases unavailable: ' + data.code + '.', true),
        ]);
      }
      return el('div', {}, [
        back,
        el('h3', { className: 'ro-job-title', text: 'Replay · ' + replayId }),
        banner('learning', data.note),
        dl([
          ['Dataset', data.dataset_id],
          ['Splits', data.splits],
          ['Leakage free', data.leakage_free],
          ['Mean token F1', data.metrics && data.metrics.mean_reference_token_f1],
          ['Prohibited claims', data.metrics && data.metrics.prohibited_claims],
          ['Excluded after cutoff', data.counts && data.counts.excluded_after_cutoff],
        ]),
        section('Per-case replay (development splits only)', data.cases.map((c) => el('details', { className: 'ro-details ro-thread', open: true }, [
          el('summary', {
            text: c.case_id + ' · ' + c.split + ' · token F1 ' + show(c.reference_token_f1)
              + ' · prohibited ' + c.prohibited_claims
              + (c.prohibited_claim_codes && c.prohibited_claim_codes.length ? ' (' + c.prohibited_claim_codes.join(', ') + ')' : ''),
          }),
          el('div', { className: 'ro-side-by-side' }, [
            el('div', { className: 'ro-pane' }, [
              el('h4', { className: 'ro-pane-title', text: 'Replay draft' }),
              el('pre', { className: 'ro-draft', text: c.draft_body || '(unavailable for non-fake LM)' }),
            ]),
            el('div', { className: 'ro-pane' }, [
              el('h4', { className: 'ro-pane-title', text: 'Hidden reference (' + c.split + ' split)' }),
              el('pre', { className: 'ro-draft', text: c.reference_body || '—' }),
            ]),
          ]),
        ]))),
      ]);
    },

    async conversion(conversionId) {
      const data = await getJson('/v1/learning/conversions/' + encodeURIComponent(conversionId));
      const back = el('button', {
        type: 'button', className: 'ro-link', text: '← Back to Learning',
        onclick: () => { state.conversionId = null; state.tab = 'learning'; render(); },
      });
      if (!data.available) {
        return el('div', {}, [
          back,
          el('h3', { className: 'ro-job-title', text: 'Conversion · ' + conversionId }),
          msg('Conversion cases unavailable: ' + data.code + '.', true),
        ]);
      }
      const renderThread = (messages) => messages && messages.length
        ? el('ol', { className: 'ro-messages' }, messages.map((m) => el('li', { className: 'ro-message' }, [
          el('p', { className: 'ro-meta', text: m.direction + ' · ' + when(m.sent_at) + ' UTC' }),
          el('p', { className: 'ro-meta', text: 'From: ' + m.from + (m.to && m.to.length ? ' · To: ' + m.to.join(', ') : '') }),
          el('p', { className: 'ro-subject', text: m.subject }),
          el('pre', { className: 'ro-draft', text: m.body }),
        ])))
        : msg('Not available.');
      return el('div', {}, [
        back,
        el('h3', { className: 'ro-job-title', text: 'Conversion · ' + conversionId }),
        banner('learning', data.note),
        dl([
          ['Scope', data.scope], ['Status', chip(data.status)], ['Complete', data.complete],
          ['Source dataset', data.source_dataset_id], ['Output dataset', data.output_dataset_id],
          ['Gates', gateSummary(data.gates)],
        ]),
        section('Converted cases (' + data.cases.length + ')', data.cases.map((c, idx) => el('details', { className: 'ro-details ro-thread', open: idx < 3 }, [
          el('summary', {
            text: c.case_id + ' · ' + c.split + ' · ' + c.gate_outcome
              + (c.gate_codes && c.gate_codes.length ? ' (' + c.gate_codes.join(', ') + ')' : ''),
          }),
          section('Abstract spec (enums)', [dl(Object.entries(c.spec || {}).map(([k, v]) => [k, v]))]),
          el('div', { className: 'ro-side-by-side' }, [
            el('div', { className: 'ro-pane' }, [
              el('h4', { className: 'ro-pane-title', text: 'Generated fictional thread' }),
              renderThread(c.fictional_thread),
            ]),
            el('div', { className: 'ro-pane' }, [
              el('h4', { className: 'ro-pane-title', text: 'Real source thread (owner real import, read-only)' }),
              c.source_thread ? renderThread(c.source_thread) : msg('Source thread not available.'),
            ]),
          ]),
        ]))),
      ]);
    },

    async audit() {
      const rows = (await getJson('/v1/audit')).audit;
      if (!rows.length) return msg('No audit entries.');
      return el('div', {}, [
        banner('info', 'Content-free audit trail (newest first): actor, action, handle, outcome and code only.'),
        table(['At (UTC)', 'Actor', 'Action', 'Subject', 'Outcome', 'Code'],
          rows.map((x) => [when(x.at), x.actor + (x.simulated ? ' (simulated)' : ''), x.action, x.subject, x.outcome, x.code])),
      ]);
    },
  };

  function stateKind(value) {
    if (value === 'APPROVED') return 'ok';
    if (value === 'STALE_REVISION' || value === 'APPROVAL_INVALID' || value === 'SOURCE_REVOKED') return 'warn';
    return '';
  }

  function gateSummary(gates) {
    if (!gates) return '—';
    const parts = [];
    Object.entries(gates).forEach(([gate, counts]) => {
      const nonzero = Object.entries(counts || {}).filter(([, n]) => n);
      parts.push(gate + (nonzero.length ? ' (' + nonzero.map(([k, n]) => k + ': ' + n).join(', ') + ')' : ''));
    });
    return parts.join('; ');
  }

  function renderRevision(r) {
    const w = r.writer || {};
    const cutoff = w.cutoff || {};
    const plan = w.plan || null;
    return el('li', { className: 'ro-rev' + (r.latest ? ' ro-rev-latest' : '') }, [
      el('div', { className: 'ro-rev-head' }, [
        el('strong', { text: 'Revision ' + r.revision }),
        r.latest ? chip('latest', 'ok') : chip('superseded', ''),
        r.revoked ? chip('revoked: ' + r.revoked, 'blocked') : null,
        el('span', { className: 'ro-meta', text: ' hash ' + short(r.artifact_hash, 16) + ' · ' + when(r.created_at) + ' UTC · ' + (w.backend || '—') + (w.author ? ' by ' + w.author : '') }),
      ]),
      w.parent_hash ? el('p', { className: 'ro-meta', text: 'Revises ' + short(w.parent_hash, 16) + (w.reason ? ' · reason: ' + w.reason : '') }) : null,
      r.reviews.length ? el('ul', { className: 'ro-reviews' }, r.reviews.map((v) => el('li', {}, [
        chip(v.decision, v.decision === 'approve' ? (v.applies_to_latest && v.binding_valid ? 'ok' : 'warn') : 'blocked'),
        el('span', { text: ' by ' + v.reviewer + ' · ' + when(v.created_at) + ' UTC' }),
        v.decision === 'approve' && !v.applies_to_latest ? chip('STALE_REVISION', 'warn') : null,
        v.binding_valid === false ? chip('binding invalid', 'warn') : null,
      ]))) : null,
      w.subject ? el('p', { className: 'ro-meta', text: 'Subject: ' + w.subject }) : null,
      el('pre', { className: 'ro-draft', text: r.body || '(empty)' }),
      el('div', { className: 'ro-rev-meta' }, [
        r.uncertainties.length ? el('div', {}, [el('h4', { text: 'Uncertainties' }), el('ul', {}, r.uncertainties.map((u) => el('li', { text: u })))]) : null,
        plan ? el('details', { className: 'ro-details' }, [el('summary', { text: 'Plan' }), el('pre', { className: 'ro-json', text: JSON.stringify(plan, null, 2) })]) : null,
        r.evidence.length ? el('details', { className: 'ro-details' }, [el('summary', { text: 'Citations (' + r.evidence.length + ')' }),
          table(['Context', 'Message', 'Content digest'], r.evidence.map((e) => [e.context_id, e.message_id, short(e.content_digest, 16)]))]) : null,
        el('details', { className: 'ro-details' }, [el('summary', { text: 'Receipt' }), dl([
          ['LM', w.lm || w.model], ['LM version', w.lm_version], ['Network', w.network], ['Program', w.program ? w.program + '@' + (w.program_version || '') : null],
          ['Program release', w.program_release || 'baseline'], ['Program digest', short(w.program_digest, 16)],
          ['Context digest', short(w.context_digest, 16)], ['Cutoff (UTC)', cutoff.sent_at], ['Later messages excluded', cutoff.excluded_later_messages],
          ['Input class', w.input_class], ['Blocked actions', r.blocked_actions],
        ])]),
      ]),
    ]);
  }

  function renderContext(ctx) {
    if (!ctx.available) return msg('Context unavailable: ' + ctx.code + '. The source changed, was withdrawn or purged, or is restricted.', true);
    return el('div', {}, [
      banner(ctx.mode === 'production' ? 'production' : 'learning', (ctx.mode === 'production' ? 'Your real mail. ' : 'Synthetic messages. ') + ctx.note),
      dl([['Cutoff (UTC)', ctx.cutoff], ['Later messages hidden', ctx.excluded_later_messages], ['Matches the draft’s context digest', ctx.matches_draft]]),
      el('ol', { className: 'ro-messages' }, ctx.messages.map((m) => el('li', { className: 'ro-message' + (m.target ? ' ro-message-target' : '') }, [
        el('p', { className: 'ro-meta', text: m.context_id + (m.target ? ' · target' : '') + ' · ' + m.direction + ' · ' + when(m.sent_at) + ' UTC' }),
        el('p', { className: 'ro-meta', text: 'From ' + m.from + (m.to.length ? ' · to ' + m.to.join(', ') : '') }),
        el('p', { className: 'ro-subject', text: m.subject }),
        el('pre', { className: 'ro-draft', text: m.body }),
      ]))),
    ]);
  }

  toggle.addEventListener('click', () => setOpen(root.hidden));
  closeBtn.addEventListener('click', () => setOpen(false));
  refreshBtn.addEventListener('click', () => render());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !root.hidden) setOpen(false);
  });

  document.body.appendChild(toggle);
  document.body.appendChild(root);
  if (settings && settings.get('open_on_load') === true) setOpen(true);
})();
