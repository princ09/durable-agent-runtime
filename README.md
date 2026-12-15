# durable-agent-runtime

Event-sourced durable execution for agent workflows. A run survives a crash, waits for a human, and never pays twice.

- **Live dashboard:** https://princ09.github.io/durable-agent-runtime/
- **API:** https://durable-agent-runtime.onrender.com/health
- **Docs:** [Architecture](docs/ARCHITECTURE.md) · [API](docs/API.md) · [Setup](docs/SETUP.md) · [Samples](docs/SAMPLES.md) · [Evaluation](docs/EVALUATION.md) · [Design notes](docs/DESIGN-NOTES.md)

## The problem

An agent workflow is not a chat: it pages an on-call engineer, sends a payout, publishes a page. Those steps cost money or trust, and they can fail halfway. The three questions every production agent runtime has to answer:

1. The process died mid-run. What happens now?
2. A step needs a human. How does the run wait without holding a thread, and how does a restart remember the answer?
3. The side effect went out but the step was never recorded. How do you avoid doing it twice?

This project answers all three with one mechanism: an append-only event log that is the only source of truth.

## What it does

- **Event-sourced state.** Every transition is an event (`step_started`, `effect_applied`, `approval_granted`, ...). Run state is a pure function of the log, so recovery is replay, not repair.
- **Crash-safe resume.** Dropping the derived state mid-run and replaying the log continues exactly where it stopped, including a step that was in flight.
- **Idempotent side effects.** Every effect carries a key (`runId:effect`). A replayed step finds its key in the log and records `effect_deduped` instead of applying it again.
- **Human approvals as events.** A step marked `requiresApproval` pauses the run; the decision is written to the log, so a restart remembers it and a rejection starts compensation.
- **Retries with attempts.** Per-step `maxAttempts`; a failed attempt emits `step_retry` and the step goes back to pending.
- **Saga compensation.** When a step fails for good, completed side-effecting steps run their compensation in reverse order, then the run fails.
- **Three workflows** ship as examples: incident triage, expense payout, research brief.

## Try it

```bash
npm install
npm test     # 12 tests, under a second
npm start    # http://localhost:8080
```

Then in the dashboard: **New run** → watch the log → **Approve** at the approval gate → **Crash after side effect** → **Recover**. The log shows `effect_deduped` on the replayed attempt and the run finishes with exactly one payout.

## API in one line each

```
POST /v1/runs                    {workflowId}          create a run
GET  /v1/runs/:id                                      state, steps, effects, event log
POST /v1/runs/:id/approve        {decision}            approve or reject the waiting step
POST /v1/runs/:id/fail           {stepId}              make the next attempt fail
POST /v1/runs/:id/crash          {mode:"after-effect"} die after the side effect, before the record
POST /v1/runs/:id/recover                              rebuild state by replaying the log
POST /v1/runs/:id/advance                              one unit of work (the scheduler also ticks)
```

## Layout

```
src/log.js        append-only JSONL event log
src/engine.js     reducer + scheduler (advance, approve, crash, recover, compensate)
src/workflows.js  workflow definitions (steps, approvals, effects, compensations)
src/server.js     HTTP API + static host
docs/             dashboard (GitHub Pages) + documentation
test/             engine and API tests
```

## Honest limits

- **The agents are simulated.** Each step is a timed function with a label, not a model call. The runtime is the subject: swap the step executor for a real agent call and the durability machinery is unchanged.
- **The log is a local file.** It survives a process restart (the tests prove it) but a Render free instance has an ephemeral disk, so a redeploy starts clean. Production needs object storage or a database with the same append-only contract.
- **Single process, single writer.** No leader election, no partitioned consumers, no log compaction or snapshots yet.
- **At-least-once delivery, exactly-once effects.** Steps can run twice; effects are deduplicated by key. That is the standard contract, and it is what the crash demo exercises.
- **No timeouts or leases yet.** A step that hangs forever stays in flight; a lease/heartbeat would be the next piece.

MIT licensed.
