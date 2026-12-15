# Design notes

## Why event sourcing rather than checkpoints

A checkpoint says "here is the state". An event log says "here is how we got here", which is what you need when the failure is *inside* a step: the log shows a step that started and never finished, so replay knows to re-run it. Checkpoints have to encode that case as a special "in flight" flag; the log gets it for free.

Cost: storage grows with history and replay is linear. Snapshots are the standard mitigation, and the `reduce` function is already the seam for them.

## Why the effect is written before the step completion

Ordering is the whole design. If the completion were written first, a crash between the two would lose the fact that the side effect happened, and recovery would either skip a real effect or repeat it silently. Writing the effect first makes the window recoverable and the re-run safe.

The alternative is exactly-once side effects through distributed transactions (two-phase commit with the external system). Almost no third-party API offers that, which is why idempotency keys are the industry answer.

## Idempotency key shape

`${runId}:${effect}`. Stable across retries and replays, unique per run, readable in the log. A retried step keeps the same key, so the second attempt is a no-op; a new run gets a new key and really does pay again.

## Approvals as events, not waits

A run waiting for a human is not an `await`: the process can die, the approval can arrive tomorrow, and the run must still be correct. Recording the decision as an event makes the wait free and the answer durable. It also gives an audit trail for free: who approved what, when.

## Compensation over rollback

Once a payout leaves, there is no rollback, only a reverse action. The runtime therefore records compensations as new effects with their own keys, in reverse order, and marks the run failed only after they run. That is the saga pattern; the alternative (pretending a distributed transaction exists) is how money disappears.

## Single writer

`appendFileSync` is the simplest thing that is actually durable. It serialises all writes through one process, which is fine for a demo and honest about its ceiling. The upgrade path is a log service (Kafka, Postgres with an append-only table and a monotonic sequence) plus a consumer that owns the derived state.

## What the simulated agents hide

Each step is a timed function with a label. The runtime does not care what a step does: it starts it, records the attempt, and expects a completion or a failure. Swapping in a real agent call means wrapping it so it reports those three things, and making its side effects idempotent by the same key. Nothing else in the engine changes.

## What production would add next

1. **Leases and heartbeats** so a hung step is detected and retried instead of blocking its run forever.
2. **Snapshots** so replay is bounded.
3. **Timers and scheduled steps** (`wait_until`), which is most of what real workflows need.
4. **Parallel branches** — the DAG is already there; the scheduler currently runs one step at a time.
5. **Auth and tenancy** on the API; today every endpoint is open because the dashboard drives it.
6. **Backpressure** on the writer, plus metrics per event type.
