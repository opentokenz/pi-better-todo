/**
 * Text surfaces: tool result bodies, the one-line state digest injected at turn
 * start, the wrap-up reminder, and overlay rows.
 *
 * Kept apart from `state.ts` so the reducer stays pure logic and the wording the
 * model reads can be reviewed in one place.
 */

import { counts, openTasks, selectForList, visibleTasks } from "./state.ts";
import type { MutationParams, Task, TaskState, TaskStatus } from "./types.ts";

const GLYPHS: Record<TaskStatus, string> = {
	pending: "○",
	in_progress: "◐",
	completed: "✓",
	deleted: "✗",
};

export function glyphFor(status: TaskStatus): string {
	return GLYPHS[status];
}

export function taskLine(task: Task): string {
	const label = task.status === "in_progress" && task.activeForm ? task.activeForm : task.subject;
	const blocked = task.blockedBy.length > 0 ? `  (blocked by ${task.blockedBy.map((id) => `#${id}`).join(", ")})` : "";
	return `${glyphFor(task.status)} #${task.id} [${task.status}] ${label}${blocked}`;
}

function heading(state: TaskState): string {
	const c = counts(state);
	const parts = [`${c.completed}/${c.total} done`];
	if (c.in_progress > 0) parts.push(`${c.in_progress} in progress`);
	if (c.pending > 0) parts.push(`${c.pending} pending`);
	return parts.join(" · ");
}

/** Body of a `todo` tool result. */
export function formatMutationResult(
	params: MutationParams,
	state: TaskState,
	changed: boolean,
): string {
	const c = counts(state);
	if (params.action === "list") {
		const selected = selectForList(state, params);
		if (selected.length === 0) {
			return c.total === 0 ? "No tasks. Nothing tracked yet." : "No tasks match that filter.";
		}
		return [`${heading(state)}`, ...selected.map(taskLine)].join("\n");
	}

	if (params.action === "get") {
		const task = state.tasks.find((candidate) => candidate.id === params.id);
		if (!task) return `No task with id ${String(params.id)}.`;
		const lines = [taskLine(task)];
		if (task.description) lines.push(task.description);
		if (task.blockedBy.length > 0) {
			lines.push(`blocked by: ${task.blockedBy.map((id) => `#${id}`).join(", ")}`);
		}
		return lines.join("\n");
	}

	const open = openTasks(state);
	const head = changed ? heading(state) : `${heading(state)} (no change)`;
	if (open.length === 0) {
		return `${head}\nNothing open. Marking work done is now allowed.`;
	}
	return [
		head,
		...visibleTasks(state)
			.filter((task) => task.status !== "completed")
			.map(taskLine),
	].join("\n");
}

/**
 * One-line digest for the turn-start injection. Returns `undefined` when there is
 * nothing open; the caller then falls back to `EMPTY_LIST_NUDGE`.
 */
export function formatStateLine(state: TaskState): string | undefined {
	const open = openTasks(state);
	if (open.length === 0) return undefined;
	const c = counts(state);
	const active = open.find((task) => task.status === "in_progress");
	const activePart = active
		? ` · in progress: #${active.id} ${active.activeForm ?? active.subject}`
		: " · none in progress";
	return `[todo] ${open.length} open (${c.pending} pending, ${c.in_progress} in_progress), ${c.completed}/${c.total} done${activePart}`;
}

/**
 * Injected when nothing is open. The create-criterion is repeated here on purpose:
 * the rules block is long, and this line lands at the tail of the context right
 * before the model decides whether to start editing. Measured need: one of four
 * multi-step probe tasks never considered the `todo` tool at all.
 */
export const EMPTY_LIST_NUDGE =
	"[todo] no open tasks — if this request needs 8+ tool calls, 3+ files, or 2+ deliverables, create a list before the first edit.";

/**
 * The wrap-up reminder. Short, imperative, and it names the ids so the model does
 * not re-create duplicates.
 */
export function formatReminder(state: TaskState): string {
	const open = openTasks(state);
	const lines = [
		`Todo check: ${open.length} task${open.length === 1 ? " is" : "s are"} still open, so this run is not finished.`,
		"Open tasks:",
		...open.map(taskLine),
		"Do not tell the user the work is done. Continue working on them now, and update each by id as you go.",
		"For anything you genuinely cannot finish in this run: leave it pending or in_progress and say why. Mark a task completed only when it truly is, and delete it only when it is out of scope.",
		"Use todo update with the ids above. Do not create duplicate tasks for them.",
	];
	return lines.join("\n");
}

/** Rows for the overlay, newest state first, open tasks before completed ones. */
export function overlayRows(state: TaskState): string[] {
	const visible = visibleTasks(state);
	if (visible.length === 0) return [];
	const order: Record<string, number> = { in_progress: 0, pending: 1, completed: 2, deleted: 3 };
	const sorted = [...visible].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.id - b.id);
	return sorted.map(taskLine);
}
