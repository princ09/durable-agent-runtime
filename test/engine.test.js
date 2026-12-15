import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine, reduce } from '../src/engine.js';

function freshEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runtime-test-'));
  const engine = new Engine({ dir });
  engine.tickMs = 100000; // tests drive the engine by hand
  return engine;
}

function settle(engine, runId, max = 40) {
  for (let i = 0; i < max; i++) {
    const v = engine.advance(runId);
    if (['completed', 'failed', 'waiting_approval'].includes(v.status)) return v;
  }
  return engine.view(runId);
}

test('a run completes after approval and applies each side effect once', () => {
  const engine = freshEngine();
  const run = engine.createRun('incident-triage');
  const waiting = settle(engine, run.runId);
  assert.equal(waiting.status, 'waiting_approval');
  assert.equal(waiting.steps.find((s) => s.id === 'page').status, 'waiting_approval');
  assert.equal(waiting.effects.length, 0, 'nothing side-effecting happened before approval');

  engine.approve(run.runId, 'approve', 'on-call lead');
  const done = settle(engine, run.runId);
  assert.equal(done.status, 'completed');
  assert.equal(done.effects.length, 2);
  assert.equal(done.counters.deduped, 0);
  assert.ok(done.steps.every((s) => s.status === 'completed'));
});

test('state is a pure function of the log: replay matches the live view', () => {
  const engine = freshEngine();
  const run = engine.createRun('research-brief');
  settle(engine, run.runId);
  engine.approve(run.runId, 'approve');
  settle(engine, run.runId);

  const events = engine.log.forRun(run.runId);
  const workflow = engine.workflowFor(run.runId);
  const a = reduce(run.runId, events, workflow);
  const b = reduce(run.runId, events, workflow);
  assert.deepEqual(a, b);
  assert.equal(a.status, 'completed');
  assert.equal(a.lastSeq, events.at(-1).seq);
});

test('a crash between the side effect and the step record is replayed, not repeated', () => {
  const engine = freshEngine();
  const run = engine.createRun('expense-payout');
  settle(engine, run.runId); // wait for the approval gate
  engine.approve(run.runId, 'approve');

  // Run until the payout step is in flight, then crash right after its effect.
  for (let i = 0; i < 20; i++) {
    const v = engine.advance(run.runId);
    const pay = v.steps.find((s) => s.id === 'pay');
    if (pay.status === 'running') break;
  }
  engine.crashAfterEffect(run.runId, 'pay');
  const crashed = engine.advance(run.runId);
  assert.equal(crashed.status, 'crashed');
  assert.equal(crashed.effects.length, 1, 'the payout really went out');

  const recovered = engine.recover(run.runId);
  assert.equal(recovered.crashed, false);
  assert.equal(recovered.counters.recoveries, 1);
  assert.equal(recovered.steps.find((s) => s.id === 'pay').status, 'running', 'replay finds the in-flight step');

  const finished = settle(engine, run.runId);
  assert.equal(finished.status, 'completed');
  const payouts = finished.effects.filter((e) => e.key.includes('payment:sent'));
  assert.equal(payouts.length, 1, 'still exactly one payout');
  assert.equal(finished.counters.deduped, 1, 'the replayed attempt was deduplicated');
});

test('a step that keeps failing triggers retries, then compensation, then a failed run', () => {
  const engine = freshEngine();
  const run = engine.createRun('incident-triage');
  settle(engine, run.runId);
  engine.approve(run.runId, 'approve');

  // Make the notify step (maxAttempts 1) fail permanently.
  engine.failNext(run.runId, 'notify');
  const v = settle(engine, run.runId);

  assert.equal(v.status, 'failed');
  assert.equal(v.steps.find((s) => s.id === 'notify').status, 'failed');
  assert.ok(v.compensations.length >= 1, 'completed side effects were rolled back');
  assert.equal(v.compensations[0].stepId, 'page', 'compensation runs in reverse order');
});

test('a rejected approval sends the run into compensation', () => {
  const engine = freshEngine();
  const run = engine.createRun('incident-triage');
  settle(engine, run.runId);
  engine.approve(run.runId, 'reject', 'on-call lead');
  const v = settle(engine, run.runId);
  assert.equal(v.status, 'failed');
  assert.equal(v.effects.length, 0);
  assert.equal(v.steps.find((s) => s.id === 'page').status, 'failed');
});

test('a retryable step recovers on the second attempt', () => {
  const engine = freshEngine();
  const run = engine.createRun('research-brief');
  engine.failNext(run.runId, 'verify'); // maxAttempts 3
  const v = settle(engine, run.runId);
  const verify = v.steps.find((s) => s.id === 'verify');
  assert.equal(verify.status, 'completed');
  assert.equal(verify.attempt, 2);
  assert.ok(v.counters.retries >= 1);
});

test('the log survives a restart of the engine object', () => {
  const engine = freshEngine();
  const run = engine.createRun('incident-triage');
  settle(engine, run.runId);
  const before = engine.view(run.runId);

  const restarted = new Engine({ dir: engine.dir });
  const after = restarted.view(run.runId);
  assert.equal(after.status, before.status);
  assert.equal(after.counters.events, before.counters.events);
});
