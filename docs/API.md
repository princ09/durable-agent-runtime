# API

Base URL: `https://durable-agent-runtime.onrender.com` (or `http://localhost:8080`). JSON in, JSON out, CORS open. `GET /v1/openapi.json` serves the machine-readable spec.

## Errors

`{"error":"...","status":400}` with 400 (bad JSON / missing field), 404 (unknown run or workflow), 409 (approve when nothing is waiting), 413 (body over 1 MB).

## `GET /health`

```json
{ "status": "ok", "uptimeSeconds": 214, "runs": 3, "events": 41, "node": "v22.24.0" }
```

## `GET /metrics`

```json
{ "requests": 88, "errors": 0, "runsCreated": 3, "recoveries": 1, "crashes": 2, "runs": 3, "events": 41, "rssMb": 52.1 }
```

## `GET /v1/workflows`

```json
{ "workflows": [ { "id": "incident-triage", "name": "Incident triage", "description": "...", "steps": 4 } ] }
```

## `POST /v1/runs`

```json
{ "workflowId": "incident-triage" }
```

`201` with the full run view (same shape as `GET /v1/runs/:id`).

## `GET /v1/runs`

```json
{ "runs": [ { "runId": "run-13f293b5", "workflow": "Incident triage", "status": "completed", "steps": 4, "completed": 4, "events": 18, "createdAt": "..." } ] }
```

## `GET /v1/runs/{id}`

```json
{
  "runId": "run-13f293b5",
  "workflow": { "id": "incident-triage", "name": "Incident triage" },
  "status": "completed",
  "crashed": false,
  "steps": [
    { "id": "page", "agent": "commander", "action": "page on-call engineer", "dependsOn": ["diagnose"],
      "requiresApproval": true, "effect": "page:oncall", "status": "completed", "attempt": 1,
      "startedAt": "...", "finishedAt": "...", "durationMs": 444 }
  ],
  "effects": [ { "stepId": "page", "key": "run-13f293b5:page:oncall", "description": "paged the on-call engineer", "at": "..." } ],
  "compensations": [],
  "counters": { "events": 18, "retries": 0, "failures": 0, "deduped": 1, "recoveries": 1, "lastSeq": 18 },
  "approvedBy": "raj",
  "events": [ { "seq": 16, "type": "effect_deduped", "at": "...", "stepId": "notify", "note": "..." } ]
}
```

Status values: `running`, `waiting_approval`, `compensating`, `completed`, `failed`, `crashed`.

## `POST /v1/runs/{id}/approve`

```json
{ "decision": "approve", "by": "on-call lead" }
```

`decision` is `approve` or `reject`. `409` if no step is waiting.

## `POST /v1/runs/{id}/fail`

```json
{ "stepId": "notify" }
```

Marks the next attempt of that step to fail. Omit `stepId` to target the next pending or running step.

## `POST /v1/runs/{id}/crash`

```json
{ "mode": "after-effect", "stepId": "pay" }
```

- No body (or no `mode`): drop the derived state now. The log is untouched, so `recover` restores everything.
- `mode: "after-effect"`: the next side-effecting step will apply its effect and then crash before recording completion. This is the interesting case; recovery must not repeat the effect.

## `POST /v1/runs/{id}/recover`

Replays the log and returns the rebuilt run, with `counters.recoveries` incremented.

## `POST /v1/runs/{id}/advance`

Runs one unit of work and returns the new state. Useful for tests and for driving a run by hand; the server also advances runs on a 900 ms interval.

## `GET /v1/log`

```json
{ "total": 41, "events": [ { "seq": 41, "runId": "run-13f293b5", "type": "run_completed", "at": "..." } ] }
```

The last 120 events across every run, newest last.

## Limits

Body size 1 MB. No authentication: this is a single-tenant demo runtime, and every mutating endpoint is intentionally open so the dashboard can drive it.
