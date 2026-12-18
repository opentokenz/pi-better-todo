import assert from "node:assert/strict";
import { test } from "node:test";

import {
	applyMutation,
	counts,
	emptyState,
	hasOpenTasks,
	openTasks,
	replayFromBranch,
	snapshotOf,
	TodoError,
} from "../src/state.ts";
import { STATE_ENTRY_TYPE, type MutationParams, type TaskState } from "../src/types.ts";

function create(state: TaskState, params: Partial<MutationParams>): TaskState {
	return applyMutation(state, { action: "create", ...params }).state;
}

function update(state: TaskState, params: Partial<MutationParams>): TaskState {
	return applyMutation(state, { action: "update", ...params }).state;
}

test("create adds a pending task and advances nextId", () => {
	const state = create(emptyState(), { subject: "Research existing tool" });
	assert.equal(state.tasks.length, 1);
	assert.equal(state.tasks[0]?.id, 1);
	assert.equal(state.tasks[0]?.status, "pending");
	assert.equal(state.nextId, 2);
});

test("a call without a known action names the required field and the options", () => {
	const missing = (error: unknown) =>
		error instanceof TodoError &&
		error.code === "bad_action" &&
		/`action` is required/.test(error.message) &&
		["create", "update", "list", "get", "delete", "clear"].every((name) =>
			error.message.includes(name),
		);

	assert.throws(() => applyMutation(emptyState(), {} as MutationParams), missing);
	assert.throws(
		() => applyMutation(emptyState(), { action: "nope" } as unknown as MutationParams),
		(error: unknown) =>
			error instanceof TodoError &&
			error.code === "bad_action" &&
			/Unknown action: nope/.test(error.message),
	);
});

test("create rejects a blank subject", () => {
	assert.throws(
		() => applyMutation(emptyState(), { action: "create", subject: "   " }),
		(error: unknown) => error instanceof TodoError && error.code === "missing_subject",
	);
});

test("batch create mints sequential ids and rejects mixing subject", () => {
	const state = create(emptyState(), {
		tasks: [{ subject: "one" }, { subject: "two", activeForm: "doing two" }],
	});
	assert.deepEqual(
		state.tasks.map((task) => task.id),
		[1, 2],
	);
	assert.equal(state.nextId, 3);
	assert.equal(state.tasks[1]?.activeForm, "doing two");

	assert.throws(
		() =>
			applyMutation(emptyState(), {
				action: "create",
				subject: "x",
				tasks: [{ subject: "y" }],
			}),
		(error: unknown) => error instanceof TodoError && error.code === "subject_and_tasks",
	);
});

test("exactly one task stays in_progress", () => {
	let state = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	state = update(state, { id: 1, status: "in_progress" });
	state = update(state, { id: 2, status: "in_progress" });

	assert.equal(state.tasks[0]?.status, "pending");
	assert.equal(state.tasks[1]?.status, "in_progress");
	assert.equal(state.tasks.filter((task) => task.status === "in_progress").length, 1);
});

test("completed and deleted leave the open set", () => {
	let state = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	assert.equal(hasOpenTasks(state), true);
	state = update(state, { id: 1, status: "completed" });
	assert.deepEqual(
		openTasks(state).map((task) => task.id),
		[2],
	);
	state = update(state, { id: 2, status: "deleted" });
	assert.equal(hasOpenTasks(state), false);
	assert.deepEqual(counts(state), { total: 1, pending: 0, in_progress: 0, completed: 1 });
});

test("update with no effective change reports changed: false", () => {
	let state = create(emptyState(), { subject: "a" });
	state = update(state, { id: 1, status: "in_progress" });
	const result = applyMutation(state, { action: "update", id: 1, status: "in_progress" });
	assert.equal(result.changed, false);
});

test("deleting a task drops its id from other tasks' blockedBy", () => {
	let state = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	state = update(state, { id: 2, addBlockedBy: [1] });
	assert.deepEqual(state.tasks[1]?.blockedBy, [1]);
	state = applyMutation(state, { action: "delete", id: 1 }).state;
	assert.deepEqual(state.tasks.map((task) => task.id), [2]);
	assert.deepEqual(state.tasks[0]?.blockedBy, []);
});

test("delete removes the row and never reuses its id", () => {
	let state = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	state = applyMutation(state, { action: "delete", id: 2 }).state;
	assert.deepEqual(
		state.tasks.map((task) => task.id),
		[1],
	);

	// A long session must not accumulate dead rows: the next task takes a fresh id
	// from nextId, not the freed one.
	state = create(state, { subject: "c" });
	assert.deepEqual(
		state.tasks.map((task) => task.id),
		[1, 3],
	);
});

test("update to deleted removes the row too", () => {
	let state = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	const result = applyMutation(state, { action: "update", id: 1, status: "deleted" });
	assert.equal(result.changed, true);
	assert.deepEqual(
		result.state.tasks.map((task) => task.id),
		[2],
	);

	// Gone from the list means the tool reports it as unknown, not as a tombstone.
	assert.throws(
		() => applyMutation(result.state, { action: "update", id: 1, status: "pending" }),
		(error: unknown) => error instanceof TodoError && error.code === "unknown_id",
	);
});

test("dependencies must exist, cannot be self, cannot cycle", () => {
	let state = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });

	assert.throws(
		() => applyMutation(state, { action: "update", id: 1, addBlockedBy: [99] }),
		(error: unknown) => error instanceof TodoError && error.code === "unknown_dependency",
	);
	assert.throws(
		() => applyMutation(state, { action: "update", id: 1, addBlockedBy: [1] }),
		(error: unknown) => error instanceof TodoError && error.code === "self_block",
	);

	state = update(state, { id: 2, addBlockedBy: [1] });
	assert.throws(
		() => applyMutation(state, { action: "update", id: 1, addBlockedBy: [2] }),
		(error: unknown) => error instanceof TodoError && error.code === "cycle",
	);
});

test("clear physically empties the list", () => {
	const state = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	const result = applyMutation(state, { action: "clear" });
	assert.equal(result.changed, true);
	assert.deepEqual(result.state.tasks, []);
	assert.equal(hasOpenTasks(result.state), false);

	// Clearing an empty list is a no-op, so auto-clearing never writes entries.
	assert.equal(applyMutation(result.state, { action: "clear" }).changed, false);
});

test("create sweeps a finished list, and only a finished one", () => {
	// A completed list is one finished unit of work: the next task starts a new one,
	// so its rows go. Open tasks mean the unit is still running, so nothing is swept.
	let finished = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	finished = update(finished, { id: 1, status: "completed" });
	finished = update(finished, { id: 2, status: "completed" });
	const swept = create(finished, { subject: "next" });
	assert.deepEqual(
		swept.tasks.map((task) => task.id),
		[3],
	);
	assert.equal(swept.nextId, 4);

	const running = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	const still = update(running, { id: 1, status: "completed" });
	assert.deepEqual(
		create(still, { subject: "next" }).tasks.map((task) => task.id),
		[1, 2, 3],
	);
});

test("batch create sweeps a finished list too", () => {
	const finished = update(create(emptyState(), { subject: "done" }), { id: 1, status: "completed" });
	const next = create(finished, { tasks: [{ subject: "x" }, { subject: "y" }] });
	assert.deepEqual(
		next.tasks.map((task) => task.id),
		[2, 3],
	);
});

test("get on an unknown id fails, list does not", () => {
	const state = create(emptyState(), { subject: "a" });
	assert.throws(
		() => applyMutation(state, { action: "get", id: 42 }),
		(error: unknown) => error instanceof TodoError && error.code === "unknown_id",
	);
	const listed = applyMutation(state, { action: "list" });
	assert.equal(listed.changed, false);
});

test("replay restores the newest well-formed snapshot", () => {
	let state = create(emptyState(), { tasks: [{ subject: "a" }, { subject: "b" }] });
	state = update(state, { id: 1, status: "in_progress" });

	const branch = [
		{ type: "custom", customType: STATE_ENTRY_TYPE, data: snapshotOf(create(emptyState(), { subject: "old" })) },
		{ type: "message", role: "user" },
		{ type: "custom", customType: STATE_ENTRY_TYPE, data: snapshotOf(state) },
	];
	const replayed = replayFromBranch(branch);
	assert.equal(replayed.tasks.length, 2);
	assert.equal(replayed.tasks[0]?.status, "in_progress");
	assert.equal(replayed.nextId, 3);
});

test("replay skips malformed snapshots instead of wiping a valid one", () => {
	const valid = snapshotOf(create(emptyState(), { subject: "kept" }));
	const branch = [
		{ type: "custom", customType: STATE_ENTRY_TYPE, data: valid },
		{ type: "custom", customType: STATE_ENTRY_TYPE, data: { version: 1, tasks: "nope" } },
		{ type: "custom", customType: STATE_ENTRY_TYPE, data: { version: 1, tasks: [{ id: "x" }] } },
	];
	const replayed = replayFromBranch(branch);
	assert.deepEqual(
		replayed.tasks.map((task) => task.subject),
		["kept"],
	);
});

test("replay ignores entries from other extensions and repairs nextId", () => {
	const replayed = replayFromBranch([
		{ type: "custom", customType: "rpiv-todo-state", data: { version: 1, tasks: [{ id: 1, subject: "x", status: "pending", nextId: 9 }] } },
		{ type: "custom", customType: STATE_ENTRY_TYPE, data: { version: 1, tasks: [{ id: 7, subject: "seven", status: "pending", blockedBy: [] }], nextId: 2 } },
	]);
	assert.deepEqual(
		replayed.tasks.map((task) => task.id),
		[7],
	);
	assert.equal(replayed.nextId, 8);
});

test("replay of an empty branch starts clean", () => {
	assert.deepEqual(replayFromBranch([]), { tasks: [], nextId: 1 });
});

test("replay drops tombstones written by older versions but keeps ids monotonic", () => {
	const replayed = replayFromBranch([
		{
			type: "custom",
			customType: STATE_ENTRY_TYPE,
			data: {
				version: 1,
				tasks: [
					{ id: 1, subject: "done", status: "completed", blockedBy: [] },
					{ id: 5, subject: "gone", status: "deleted", blockedBy: [] },
				],
				nextId: 6,
			},
		},
	]);
	assert.deepEqual(
		replayed.tasks.map((task) => task.id),
		[1],
	);
	// The tombstone's id must not be handed out again.
	assert.equal(replayed.nextId, 6);
});

test("replay of an all-tombstone snapshot is empty, not corruption", () => {
	// An old version's `clear` wrote a snapshot whose rows were all deleted. That is a
	// real empty list; walking further back would resurrect work the user cleared.
	const branch = [
		{ type: "custom", customType: STATE_ENTRY_TYPE, data: snapshotOf(create(emptyState(), { subject: "stale" })) },
		{
			type: "custom",
			customType: STATE_ENTRY_TYPE,
			data: {
				version: 1,
				tasks: [{ id: 4, subject: "cleared", status: "deleted", blockedBy: [] }],
				nextId: 5,
			},
		},
	];
	const replayed = replayFromBranch(branch);
	assert.deepEqual(replayed.tasks, []);
	assert.equal(replayed.nextId, 5);
});
