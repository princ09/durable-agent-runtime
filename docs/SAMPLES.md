# Sample runs

Real responses from a local server.

## 1. Create a run

```bash
curl -s -X POST localhost:8080/v1/runs -H 'content-type: application/json' -d '{"workflowId":"expense-payout"}'
```

```json
{"runId":"run-4d0c9a11","workflow":{"id":"expense-payout","name":"Expense payout"},
 "status":"running",
 "steps":[{"id":"validate","agent":"clerk","action":"validate claim","status":"pending","attempt":0}, "…"],
 "effects":[],"counters":{"events":1,"retries":0,"failures":0,"deduped":0,"recoveries":0,"lastSeq":1},"events":[]}
```

## 2. Watch it reach the approval gate

The scheduler ticks every 900 ms. Poll the run:

```bash
curl -s localhost:8080/v1/runs/run-4d0c9a11 | jq '{status, steps: [.steps[] | {id, status}]}'
```

```json
{"status":"waiting_approval","steps":[{"id":"validate","status":"completed"},{"id":"policy","status":"completed"},{"id":"pay","status":"waiting_approval"},{"id":"ledger","status":"pending"}]}
```

Nothing has been paid. `effects` is empty, because the payout step is behind the approval.

## 3. Approve

```bash
curl -s -X POST localhost:8080/v1/runs/run-4d0c9a11/approve \
  -H 'content-type: application/json' -d '{"decision":"approve","by":"finance lead"}' | jq '.status'
```

```json
"running"
```

## 4. The crash that matters

Tell the runtime to die right after the payout leaves:

```bash
curl -s -X POST localhost:8080/v1/runs/run-4d0c9a11/crash \
  -H 'content-type: application/json' -d '{"mode":"after-effect","stepId":"pay"}' | jq '{status, effects: [.effects[].key]}'
```

```json
{"status":"crashed","effects":["run-4d0c9a11:payment:sent"]}
```

The money is out, and the step was never recorded as complete.

## 5. Recover

```bash
curl -s -X POST localhost:8080/v1/runs/run-4d0c9a11/recover | jq '{status, steps: [.steps[] | select(.id=="pay") | .status]}'
```

```json
{"status":"running","steps":["running"]}
```

Replay found the payout in flight, so it re-runs it. The idempotency key catches the duplicate:

```bash
curl -s localhost:8080/v1/runs/run-4d0c9a11 | jq '{deduped: .counters.deduped, payouts: [.effects[] | select(.key | contains("payment:sent"))] | length}'
```

```json
{"deduped":1,"payouts":1}
```

One payout, one duplicate attempt, zero double payments.

## 6. Fail for good and watch compensation

```bash
curl -s -X POST localhost:8080/v1/runs/<id>/fail -H 'content-type: application/json' -d '{"stepId":"ledger"}'
```

```json
{"status":"compensating"}
```

then, after the next tick:

```json
{"status":"failed","compensations":[{"stepId":"pay","key":"payment:refund"}]}
```

The payout was refunded because the ledger entry could not be written. That is a saga, not a rollback: the reverse action is its own recorded effect.

## 7. Drive it by hand

```bash
curl -s -X POST localhost:8080/v1/runs/<id>/advance | jq '.counters.lastSeq'
```

One unit of work per call: finish an in-flight step, or start the next ready one.
