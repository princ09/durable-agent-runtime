import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start, server, engine } from '../src/server.js';

let base;

test('api: boots with a seeded run', async () => {
  const port = await start(0);
  base = `http://127.0.0.1:${port}`;
  engine.stop(); // the tests drive the runtime themselves
  const health = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(health.status, 'ok');
  assert.ok(health.runs >= 1);
});

test('api: workflow list and run creation', async () => {
  const { workflows } = await fetch(`${base}/v1/workflows`).then((r) => r.json());
  assert.ok(workflows.length >= 3);
  assert.ok(workflows.every((w) => w.steps >= 3));

  const run = await fetch(`${base}/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflowId: 'incident-triage' }),
  }).then((r) => r.json());
  assert.equal(run.status, 'running');
  assert.equal(run.steps.length, 4);
  assert.equal(run.effects.length, 0);
});

test('api: advance, approval gate and recovery over HTTP', async () => {
  const created = await fetch(`${base}/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflowId: 'expense-payout' }),
  }).then((r) => r.json());
  const id = created.runId;

  let view = created;
  for (let i = 0; i < 20 && view.status !== 'waiting_approval'; i++) {
    view = await fetch(`${base}/v1/runs/${id}/advance`, { method: 'POST' }).then((r) => r.json());
  }
  assert.equal(view.status, 'waiting_approval');
  assert.equal(view.effects.length, 0);

  const approved = await fetch(`${base}/v1/runs/${id}/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'approve', by: 'test' }),
  }).then((r) => r.json());
  assert.equal(approved.status, 'running');

  // Crash right after the payout effect, then recover.
  await fetch(`${base}/v1/runs/${id}/crash`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'after-effect', stepId: 'pay' }),
  });
  for (let i = 0; i < 12 && view.status !== 'crashed'; i++) {
    view = await fetch(`${base}/v1/runs/${id}/advance`, { method: 'POST' }).then((r) => r.json());
  }
  assert.equal(view.status, 'crashed');
  assert.ok(view.effects.some((e) => e.key.includes('payment:sent')));

  const recovered = await fetch(`${base}/v1/runs/${id}/recover`, { method: 'POST' }).then((r) => r.json());
  assert.equal(recovered.crashed, false);
  assert.equal(recovered.counters.recoveries, 1);

  for (let i = 0; i < 20; i++) {
    view = await fetch(`${base}/v1/runs/${id}/advance`, { method: 'POST' }).then((r) => r.json());
    if (['completed', 'failed'].includes(view.status)) break;
  }
  assert.equal(view.status, 'completed');
  const payouts = view.effects.filter((e) => e.key.includes('payment:sent'));
  assert.equal(payouts.length, 1);
  assert.equal(view.counters.deduped, 1);
});

test('api: error paths', async () => {
  const badJson = await fetch(`${base}/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{nope',
  });
  assert.equal(badJson.status, 400);

  const unknownWorkflow = await fetch(`${base}/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflowId: 'nope' }),
  });
  assert.equal(unknownWorkflow.status, 404);

  const missingRun = await fetch(`${base}/v1/runs/run-does-not-exist`);
  assert.equal(missingRun.status, 404);

  const create = await fetch(`${base}/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflowId: 'research-brief' }),
  }).then((r) => r.json());
  const approveTooEarly = await fetch(`${base}/v1/runs/${create.runId}/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(approveTooEarly.status, 409);

  const metrics = await fetch(`${base}/metrics`).then((r) => r.json());
  assert.ok(metrics.requests > 0);
  assert.ok(metrics.events > 0);
});

test('api: cleanup', () => {
  server.close();
});
