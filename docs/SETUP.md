# Setup and deployment

## Requirements

Node.js 20 or newer. No npm dependencies.

## Run locally

```bash
git clone https://github.com/princ09/durable-agent-runtime.git
cd durable-agent-runtime
npm start     # http://localhost:8080
```

The server seeds one `incident-triage` run at boot so the dashboard has something to show, then advances runs every 900 ms.

## Tests

```bash
npm test
```

Twelve tests (seven engine, five HTTP), under a second, driving the engine by hand (no timers):

| Test | Proves |
| --- | --- |
| completes after approval, one effect each | the happy path and that nothing side-effecting runs before approval |
| replay matches the live view | `reduce(events)` is deterministic and matches the running state |
| crash between effect and record | recovery re-runs the step and the effect is deduplicated |
| permanent failure | retries, then compensation, then a failed run |
| rejected approval | compensation instead of work |
| retryable step | a second attempt succeeds and `retries` counts it |
| restart the engine object | a new `Engine` on the same directory rebuilds every run from disk |

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `DATA_DIR` | `<tmpdir>/agent-runtime` | where `runs.log` lives |
| `RESET_ON_BOOT` | on | `0` keeps the log across restarts (real durability locally) |

## Deploy the API (Render)

Web Service from the repo, runtime Node, build `npm install`, start `npm start`, free plan, health check path `/health`. Pushes to `main` deploy automatically.

Free instances have an ephemeral disk: a redeploy starts with an empty log. For real durability point `DATA_DIR` at a persistent disk (paid plan) or swap `EventLog` for a database append with the same contract.

## Deploy the dashboard (GitHub Pages)

Settings → Pages → Deploy from a branch → `main` / `docs`. The page is served at `https://<user>.github.io/durable-agent-runtime/`.

`docs/app.js` uses the Render URL when the page is served from `github.io` and same-origin otherwise. Override it in the browser console if you deploy elsewhere:

```js
localStorage.setItem('dar_api_base', 'https://your-api.example.com');
```

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| "waking API" for a minute | free instance asleep | wait, or open `/health` |
| run stuck in `running` | a step is in flight and the interval is stopped | `POST /v1/runs/:id/advance` |
| `409` on approve | nothing is waiting | wait for the approval gate |
| runs from a previous session | `RESET_ON_BOOT=0` | delete `$DATA_DIR/runs.log` |
