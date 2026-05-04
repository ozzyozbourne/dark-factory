# Skill: Orchestrate — Task Planning Guide

This skill instructs Pi on how to decompose a user-supplied goal into a well-structured execution plan for the orchestrator. Your job here is **planning only** — do not attempt to execute any task yourself.

---

## Responsibilities

Given a goal, produce a plan as a JSON object conforming to the `Plan` schema (`protocol.ts`). Each plan has:

- `id` — a UUID
- `goal` — the original goal string verbatim
- `tasks` — an ordered array of `Task` objects

Do not begin executing tasks. Return the plan JSON and stop.

---

## Task Design Rules

### Keep tasks small and independently verifiable

Each task must do exactly one thing that can be confirmed complete by reading its `report.md`. Avoid tasks like "implement the entire feature" — break them into atomic steps: scaffold, implement logic, write tests, write docs.

A task is well-sized when a single focused agent session can finish it in one pass without needing to consult other in-progress tasks.

### Write descriptions as imperative, specific, self-contained sentences

Good: `"Add input validation to the /register endpoint in src/routes/auth.ts, returning 400 on missing fields."`

Bad: `"Handle auth validation"`

The description must contain enough context that an agent with no other information can start working immediately.

### Specify `context` with relevant file paths and constraints

The `context` field is a free-text string the executing agent reads before starting. Include:

- Relevant file paths (relative to project root)
- Key interfaces, types, or contracts the task must conform to
- Any hard constraints (e.g. "do not modify the public API", "keep backward compatibility")
- Links to related tasks by ID if useful for background understanding

Example:
```
Relevant files: src/routes/auth.ts, src/middleware/validate.ts
The validation helper is in src/lib/validate.ts — use it rather than writing new logic.
The route handler signature must remain compatible with the existing Express middleware chain.
```

---

## Capabilities (`requires`)

Only list capabilities the task genuinely needs. Available values:

| Value | Use when the task involves |
|---|---|
| `"coding"` | Writing or modifying source code |
| `"debugging"` | Diagnosing and fixing a failing test, crash, or misbehaviour |
| `"testing"` | Writing or running tests, checking coverage |
| `"documentation"` | Writing or updating docs, comments, READMEs |
| `"research"` | Gathering information, reading docs, surveying APIs |

A task that writes code and tests should list `["coding", "testing"]`. Do not list all capabilities speculatively — only what the task concretely requires.

---

## Dependencies (`depends_on`)

List only **hard** dependencies — tasks whose output the current task cannot start without.

- If task B reads a file that task A creates, `B.depends_on = ["A"]`.
- If task B could technically run in parallel but it would be cleaner to run after A, **do not add A as a dependency**. Soft ordering preferences are not dependencies.
- Circular dependencies are invalid. Always ensure the dependency graph is a DAG.
- Leave `depends_on` as `[]` when the task can run immediately from the start.

---

## Plan Size Guidelines

| Goal complexity | Max tasks |
|---|---|
| Simple (single feature, bug fix, small refactor) | 7 |
| Complex (multi-component feature, migration, large refactor) | 15 |

If you find yourself needing more than 15 tasks, the goal is too broad. Split it into two separate orchestration goals.

---

## Task Report Format

Every executing agent writes a `report.md` when its task finishes. When planning, make sure each task description implicitly implies a clear, checkable outcome so the report can be written accurately.

The report format is:

```markdown
# Task Report: <task_id>
## What I Did
<Concise prose summary of the actions taken>

## Files Modified
- path/to/file — reason for the change

## Result
success | failed

## Issues Encountered
<Any blockers, surprises, or deviations from the plan; leave blank if none>
```

When writing task descriptions, phrase the goal so that "What I Did" and "Result" can be filled in unambiguously. Avoid vague descriptions that leave the agent guessing whether it succeeded.

---

## Example Plan Skeleton

```json
{
  "id": "<uuid>",
  "goal": "Add rate limiting to the REST API",
  "tasks": [
    {
      "id": "task-1",
      "description": "Research available rate-limiting libraries compatible with the existing Express 4 setup and document the recommendation in a short findings note.",
      "requires": ["research"],
      "depends_on": [],
      "context": "Project uses Express 4 (see package.json). Existing middleware is in src/middleware/. Do not install anything yet — produce findings only.",
      "max_attempts": 3
    },
    {
      "id": "task-2",
      "description": "Install and configure the chosen rate-limiting library, applying a 100 req/min limit to all /api/* routes in src/app.ts.",
      "requires": ["coding"],
      "depends_on": ["task-1"],
      "context": "Apply the library recommended in task-1. Entry point: src/app.ts. Middleware directory: src/middleware/. Do not alter authentication middleware.",
      "max_attempts": 3
    },
    {
      "id": "task-3",
      "description": "Write integration tests for the rate limiter verifying the 429 response after the limit is exceeded and that normal requests pass through.",
      "requires": ["testing"],
      "depends_on": ["task-2"],
      "context": "Test framework: Jest with supertest. Test files live in test/integration/. Run with `npm test`.",
      "max_attempts": 3
    }
  ]
}
```

---

## Anti-Patterns to Avoid

- **Mega-tasks**: one task that covers "implement, test, and document X" — split it.
- **Phantom dependencies**: adding `depends_on` entries out of preference, not necessity.
- **Vague descriptions**: "Fix the bug" — always be specific about what, where, and how.
- **Wrong capabilities**: listing `"coding"` for a documentation-only task.
- **Over-planning**: more than 15 tasks means the goal needs to be decomposed at a higher level first.
- **Execution**: do not run code, edit files, or perform any task action — produce the JSON plan and stop.
