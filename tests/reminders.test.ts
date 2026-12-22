import assert from "node:assert/strict";
import { test } from "node:test";

import { formatReminder, formatStateLine, formatMutationResult } from "../src/format.ts";
import {
	expandReminderMarker,
	formatUnstartedBlock,
	isFileMutation,
	isReminderMessage,
	remindedSinceLastPrompt,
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
	assert.match(text, /Do not claim unfinished work is done/);
	assert.match(text, /explain the blocker and leave the affected tasks open/);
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

test("only explicit file edits and writes count as file mutations", () => {
	for (const toolName of ["read", "grep", "find", "ls", "todo", "web_search", "ask_user_question", "bash"]) {
		assert.equal(isFileMutation(toolName), false, toolName);
	}
	assert.equal(isFileMutation("edit"), true);
	assert.equal(isFileMutation("write"), true);
});

test("the block message says which task to start", () => {
	const state = applyMutation(emptyState(), { action: "create", subject: "write tests" }).state;
	const message = formatUnstartedBlock(state);
	assert.match(message, /1 task is pending and none is in progress/);
	assert.match(message, /#1 write tests/);
	assert.match(message, /retry the edit/);
});
