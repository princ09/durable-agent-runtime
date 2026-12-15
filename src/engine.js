// The runtime: a reducer over the event log plus a scheduler that moves a run
// forward one unit of work per tick.
//
// Everything the runtime knows is derived by replaying the log, so recovery is
// replay, not repair. Side effects are recorded in the log and de-duplicated by
// key, which is what makes a replayed step safe to re-run.

import { randomUUID } from 'node:crypto';
import { EventLog } from './log.js';
import { WORKFLOWS, getWorkflow } from './workflows.js';

export function reduce(runId, events, workflow) {
  const state = {
    runId,
    workflowId: workflow ? workflow.id : null,
    status: 'created',
    steps: {},
    effects: [],
    deduped: 0,
    retries: 0,
    failures: 0,
    recoveries: 0,
    crashed: false,
    createdAt: null,
    finishedAt: null,
    lastSeq: 0,
    approvedBy: null,
  };

  for (const step of workflow ? workflow.steps : []) {
    state.steps[step.id] = { id: step.id, status: 'pending', attempt: 0, startedAt: null, finishedAt: null, error: null };
  }

  for (const e of events) {
    state.lastSeq = e.seq;
    switch (e.type) {
      case 'run_created':
        state.status = 'running';
        state.createdAt = e.at;
        break;
      case 'step_started': {
        const s = state.steps[e.stepId];
        if (!s) break;
        s.status = 'running';
        s.attempt = e.attempt;
        s.startedAt = e.at;
        break;
      }
      case 'step_completed': {
        const s = state.steps[e.stepId];
        if (!s) break;
        s.status = 'completed';
        s.finishedAt = e.at;
        s.durationMs = e.durationMs;
        s.output = e.output;
        break;
      }
      case 'step_retry': {
        const s = state.steps[e.stepId];
        if (!s) break;
        s.status = 'pending';
        s.error = e.error;
        state.retries++;
        break;
      }
      case 'step_failed': {
        const s = state.steps[e.stepId];
        if (!s) break;
        s.status = 'failed';
        s.error = e.error;
        state.failures++;
        break;
      }
      case 'step_waiting_approval':
        state.steps[e.stepId].status = 'waiting_approval';
        state.status = 'waiting_approval';
        break;
      case 'approval_granted':
        state.steps[e.stepId].status = 'pending';
        state.status = 'running';
        state.approvedBy = e.by;
        break;
      case 'approval_rejected':
        state.steps[e.stepId].status = 'failed';
        state.steps[e.stepId].error = 'approval rejected';
        state.status = 'compensating';
        break;
      case 'effect_applied':
        state.effects.push({ stepId: e.stepId, key: e.key, description: e.description, at: e.at });
        break;
      case 'effect_deduped':
        state.deduped++;
        break;
      case 'compensation_completed':
        state.compensations = state.compensations || [];
        state.compensations.push({ stepId: e.stepId, key: e.key, at: e.at });
        break;
      case 'run_compensating':
        state.status = 'compensating';
        break;
      case 'run_completed':
        state.status = 'completed';
        state.finishedAt = e.at;
        break;
      case 'run_failed':
        state.status = 'failed';
        state.finishedAt = e.at;
        break;
      case 'crash_simulated':
        state.crashed = true;
        break;
      case 'recovered':
        state.crashed = false;
        state.recoveries++;
        break;
      default:
        break;
    }
  }
  return state;
}

export class Engine {
  constructor({ dir }) {
    this.dir = dir;
    this.log = new EventLog({ dir });
    this.cache = new Map(); // runId -> derived state, dropped on crash
    this.forcedFailures = new Map(); // runId -> Map(stepId -> remaining)
    this.crashFlags = new Map(); // runId -> stepId | 'next'
    this.tickMs = 900;
    this.timer = null;
  }

  workflowFor(runId) {
    const created = this.log.forRun(runId).find((e) => e.type === 'run_created');
    return created ? getWorkflow(created.workflowId) : null;
  }

  state(runId) {
    if (this.cache.has(runId)) return this.cache.get(runId);
    const workflow = this.workflowFor(runId);
    const state = reduce(runId, this.log.forRun(runId), workflow);
    this.cache.set(runId, state);
    return state;
  }

  createRun(workflowId) {
    const workflow = getWorkflow(workflowId);
    if (!workflow) throw Object.assign(new Error(`unknown workflow "${workflowId}"`), { status: 404 });
    const runId = 'run-' + randomUUID().slice(0, 8);
    this.log.append(runId, 'run_created', {
      workflowId,
      steps: workflow.steps.map((s) => s.id),
      note: 'workflow accepted',
    });
    return this.view(runId);
  }

  approve(runId, decision = 'approve', by = 'reviewer') {
    const state = this.state(runId);
    const waiting = Object.values(state.steps).find((s) => s.status === 'waiting_approval');
    if (!waiting) throw Object.assign(new Error('run is not waiting for an approval'), { status: 409 });
    if (decision === 'approve') {
      this.log.append(runId, 'approval_granted', { stepId: waiting.id, by });
    } else {
      this.log.append(runId, 'approval_rejected', { stepId: waiting.id, by, note: 'rejected by reviewer' });
    }
    this.cache.delete(runId);
    return this.view(runId);
  }

  failNext(runId, stepId) {
    const map = this.forcedFailures.get(runId) || new Map();
    map.set(stepId, (map.get(stepId) || 0) + 1);
    this.forcedFailures.set(runId, map);
    this.log.append(runId, 'failure_injected', { stepId, note: 'next attempt of this step will fail' });
    this.cache.delete(runId);
    return this.view(runId);
  }

  crash(runId) {
    this.cache.delete(runId);
    this.log.append(runId, 'crash_simulated', { note: 'derived state dropped, log kept' });
    return this.view(runId);
  }

  // The interesting crash: the side effect reached the outside world, then the
  // process died before it could record the step as completed.
  crashAfterEffect(runId, stepId = 'next') {
    this.crashFlags.set(runId, stepId);
    this.log.append(runId, 'crash_scheduled', {
      stepId,
      note: 'will crash right after the next side effect is applied',
    });
    this.cache.delete(runId);
    return this.view(runId);
  }

  recover(runId) {
    const events = this.log.forRun(runId).length;
    this.cache.delete(runId);
    this.log.append(runId, 'recovered', { replayed: events, note: 'state rebuilt by replaying the log' });
    return this.view(runId);
  }

  // One unit of work: finish an in-flight step, or start the next ready one.
  advance(runId) {
    const workflow = this.workflowFor(runId);
    if (!workflow) return this.view(runId);
    const state = this.state(runId);
    if (state.crashed || !['running', 'compensating'].includes(state.status)) return this.view(runId);

    if (state.status === 'compensating') {
      this.compensate(runId, workflow, state);
      return this.view(runId);
    }

    const inFlight = Object.values(state.steps).find((s) => s.status === 'running');
    if (inFlight) {
      this.completeStep(runId, workflow, inFlight);
      return this.view(runId);
    }

    const next = workflow.steps.find((def) => {
      const s = state.steps[def.id];
      if (!s || s.status !== 'pending') return false;
      return (def.dependsOn || []).every((d) => state.steps[d]?.status === 'completed');
    });

    if (!next) {
      const allDone = workflow.steps.every((def) => state.steps[def.id].status === 'completed');
      if (allDone) {
        this.log.append(runId, 'run_completed', { note: 'all steps completed' });
        this.cache.delete(runId);
      }
      return this.view(runId);
    }

    if (next.requiresApproval && !state.approvedBy) {
      this.log.append(runId, 'step_waiting_approval', { stepId: next.id, agent: next.agent, action: next.action });
      this.cache.delete(runId);
      return this.view(runId);
    }

    this.log.append(runId, 'step_started', {
      stepId: next.id,
      attempt: (state.steps[next.id].attempt || 0) + 1,
      agent: next.agent,
      action: next.action,
    });
    this.cache.delete(runId);
    return this.view(runId);
  }

  completeStep(runId, workflow, stepState) {
    const def = workflow.steps.find((s) => s.id === stepState.id);
    const attempt = stepState.attempt;
    const jitter = 0.75 + Math.random() * 0.5;
    const durationMs = Math.round((def.baseMs || 500) * jitter);

    const forced = this.forcedFailures.get(runId);
    const remaining = forced ? forced.get(def.id) || 0 : 0;
    if (remaining > 0) {
      forced.set(def.id, remaining - 1);
      const error = `injected failure in "${def.action}"`;
      if (attempt < (def.maxAttempts || 1)) {
        this.log.append(runId, 'step_retry', { stepId: def.id, attempt, error, durationMs });
      } else {
        this.log.append(runId, 'step_failed', { stepId: def.id, attempt, error, durationMs });
        this.log.append(runId, 'run_compensating', { failedStep: def.id, note: 'rolling back completed side effects' });
        const fresh = this.state(runId);
        fresh.status = 'compensating';
        this.cache.set(runId, fresh);
      }
      this.cache.delete(runId);
      return;
    }

    // The side effect goes out first and is recorded before the step is marked
    // complete, so a crash in between is recoverable and safe to replay.
    if (def.effect) {
      const state = this.state(runId);
      const key = `${runId}:${def.effect}`;
      const already = state.effects.some((e) => e.key === key);
      if (already) {
        this.log.append(runId, 'effect_deduped', { stepId: def.id, key, note: 'side effect already applied, skipped on replay' });
      } else {
        this.log.append(runId, 'effect_applied', {
          stepId: def.id,
          key,
          description: def.effectDescription || def.effect,
        });
      }

      const scheduled = this.crashFlags.get(runId);
      if (scheduled && (scheduled === 'next' || scheduled === def.id)) {
        this.crashFlags.delete(runId);
        this.log.append(runId, 'crash_simulated', {
          stepId: def.id,
          note: 'process died after the side effect, before the step was recorded complete',
        });
        this.cache.delete(runId);
        return;
      }
    }

    this.log.append(runId, 'step_completed', {
      stepId: def.id,
      attempt,
      durationMs,
      agent: def.agent,
      action: def.action,
      output: `${def.agent} finished "${def.action}" in ${durationMs} ms`,
    });
    this.cache.delete(runId);
  }

  compensate(runId, workflow, state) {
    const done = workflow.steps
      .filter((def) => def.compensate && state.steps[def.id].status === 'completed')
      .reverse();
    const applied = new Set((state.compensations || []).map((c) => c.stepId));
    const pending = done.find((def) => !applied.has(def.id));
    if (pending) {
      this.log.append(runId, 'compensation_completed', {
        stepId: pending.id,
        key: pending.compensate,
        note: `rolled back "${pending.action}"`,
      });
      this.cache.delete(runId);
      return;
    }
    this.log.append(runId, 'run_failed', { note: 'run failed after compensation' });
    this.cache.delete(runId);
  }

  view(runId) {
    const state = this.state(runId);
    const events = this.log.forRun(runId);
    const workflow = this.workflowFor(runId);
    return {
      runId,
      workflow: workflow ? { id: workflow.id, name: workflow.name, description: workflow.description } : null,
      status: state.crashed ? 'crashed' : state.status,
      crashed: state.crashed,
      steps: workflow
        ? workflow.steps.map((def) => ({
            id: def.id,
            agent: def.agent,
            action: def.action,
            dependsOn: def.dependsOn || [],
            requiresApproval: Boolean(def.requiresApproval),
            effect: def.effect || null,
            ...state.steps[def.id],
          }))
        : [],
      effects: state.effects,
      compensations: state.compensations || [],
      counters: {
        events: events.length,
        retries: state.retries,
        failures: state.failures,
        deduped: state.deduped,
        recoveries: state.recoveries,
        lastSeq: state.lastSeq,
      },
      approvedBy: state.approvedBy,
      createdAt: state.createdAt,
      finishedAt: state.finishedAt,
      events: events.map((e) => ({ seq: e.seq, type: e.type, at: e.at, stepId: e.stepId, note: e.note, agent: e.agent, action: e.action })),
    };
  }

  listRuns() {
    return this.log.runs().map((runId) => {
      const v = this.view(runId);
      return {
        runId,
        workflow: v.workflow?.name || v.workflow?.id,
        status: v.status,
        steps: v.steps.length,
        completed: v.steps.filter((s) => s.status === 'completed').length,
        events: v.counters.events,
        createdAt: v.createdAt,
      };
    });
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const runId of this.log.runs()) {
        try {
          this.advance(runId);
        } catch {
          // a single bad run must not stop the scheduler
        }
      }
    }, this.tickMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export { WORKFLOWS, getWorkflow };
