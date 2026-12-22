/**
 * `todo` tool registration: schema, the guidance the model reads, and execution.
 *
 * The `promptGuidelines` below are the first half of the fix for "the model never
 * creates todos". rpiv-todo's wording ("3+ steps", "skip trivial tasks") asks the
 * model to predict task size from a one-line request, which is exactly the moment
 * it has the least information. These swap that for observable thresholds
 * (expected tool calls, files touched, deliverables) and remove the easy exit.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatMutationResult } from "./format.ts";
import { applyMutation, snapshotOf, TodoError } from "./state.ts";
import { TOOL_LABEL, TOOL_NAME, TodoParamsSchema, type MutationParams, type TaskState } from "./types.ts";

export interface TodoStore {
	get(sessionId: string): TaskState;
	commit(sessionId: string, state: TaskState): void;
}

export const TODOS_COMMAND = "todos";

/** User-facing escape hatch: clears the list without looking at task status. */
export const CLEAR_COMMAND = "todo-clear";

const DESCRIPTION = [
	"Manage a task list for tracking multi-step progress.",
	"",
	"`action` is required in every call and decides what the other parameters mean:",
	"- create: add one task (subject) or several independent tasks (tasks[]).",
	"- update: change one task by id — status, subject, description, activeForm or dependencies.",
	"- list: show all tasks, optionally filtered by status.",
	"- get: show one task by id.",
	"- delete: remove one task by id.",
	"- clear: drop the whole list.",
	"",
	"Status: pending → in_progress → completed, plus deleted (the row is removed). Creating a task while nothing is open starts a new list, so the previous finished rows are dropped.",
].join("\n");

export const PROMPT_GUIDELINES: string[] = [
	"Every `todo` call must include `action` (create, update, list, get, delete or clear) — it is required even when other fields are passed.",
	"Use a `todo` list for multi-stage implementation, work spanning requests, or deliverables easy to miss. Routine read-only investigation does not need a list, regardless of tool or file count.",
	"Mark a task `in_progress` (with activeForm) BEFORE starting it, and `completed` the moment it is done. Never batch completions. Exactly one task is in_progress at a time: starting a new one demotes the previous one to pending.",
	"Mark tasks completed only when the work is actually done. If you cannot proceed, explain the blocker and leave unfinished tasks open.",
	"Update the list when the work changes, not just because you have made several edits. The host checks open tasks once before normal settlement.",
	"Use blockedBy only for real ordering. On update, addBlockedBy and removeBlockedBy merge additively; do not resend the full array.",
	'Batch independent tasks with tasks[]. To move a task, call update with its id, for example {"action":"update","id":3,"status":"completed"}.',
];

export function registerTodoTool(pi: ExtensionAPI, store: TodoStore): void {
	pi.registerTool({
		name: TOOL_NAME,
		label: TOOL_LABEL,
		description: DESCRIPTION,
		promptSnippet: "Manage a task list to track multi-step progress; `action` is required on every call",
		promptGuidelines: PROMPT_GUIDELINES,
		parameters: TodoParamsSchema,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sessionId = ctx.sessionManager.getSessionId();
			const current = store.get(sessionId);
			const input = params as MutationParams;

			try {
				const result = applyMutation(current, input);
				if (result.changed) store.commit(sessionId, result.state);
				return {
					content: [
						{
							type: "text" as const,
							text: formatMutationResult(input, result.state, result.changed),
						},
					],
					details: snapshotOf(result.state),
				};
			} catch (error) {
				if (!(error instanceof TodoError)) throw error;
				return {
					content: [
						{
							type: "text" as const,
							text: `${error.message} Nothing was changed.`,
						},
					],
					isError: true,
					details: snapshotOf(current),
				};
			}
		},
	});
}
