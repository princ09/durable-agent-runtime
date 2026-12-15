// Dashboard: create runs, watch the event log grow, crash the runtime and recover.

const RENDER_API = 'https://durable-agent-runtime.onrender.com';

const state = { base: '', workflows: [], runId: null, run: null, timer: null };

const $ = (id) => document.getElementById(id);

function detectBase() {
  const saved = localStorage.getItem('dar_api_base');
  if (saved) return saved;
  if (location.hostname.endsWith('github.io')) return RENDER_API;
  return '';
}

function setStatus(text, kind) {
  const el = $('apiStatus');
  el.textContent = text;
  el.className = 'pill ' + (kind === 'ok' ? 'pill-ok' : kind === 'bad' ? 'pill-bad' : 'pill-wait');
}

async function api(path, { method = 'GET', body = null, timeout = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(state.base + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error(data?.error || `API error ${res.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function badge(status) {
  return `<span class="badge ${status}">${status.replace('_', ' ')}</span>`;
}

function renderRun(run) {
  state.run = run;
  $('runCard').hidden = false;
  $('runTitle').textContent = `${run.workflow?.name || run.workflow?.id} · ${run.runId}`;

  $('statusRow').innerHTML = `
    <div class="stat"><span class="k">status</span><b>${run.status}</b></div>
    <div class="stat"><span class="k">events</span><b>${run.counters.events}</b></div>
    <div class="stat"><span class="k">last seq</span><b>${run.counters.lastSeq}</b></div>
    <div class="stat"><span class="k">retries</span><b>${run.counters.retries}</b></div>
    <div class="stat"><span class="k">deduped</span><b>${run.counters.deduped}</b></div>
    <div class="stat"><span class="k">recoveries</span><b>${run.counters.recoveries}</b></div>
    <div class="stat"><span class="k">effects</span><b>${run.effects.length}</b></div>`;

  $('steps').innerHTML = run.steps
    .map(
      (s, i) => `<div class="row">
        <span class="n">${i + 1}</span>
        <span><span class="act">${escapeHtml(s.action)}</span> <span class="who">· ${escapeHtml(s.agent)}${s.requiresApproval ? ' · needs approval' : ''}${s.effect ? ' · side effect' : ''}</span></span>
        ${badge(s.status)}
        <span class="attempts">attempt ${s.attempt || 0}</span>
        <span class="dur">${s.durationMs ? s.durationMs + ' ms' : s.status === 'running' ? 'in flight' : '—'}</span>
      </div>`
    )
    .join('');

  const events = run.events.slice().reverse();
  $('eventCount').textContent = `(${run.events.length} events, newest first)`;
  $('log').innerHTML = events
    .map((e) => {
      const cls = e.type === 'crash_simulated' ? 'crash' : ['run_completed', 'step_completed', 'approval_granted'].includes(e.type) ? 'ok' : ['step_retry', 'step_waiting_approval', 'failure_injected'].includes(e.type) ? 'warn' : '';
      return `<div class="ev ${cls}"><span class="seq">#${e.seq}</span><span class="type">${e.type}</span><span class="note">${escapeHtml(e.note || e.stepId || '')}</span></div>`;
    })
    .join('');

  $('effects').innerHTML = run.effects.length
    ? run.effects
        .map(
          (e) => `<div class="effect"><div class="key">${escapeHtml(e.key)}</div><div>${escapeHtml(e.description || '')}</div><div class="meta">${escapeHtml(e.stepId)} · ${new Date(e.at).toLocaleTimeString()}</div></div>`
        )
        .join('')
    : '<p class="empty">No side effects yet. The payout/page steps are gated behind an approval.</p>';

  $('compensations').innerHTML = (run.compensations || []).length
    ? run.compensations
        .map((c) => `<div class="effect"><div class="key">${escapeHtml(c.key)}</div><div>rolled back ${escapeHtml(c.stepId)}</div></div>`)
        .join('')
    : '<p class="empty">None.</p>';

  const waiting = run.steps.some((s) => s.status === 'waiting_approval');
  $('approve').disabled = !waiting;
  $('reject').disabled = !waiting;
  $('recover').disabled = !run.crashed;
  $('crash').disabled = run.crashed;
  $('crashEffect').disabled = run.crashed;
  $('fail').disabled = run.crashed || ['completed', 'failed'].includes(run.status);
}

async function refresh() {
  if (!state.runId) return;
  try {
    const run = await api(`/v1/runs/${state.runId}`);
    renderRun(run);
    setStatus(`API ok · ${run.status}`, 'ok');
  } catch (err) {
    setStatus('API unreachable', 'bad');
  }
}

async function act(path, body) {
  try {
    const run = await api(`/v1/runs/${state.runId}${path}`, { method: 'POST', body: body || {} });
    renderRun(run);
  } catch (err) {
    $('statusRow').insertAdjacentHTML('beforeend', `<div class="error-box">${escapeHtml(err.message)}</div>`);
  }
}

async function loadRuns() {
  const { runs } = await api('/v1/runs');
  $('runs').innerHTML = runs
    .map(
      (r) => `<button class="run-chip ${r.runId === state.runId ? 'active' : ''}" data-run="${r.runId}">
        <span>${escapeHtml(r.runId)}</span><span class="muted">${escapeHtml(r.workflow || '')}</span>${badge(r.status)}
      </button>`
    )
    .join('');
  for (const chip of document.querySelectorAll('.run-chip')) {
    chip.addEventListener('click', () => {
      state.runId = chip.dataset.run;
      refresh();
      loadRuns();
    });
  }
}

async function createRun() {
  const workflowId = $('workflow').value;
  const run = await api('/v1/runs', { method: 'POST', body: { workflowId } });
  state.runId = run.runId;
  renderRun(run);
  loadRuns();
}

function wire() {
  $('newRun').addEventListener('click', createRun);
  $('approve').addEventListener('click', () => act('/approve', { decision: 'approve', by: 'reviewer' }));
  $('reject').addEventListener('click', () => act('/approve', { decision: 'reject', by: 'reviewer' }));
  $('fail').addEventListener('click', () => act('/fail', {}));
  $('crash').addEventListener('click', () => act('/crash', {}));
  $('crashEffect').addEventListener('click', () => act('/crash', { mode: 'after-effect' }));
  $('recover').addEventListener('click', () => act('/recover', {}));
  $('workflow').addEventListener('change', () => {
    const wf = state.workflows.find((w) => w.id === $('workflow').value);
    $('workflowHint').textContent = wf ? `${wf.description} (${wf.steps} steps)` : '';
  });
}

async function boot() {
  state.base = detectBase();
  $('apiBaseLabel').textContent = state.base ? `api: ${state.base}` : 'api: same origin';
  wire();
  try {
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        const health = await api('/health', { timeout: 8000 });
        if (health.status === 'ok') {
          setStatus(`API ok · ${health.runs} runs`, 'ok');
          break;
        }
      } catch {
        setStatus(attempt === 0 ? 'waking API' : `waking API (${attempt * 3}s)`, 'wait');
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    const { workflows } = await api('/v1/workflows');
    state.workflows = workflows;
    $('workflow').innerHTML = workflows.map((w) => `<option value="${w.id}">${w.name}</option>`).join('');
    $('workflowHint').textContent = `${workflows[0].description} (${workflows[0].steps} steps)`;
    await loadRuns();
    const { runs } = await api('/v1/runs');
    if (runs.length) {
      state.runId = runs[runs.length - 1].runId;
      await refresh();
      await loadRuns();
    }
    state.timer = setInterval(() => {
      refresh();
      loadRuns();
    }, 1500);
  } catch (err) {
    setStatus('API unreachable', 'bad');
    $('runs').innerHTML = `<div class="error-box">${escapeHtml(err.message)}</div>`;
  }
}

boot();
