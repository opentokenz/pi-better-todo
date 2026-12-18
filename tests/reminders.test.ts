import assert from "node:assert/strict";
import { test } from "node:test";

import { formatReminder, formatStateLine, formatMutationResult } from "../src/format.ts";
import {
	expandReminderMarker,
	formatStaleBlock,
	isReminderMessage,
	isUnstarted,
	remindedSinceLastPrompt,
	countsAsProgress,
	shouldBlockStaleUpdate,
	shouldInterceptSettle,
} from "../src/reminders.ts";
import { applyMutation, emptyState } from "../src/state.ts";
import { REMINDER_MARKER, REMINDER_MESSAGE_TYPE, type TaskState } from "../src/types.ts";

function build(): TaskState {
	let state = applyMutation(emptyState(), {
		action: "create",
		tasks: [{ subject: "read docs" }, { subject: "write tests", activeForm: "writing tests" }],
	}).state;
	state = applyMutation(state, { action: "update", id: 2, status: "in_progress" }).state;
	return state;
}

const marker = { role: "custom", customType: REMINDER_MESSAGE_TYPE, content: REMINDER_MARKER };

test("isReminderMessage only matches our custom message type", () => {
	assert.equal(isReminderMessage(marker), true);
	assert.equal(isReminderMessage({ role: "custom", customType: "other" }), false);
	assert.equal(isReminderMessage({ role: "user" }), false);
	assert.equal(isReminderMessage(undefined), false);
});

test("remindedSinceLastPrompt is scoped to the current prompt", () => {
	assert.equal(remindedSinceLastPrompt([{ role: "user" }, { role: "assistant" }]), false);
	assert.equal(remindedSinceLastPrompt([{ role: "user" }, marker, { role: "assistant" }]), true);
	// A reminder from an earlier prompt must not suppress this one.
	assert.equal(remindedSinceLastPrompt([{ role: "user" }, marker, { role: "user" }, { role: "assistant" }]), false);
});

test("settle is only intercepted for completed runs with open tasks", () => {
	const state = build();
	assert.equal(shouldInterceptSettle({ outcome: "completed", messages: [{ role: "user" }], state }), true);
	assert.equal(shouldInterceptSettle({ outcome: "aborted", messages: [{ role: "user" }], state }), false);
	assert.equal(shouldInterceptSettle({ outcome: "error", messages: [{ role: "user" }], state }), false);
	assert.equal(shouldInterceptSettle({ outcome: "completed", messages: [{ role: "user" }, marker], state }), false);
	assert.equal(
		shouldInterceptSettle({ outcome: "completed", messages: [{ role: "user" }], state: emptyState() }),
		false,
	);
});

test("marker is expanded only on the request it triggered", () => {
	const state = build();
	assert.equal(expandReminderMarker([{ role: "user" }, { role: "assistant" }], state), undefined);

	const expanded = expandReminderMarker([{ role: "user" }, marker], state);
	assert.ok(expanded);
	const text = String((expanded.messages[1] as { content?: unknown } | undefined)?.content);
	assert.match(text, /#1/);
	assert.match(text, /#2/);
	assert.match(text, /not finished/);
	// The persisted marker itself is never mutated.
	assert.equal(marker.content, REMINDER_MARKER);
});

test("state line is silent when nothing is open", () => {
	assert.equal(formatStateLine(emptyState()), undefined);

	let state = build();
	state = applyMutation(state, { action: "update", id: 1, status: "completed" }).state;
	state = applyMutation(state, { action: "update", id: 2, status: "completed" }).state;
	assert.equal(formatStateLine(state), undefined);
});

test("state line names the open count and the active task", () => {
	const line = formatStateLine(build());
	assert.ok(line);
	assert.match(line, /2 open/);
	assert.match(line, /writing tests/);
});

test("reminder lists every open id and forbids claiming completion", () => {
	const text = formatReminder(build());
	assert.match(text, /#1/);
	assert.match(text, /#2/);
	assert.match(text, /Do not tell the user the work is done/);
	assert.match(text, /Do not create duplicate tasks/);
});

test("tool result reports the transition and what is left", () => {
	let state = build();
	const result = applyMutation(state, { action: "update", id: 1, status: "completed" });
	state = result.state;
	const text = formatMutationResult({ action: "update", id: 1, status: "completed" }, state, result.changed);
	assert.match(text, /1\/2 done/);
	assert.match(text, /#2/);
});

// ── Stale-list gate: a list that exists must stay current ──────────────────

const gate = (over: Partial<Parameters<typeof shouldBlockStaleUpdate>[0]> = {}) => ({
	toolName: "edit",
	pending: 0,
	inProgress: 1,
	sequence: 10,
	lastWrite: 9,
	...over,
});

test("an unstarted list blocks the very first file mutation", () => {
	// Three tasks pending, nothing started: the common "created then abandoned" shape.
	assert.equal(shouldBlockStaleUpdate(gate({ pending: 3, inProgress: 0, sequence: 4, lastWrite: 3 })), true);
	assert.equal(isUnstarted({ pending: 3, inProgress: 0 }), true);
});

test("a started list only blocks after sustained drift", () => {
	assert.equal(shouldBlockStaleUpdate(gate({ inProgress: 1, sequence: 16, lastWrite: 9 })), false, "7 progress calls: fresh");
	assert.equal(shouldBlockStaleUpdate(gate({ inProgress: 1, sequence: 17, lastWrite: 9 })), true, "8 progress calls: stale");
});

test("only workspace changes advance the staleness clock", () => {
	// Investigation must not age the list, or every multi-file task is blocked
	// right after the model finishes reading.
	for (const toolName of ["read", "grep", "find", "ls", "todo", "web_search", "ask_user_question", "bash"]) {
		assert.equal(countsAsProgress(toolName), false, toolName);
	}
	for (const toolName of ["edit", "write"]) {
		assert.equal(countsAsProgress(toolName), true, toolName);
	}
});

test("reads, bash, and a finished list are never blocked", () => {
	for (const toolName of ["read", "grep", "bash", "ls", "todo"]) {
		assert.equal(shouldBlockStaleUpdate(gate({ toolName, pending: 3, inProgress: 0 })), false, toolName);
	}
	assert.equal(shouldBlockStaleUpdate(gate({ pending: 0, inProgress: 0 })), false);
	assert.equal(shouldBlockStaleUpdate(gate({ pending: 0, inProgress: 0, sequence: 99 })), false);
});

test("one block per stale window keeps a retry loop from deadlocking", () => {
	assert.equal(shouldBlockStaleUpdate(gate({ pending: 3, inProgress: 0, sequence: 5, blockedAt: 4 })), false, "immediate retry passes");
	assert.equal(shouldBlockStaleUpdate(gate({ pending: 3, inProgress: 0, sequence: 11, blockedAt: 4 })), false);
	assert.equal(shouldBlockStaleUpdate(gate({ pending: 3, inProgress: 0, sequence: 12, blockedAt: 4 })), true, "new window blocks");
});

test("the block message says which task to start", () => {
	const unstarted = formatStaleBlock(build(), { pending: 1, inProgress: 0, sequence: 4, lastWrite: 3 });
	assert.match(unstarted, /1 task is pending and none is in progress/);
	assert.match(unstarted, /#1/);
	assert.match(unstarted, /retry this call/);

	const drift = formatStaleBlock(build(), { pending: 1, inProgress: 1, sequence: 15, lastWrite: 9 });
	assert.match(drift, /6 edit\/write calls since the todo list was last updated/);
	assert.match(drift, /In progress: #2 writing tests/);
});
