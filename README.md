# pi-better-todo

A `todo` extension for [Pi](https://pi.dev) that **feeds its state back to the model** and **refuses to let a run
finish while tasks are open**.

Built because the existing todo extensions are purely passive: they inject the guidance once into the system
prompt and never mention the list again. The model therefore creates a list only when it happens to remember,
and after compaction it has no idea the list exists while the overlay is still on screen.

## Why this exists

Measured on 189 local sessions:

| Observation | Number |
|---|---|
| Multi-step turns (≥5 tool calls) that used `todo` | 11 / 111 (10%) |
| `todo` calls that failed validation | 0 / 44 |
| Times the model created a list *after* 20+ tool calls of the same turn | 6 / 11 |
| Sessions where the tool entry **and** all guidelines were in the system prompt | 22 / 22 |

So the wiring was fine and the tool never errored — the model simply never got a reason to start. Tick two
causes, both fixed here:

1. **No state ever came back.** Overlay state lived in the UI only. The model had to call `list` to know
   anything, and nothing suggested it should.
2. **The trigger asked for a prediction it cannot make.** "Use `todo` for complex work with 3+ steps… Skip it for
   single trivial tasks" is evaluated on turn one, when the model only sees a one-line request. One-line requests
   in that dataset routinely needed 40–60 tool calls.

## What it does differently

**1. Turn-start digest.** At the start of every user turn, one hidden line is added to the conversation. With open
tasks it reports the state; with nothing open it repeats the create-criterion where the decision is actually made:

```
[todo] 2 open (1 pending, 1 in_progress), 0/2 done · in progress: #2 writing tests
[todo] no open tasks — if this request needs 8+ tool calls, 3+ files, or 2+ deliverables, create a list before the first edit.
```

It is stored with `display: false`, so it never clutters the transcript. Runs started by a custom message (rather than
a user prompt) get no digest.

**2. Wrap-up interception.** When the model is about to settle with tasks still open, the extension appends a
hidden marker entry and asks for one more model request. A `context` hook swaps that marker for the live list on
that single request, so the list itself is never written to the session:

```
Todo check: 2 tasks are still open, so this run is not finished.
Open tasks:
◐ #2 [in_progress] writing tests
○ #1 [pending] read docs
Do not tell the user the work is done. ...
```

Fires **at most once per user prompt**, is skipped for `aborted` and `error` runs, and cannot loop.

**3. Guidelines written as observable thresholds.** Instead of "3+ steps", the model is told: create a list before
the first `bash`/`read`/`edit` when the request will likely need 8+ tool calls, touches 3+ files, or has 2+
deliverables — and that "when in doubt, create it".

**4. A list that exists must stay current.** Creating a list is optional; a stale list is not allowed. The
`tool_call` hook blocks an `edit` or `write` when:

- tasks are pending and **none is in progress** — the "created then abandoned" shape, caught on the very first
  file mutation; or
- 8 **explicit mutation calls** (`edit`, `write`) have gone by without a write to the list.

Reads, searches, web lookups and Bash calls neither age the list nor get blocked. Shell investigations and tests
were causing false stale blocks; arbitrary shell scripts are not classified by guessed side effects. The model
must still keep the todo list accurate during shell-driven work. A retry inside the same
window passes through, so a model that disagrees cannot deadlock a run.

Measured on a probe that creates three tasks and is then told never to update them: the first `edit` was blocked
with `Blocked: 3 tasks are pending and none is in progress`, the model marked one `in_progress`, and the run
finished with all three closed.

**5. A list that stays bounded.** Completed tasks are kept only while the list is unfinished — that is what makes
"how much of this request is done" readable. The moment the whole list is finished, the next starting point drops
it:

| Trigger | Effect |
|---|---|
| A new user prompt with nothing open | the finished list is cleared and a snapshot is written |
| `create` while nothing is open | the finished rows are dropped, new ids continue from `nextId` |
| `delete` / `update status: deleted` / `clear` | the row is removed, never tombstoned |
| `/todo-clear` | always clears, open tasks included — the user's escape hatch |

The list therefore never accumulates across requests: a session that runs 6 requests with 3 tasks each ends with 3
rows, not 18. Reason for the "nothing open" condition: a partially finished list must survive, or a request that
spans several prompts would lose its history mid-flight.

## Install

```sh
pi install /path/to/pi-better-todo      # local path
pi install git:github.com/opentokenz/pi-better-todo
```

The extension registers the tool name `todo`, so it **replaces** `@juicesharp/rpiv-todo` / `@nredd/pi-todo`.
Remove the other one: two tools with the same name collide.

Restart the session afterwards. `/todos` prints the current list, `/todo-clear` drops it whether or not tasks are
still open.

## Configuration

Optional, read once per extension load. Missing or malformed files fall back to the defaults; the extension
never writes this file.

`~/.config/pi-better-todo/config.json` (or `$XDG_CONFIG_HOME/pi-better-todo/config.json`):

```json
{ "maxWidgetLines": 12 }
```

| Key | Meaning | Default |
|---|---|---|
| `maxWidgetLines` | Content rows the overlay may occupy, heading included. Minimum 3. Past the budget it shows `… N more`. | `12` |

## Task model

- Status: `pending` → `in_progress` → `completed`, plus `deleted`, which removes the row instead of keeping a
  tombstone.
- **Exactly one task is `in_progress`.** Starting a new one demotes the previous one to `pending`, so the overlay
  and the model can never disagree about what is being worked on.
- `blockedBy` dependencies are validated: unknown ids, deleted ids, self-blocks and cycles are rejected before
  anything is written. `addBlockedBy` / `removeBlockedBy` merge additively.
- `delete` and `update status: deleted` remove the row and drop its id from every `blockedBy`. Ids are never
  reused, so an old id in the transcript can only ever fail as unknown.
- Every state change appends a full snapshot as a `pi-better-todo-state` session entry; the newest well-formed
  snapshot on the active branch wins on resume. A corrupted snapshot is skipped rather than replacing a valid
  older one, and tombstones written by older versions are filtered out on replay.

## Overlay ordering

The panel shows **every visible row**, completed ones included, so a half-finished list still shows what is already
done. Rows sort `in_progress → pending → completed` (by id inside a status), and the `maxWidgetLines` budget trims from
the tail: finished rows give way before live ones, and the remainder is reported as `… N more`.

pi 1.5 renders same-placement widgets in insertion order, and `setWidget` deletes-then-inserts, so **the extension
that updates last ends up at the bottom**. To stay above other above-editor widgets (the English companion, for
example), the overlay registers its widget **once** per session and repaints through `tui.requestRender()` instead of
re-registering.

Two consequences:

- The overlay keeps its position for the whole session. On `/resume`, fork or `/reload`, pi runs
  `clearExtensionWidgets()`, so the widget is registered again when the session context changes.
- pi always inserts one spacer line for a registered widget, so the overlay reserves one blank line **even when the
  list is empty**. That is the price of a stable position, and it is also what a cleared list looks like.

## Bench

```sh
npm run bench                       # full prompt suite, real `pi -p` runs
npm run bench -- --only three --repeat 3
npm run bench -- --strict           # non-zero exit on a missed expectation
```

Five fixtures under `/tmp/pi-better-todo-bench` cover five shapes: one command, single lookup, diagnose-and-fix, three
deliverables, and edge-case repair. The script reports tool calls, todo actions, digest count, settle interceptions,
and the final task states. It needs a working provider and spends tokens, so it is not part of `npm test`.

## Limits

- **Creating a list is still a judgement call**, roughly 2 in 3 multi-step runs. The extension does not force one:
  forcing ceremony onto a three-line fix costs more than it returns.
- Once a list exists, the gate checks `edit` and `write` when all tasks are pending or after 8 explicit mutation
  calls without an update (subject to the retry grace window). Shell-only changes are not counted; the gate is a
  task-tracking nudge, not a write-permission boundary.
- No plan-mode integration: todos are created by the model, not seeded from an approved plan.
- No cross-request history in the UI: once a list is finished and the next request starts, its rows are gone. The
  snapshots stay in the session file, but `/todos` only ever shows the list that is still running.
- No custom tool renderers — the tool result is plain text and the overlay carries the visual state.
- No i18n; UI strings are English.

## Development

```sh
npm test          # node --test, TypeScript by native type stripping
npm run typecheck # tsc --noEmit
```

See [AGENTS.md](./AGENTS.md) for the invariants and how the host packages are linked for typechecking.
