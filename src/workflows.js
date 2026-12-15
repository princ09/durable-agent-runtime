// Workflow definitions. A workflow is a small DAG of agent steps. Steps may
// require a human approval, may own an idempotent side effect, and may declare a
// compensation used when a later step fails (saga rollback).

export const WORKFLOWS = {
  'incident-triage': {
    id: 'incident-triage',
    name: 'Incident triage',
    description: 'Collect signals, diagnose, page the on-call engineer (needs approval), post a summary.',
    steps: [
      { id: 'collect', agent: 'scout', action: 'collect signals', baseMs: 700, maxAttempts: 2 },
      { id: 'diagnose', agent: 'analyst', action: 'diagnose root cause', baseMs: 900, dependsOn: ['collect'], maxAttempts: 2 },
      {
        id: 'page',
        agent: 'commander',
        action: 'page on-call engineer',
        baseMs: 500,
        dependsOn: ['diagnose'],
        requiresApproval: true,
        effect: 'page:oncall',
        effectDescription: 'paged the on-call engineer',
        compensate: 'page:oncall:retract',
      },
      {
        id: 'notify',
        agent: 'scribe',
        action: 'post incident summary',
        baseMs: 600,
        dependsOn: ['page'],
        effect: 'post:summary',
        effectDescription: 'posted the incident summary',
        compensate: 'post:summary:delete',
        maxAttempts: 1,
      },
    ],
  },
  'expense-payout': {
    id: 'expense-payout',
    name: 'Expense payout',
    description: 'Validate a claim, check policy, pay out (needs approval), then file the ledger entry.',
    steps: [
      { id: 'validate', agent: 'clerk', action: 'validate claim', baseMs: 500, maxAttempts: 2 },
      { id: 'policy', agent: 'auditor', action: 'check policy limits', baseMs: 700, dependsOn: ['validate'] },
      {
        id: 'pay',
        agent: 'treasurer',
        action: 'send payout',
        baseMs: 800,
        dependsOn: ['policy'],
        requiresApproval: true,
        effect: 'payment:sent',
        effectDescription: 'sent the payout',
        compensate: 'payment:refund',
        maxAttempts: 1,
      },
      { id: 'ledger', agent: 'bookkeeper', action: 'write ledger entry', baseMs: 400, dependsOn: ['pay'], effect: 'ledger:entry' },
    ],
  },
  'research-brief': {
    id: 'research-brief',
    name: 'Research brief',
    description: 'Search, cross-check, write the brief, publish it (needs approval).',
    steps: [
      { id: 'search', agent: 'scout', action: 'search sources', baseMs: 600 },
      { id: 'verify', agent: 'analyst', action: 'cross-check claims', baseMs: 800, dependsOn: ['search'], maxAttempts: 3 },
      { id: 'write', agent: 'writer', action: 'write brief', baseMs: 700, dependsOn: ['verify'] },
      {
        id: 'publish',
        agent: 'editor',
        action: 'publish brief',
        baseMs: 500,
        dependsOn: ['write'],
        requiresApproval: true,
        effect: 'brief:published',
        effectDescription: 'published the brief',
        compensate: 'brief:unpublish',
      },
    ],
  },
};

export function getWorkflow(id) {
  return WORKFLOWS[id] || null;
}
