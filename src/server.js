// HTTP API + static host for the dashboard.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, WORKFLOWS, getWorkflow } from './engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.resolve(__dirname, '..', 'docs');
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || path.join(os.tmpdir(), 'agent-runtime');
const RESET_ON_BOOT = process.env.RESET_ON_BOOT !== '0';

const counters = { requests: 0, errors: 0, runsCreated: 0, recoveries: 0, crashes: 0 };
const startedAt = Date.now();

if (RESET_ON_BOOT && fs.existsSync(DATA_DIR)) {
  for (const f of fs.readdirSync(DATA_DIR)) {
    if (f.endsWith('.log')) fs.rmSync(path.join(DATA_DIR, f), { force: true });
  }
}

const engine = new Engine({ dir: DATA_DIR });

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml' };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(DOCS_DIR, '.' + rel);
  if (!filePath.startsWith(DOCS_DIR)) {
    sendJson(res, 403, { error: 'forbidden' });
    return true;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
  res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

async function handle(req, res, pathname) {
  const method = req.method;

  if (method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' });
    return res.end();
  }

  if (method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      runs: engine.listRuns().length,
      events: engine.log.size(),
      node: process.version,
    });
  }

  if (method === 'GET' && pathname === '/metrics') {
    return sendJson(res, 200, {
      ...counters,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      runs: engine.listRuns().length,
      events: engine.log.size(),
      rssMb: +(process.memoryUsage().rss / 1048576).toFixed(1),
    });
  }

  if (method === 'GET' && pathname === '/v1/workflows') {
    return sendJson(res, 200, { workflows: Object.values(WORKFLOWS).map((w) => ({ id: w.id, name: w.name, description: w.description, steps: w.steps.length })) });
  }

  if (method === 'GET' && pathname === '/v1/runs') {
    return sendJson(res, 200, { runs: engine.listRuns() });
  }

  if (method === 'POST' && pathname === '/v1/runs') {
    const body = await readBody(req);
    const workflowId = body.workflowId || 'incident-triage';
    if (!getWorkflow(workflowId)) throw Object.assign(new Error(`unknown workflow "${workflowId}"`), { status: 404 });
    const run = engine.createRun(workflowId);
    counters.runsCreated++;
    return sendJson(res, 201, run);
  }

  if (method === 'GET' && pathname === '/v1/log') {
    const events = engine.log.events.slice(-120).map((e) => ({ seq: e.seq, runId: e.runId, type: e.type, at: e.at, stepId: e.stepId, note: e.note }));
    return sendJson(res, 200, { total: engine.log.size(), events });
  }

  const runMatch = pathname.match(/^\/v1\/runs\/([^/]+)(?:\/(approve|fail|crash|recover|advance))?$/);
  if (runMatch) {
    const runId = decodeURIComponent(runMatch[1]);
    const action = runMatch[2];
    if (!engine.log.forRun(runId).length) throw Object.assign(new Error(`run "${runId}" not found`), { status: 404 });

    if (!action && method === 'GET') return sendJson(res, 200, engine.view(runId));

    if (action === 'approve' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, engine.approve(runId, body.decision === 'reject' ? 'reject' : 'approve', body.by || 'reviewer'));
    }
    if (action === 'fail' && method === 'POST') {
      const body = await readBody(req);
      const state = engine.view(runId);
      const stepId = body.stepId || state.steps.find((s) => s.status === 'pending' || s.status === 'running')?.id;
      if (!stepId) throw Object.assign(new Error('no step available to fail'), { status: 400 });
      return sendJson(res, 200, engine.failNext(runId, stepId));
    }
    if (action === 'crash' && method === 'POST') {
      const body = await readBody(req);
      counters.crashes++;
      if (body.mode === 'after-effect') return sendJson(res, 200, engine.crashAfterEffect(runId, body.stepId || 'next'));
      return sendJson(res, 200, engine.crash(runId));
    }
    if (action === 'recover' && method === 'POST') {
      counters.recoveries++;
      return sendJson(res, 200, engine.recover(runId));
    }
    if (action === 'advance' && method === 'POST') {
      return sendJson(res, 200, engine.advance(runId));
    }
  }

  if (method === 'GET' && pathname === '/v1/openapi.json') return sendJson(res, 200, openapi);

  return null;
}

const openapi = {
  openapi: '3.0.3',
  info: { title: 'Durable agent runtime API', version: '1.0.0' },
  paths: {
    '/health': { get: { summary: 'Liveness probe' } },
    '/metrics': { get: { summary: 'Counters' } },
    '/v1/workflows': { get: { summary: 'List workflow definitions' } },
    '/v1/runs': { get: { summary: 'List runs' }, post: { summary: 'Create a run' } },
    '/v1/runs/{id}': { get: { summary: 'Run state, steps, effects and the event log' } },
    '/v1/runs/{id}/approve': { post: { summary: 'Approve or reject a waiting step' } },
    '/v1/runs/{id}/fail': { post: { summary: 'Make the next attempt of a step fail' } },
    '/v1/runs/{id}/crash': { post: { summary: 'Drop derived state, keep the log' } },
    '/v1/runs/{id}/recover': { post: { summary: 'Rebuild state by replaying the log' } },
    '/v1/runs/{id}/advance': { post: { summary: 'Advance one unit of work' } },
    '/v1/log': { get: { summary: 'Recent events across runs' } },
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = decodeURIComponent(url.pathname);
  counters.requests++;
  try {
    const handled = await handle(req, res, pathname);
    if (handled === null) {
      if ((req.method === 'GET' || req.method === 'HEAD') && serveStatic(req, res, pathname)) return;
      throw Object.assign(new Error(`no route for ${req.method} ${pathname}`), { status: 404 });
    }
  } catch (err) {
    counters.errors++;
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message, status: err.status || 500 });
  }
});

export function start(port = PORT) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      engine.start();
      const seed = engine.createRun('incident-triage');
      counters.runsCreated++;
      const addr = server.address();
      console.log(JSON.stringify({ msg: 'listening', port: addr.port, dataDir: DATA_DIR, seedRun: seed.runId }));
      resolve(addr.port);
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) start();

export { server, engine };
