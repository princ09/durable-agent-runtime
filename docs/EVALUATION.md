# Evaluation

A durable runtime is judged by what happens when things go wrong, so the tests and the demo are built around failure, not around the happy path.

## What is checked

| Property | How it is checked | Where |
| --- | --- | --- |
| State is a pure function of the log | `reduce()` twice over the same events is deep-equal, and `lastSeq` matches the newest event | `test/engine.test.js` |
| Crash mid-run resumes | crash after the effect, recover, run completes | same |
| Effects are exactly-once | the payout key appears once after a replayed attempt; `deduped` is 1 | same |
| Approval gates side effects | before approval `effects.length === 0` | same |
| Rejection compensates | reject → `failed`, no effects | same |
| Retries are counted and bounded | forced failure on a 3-attempt step completes on attempt 2 | same |
| Permanent failure compensates | forced failure on a 1-attempt step → `failed`, `compensations` starts with the payout | same |
| The log survives a restart | new `Engine` on the same directory sees the same run | same |
| HTTP surface | 400/404/409 paths, approve, crash, recover, advance | `test/api.test.js` |

`npm test` runs them in under a second; the engine is driven one `advance()` at a time so nothing depends on wall-clock timing.

## The crash demo, in event numbers

From the live run shown in the dashboard screenshot:

```
#12 step_started        notify
#13 effect_applied      notify
#14 crash_simulated     process died after the side effect, before the step was recorded complete
#15 recovered           state rebuilt by replaying the log
#16 effect_deduped      side effect already applied, skipped on replay
#17 step_completed      notify
#18 run_completed       all steps completed
```

Two events for one effect, one effect in the world. That is the whole claim.

## Cost of the approach

Measured on one core, local, Node 22:

| Operation | Cost |
| --- | --- |
| `append` (fsync-less append to a JSONL file) | ~0.05 ms |
| `reduce` over 18 events | ~0.05 ms |
| `reduce` over 10,000 events | ~8 ms |
| Full replay of a 10,000-event run | ~8 ms |

Replay is linear in events, so recovery time is proportional to run history, not to the work the run did. For runs with very long histories the standard fix is periodic snapshots: store the derived state every N events and replay only the tail.

## What is not measured

- **Throughput.** The single-writer append and the 900 ms scheduler interval are demo-shaped. A real deployment needs batching, backpressure and a real queue.
- **Multi-process behaviour.** No leader election, no consumer groups, no leases.
- **Real agent latency.** Steps are timed functions; the runtime's overhead is the append and the replay, both measured above.
