# Architecture

## One source of truth

```
      HTTP                    Engine                        Disk
  ┌──────────┐   create   ┌──────────────────┐   append   ┌──────────────┐
  │ server.js│───────────▶│  advance(run)    │───────────▶│ runs.log     │
  │  routes  │  approve   │  approve(run)    │            │ (JSONL,      │
  │          │  crash     │  crash/recover   │◀───────────│  append-only)│
  └──────────┘            └────────┬─────────┘   replay   └──────────────┘
                                   │
                            reduce(events)
                                   ▼
                          derived run state
                       (steps, effects, counters)
```

The engine holds no authoritative state. `reduce(runId, events, workflow)` rebuilds everything from the log, and the cache in front of it is dropped on every write and on every crash. That is why recovery is a `replay` call rather than a repair routine.

## Event vocabulary

| Event | Meaning |
| --- | --- |
| `run_created` | workflow accepted; steps are initialised from the definition |
| `step_started` | a step began an attempt (carries the attempt number) |
| `step_completed` | attempt finished (carries the simulated duration and output) |
| `step_retry` | attempt failed but the step has attempts left |
| `step_failed` | attempts exhausted |
| `step_waiting_approval` | step needs a human decision; run status becomes `waiting_approval` |
| `approval_granted` / `approval_rejected` | the decision, recorded forever |
| `effect_applied` | a side effect reached the outside world (key + description) |
| `effect_deduped` | a replayed attempt found its effect already applied |
| `run_compensating` | rollback started after a permanent failure |
| `compensation_completed` | one compensation ran |
| `run_completed` / `run_failed` | terminal states |
| `crash_simulated` / `recovered` | the durability demo, recorded like any other event |
| `failure_injected` | a test hook: the next attempt of a step will fail |

## The scheduler

`advance(runId)` does exactly one unit of work per call, which makes the whole runtime testable without timers:

1. If the run is `compensating`, run the next compensation in reverse order, or fail the run.
2. If a step is in flight (`step_started` with no `step_completed`), finish it.
3. Otherwise start the next ready step (all dependencies completed), pausing for approval if the step requires one.

A background interval calls `advance` on every run every 900 ms so the dashboard moves on its own. Tests set the interval out of the way and call `advance` directly.

## Why the effect is written before the completion

The crash that matters is the one between "the money left the account" and "the log says the step finished". The runtime writes `effect_applied` first and `step_completed` second, so replay always knows the effect happened, and the re-run is deduplicated:

```
#14 crash_simulated   process died after the side effect, before the step was recorded complete
#15 recovered         state rebuilt by replaying the log
#16 effect_deduped    side effect already applied, skipped on replay
```

The test `a crash between the side effect and the step record is replayed, not repeated` asserts exactly this: two effects exist in the log for the payout step's attempts, one payout is recorded.

## Approvals

`requiresApproval` steps emit `step_waiting_approval` and the run stops consuming work. The approval is an event, so:

- a restart does not forget that it was granted;
- a rejection is durable and moves the run into `compensating`;
- the dashboard can show who approved what (`approvedBy`).

Nothing holds a thread while waiting, which is the difference between a durable runtime and a loop with `await`.

## Compensation

`compensate()` walks the completed steps that declare a `compensate` key, in reverse order, and records one `compensation_completed` per step, then fails the run. It is a saga, not a transaction: the reverse actions are new effects with their own keys.

## Concurrency and storage

- Single process, single writer. `appendFileSync` gives durability at the cost of throughput; a batched writer is the obvious upgrade.
- One log file for all runs; `EventLog.byRun` indexes in memory.
- A torn last line (what a real crash looks like) is skipped on load rather than failing the process.
- The log is loaded at boot, so an engine restart resumes existing runs (proved by a test).

## Failure modes

| Situation | Behaviour |
| --- | --- |
| Process dies mid-step | step is in flight on replay; next `advance` re-runs it, effects dedupe |
| Process dies after approval | approval is in the log, run continues |
| Step fails past `maxAttempts` | compensation runs, run fails |
| Approval rejected | compensation runs, run fails |
| Unknown run id | `404` |
| Approve when nothing is waiting | `409` |
| Corrupt last log line | skipped at load |
