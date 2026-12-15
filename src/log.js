// Append-only event log. The log is the source of truth for a run: state is a
// pure function of the events, so a crash is just "drop the derived state and
// replay". One JSON object per line on disk so a real process restart can pick
// the log back up.

import fs from 'node:fs';
import path from 'node:path';

export class EventLog {
  constructor({ dir, name = 'runs.log' } = {}) {
    this.dir = dir;
    this.file = path.join(dir, name);
    this.events = [];
    this.byRun = new Map();
    this.seq = 0;
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(this.file)) this.load();
  }

  load() {
    const raw = fs.readFileSync(this.file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        this.ingest(JSON.parse(line));
      } catch {
        // A torn last line is what a real crash looks like: skip it.
      }
    }
  }

  ingest(event) {
    this.events.push(event);
    if (!this.byRun.has(event.runId)) this.byRun.set(event.runId, []);
    this.byRun.get(event.runId).push(event);
    this.seq = Math.max(this.seq, event.seq);
  }

  append(runId, type, payload = {}) {
    const event = { seq: ++this.seq, runId, type, at: new Date().toISOString(), ...payload };
    this.ingest(event);
    fs.appendFileSync(this.file, JSON.stringify(event) + '\n');
    return event;
  }

  forRun(runId) {
    return this.byRun.get(runId) || [];
  }

  runs() {
    return [...this.byRun.keys()];
  }

  size() {
    return this.events.length;
  }
}
