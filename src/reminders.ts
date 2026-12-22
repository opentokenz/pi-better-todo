/**
 * The injection layer — the reason this extension exists.
 *
 * Turn-start and wrap-up nudges are driven by the live task state:
 *
 * 1. **Turn start** (`before_agent_start`): one compact line telling the model how
 *    many tasks are open and which one is in progress. Cheap, and it survives the
 *    model forgetting the list after compaction.
 * 2. **Wrap-up** (`agent_before_settle`): when the model is about to finish while
 *    tasks are still open, a hidden marker entry plus `continue: true` forces one
 *    more request, and the `context` hook swaps that marker for the real list. The
 *    list is never persisted, and the reminder fires at most once per user prompt.
 *
 * All decisions here are pure so they can be tested without a session.
 */

import { formatReminder } from "./format.ts";
import { hasOpenTasks, openTasks } from "./state.ts";
import { REMINDER_MESSAGE_TYPE, type TaskState } from "./types.ts";

export const EDIT_REMINDER_LIMIT = 8;

/** Shell commands may inspect, test, or edit; only count explicit mutations. */
export function isFileMutation(toolName: string): boolean {
	return toolName === "edit" || toolName === "write";
}

export interface MessageLike {
	role?: unknown;
	customType?: unknown;
	content?: unknown;
}

export function isReminderMessage(message: MessageLike | undefined): boolean {
	return message?.role === "custom" && message.customType === REMINDER_MESSAGE_TYPE;
}

/**
 * True when a reminder already followed the newest user prompt. Stateless, so it
 * survives `/reload` and keeps a hostile loop from re-triggering forever.
 */
export function remindedSinceLastPrompt(messages: readonly MessageLike[]): boolean {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (isReminderMessage(message)) return true;
		if (message?.role === "user") return false;
	}
	return false;
}

export type SettleOutcome = "completed" | "aborted" | "error";

export interface SettleDecisionInput {
	outcome: SettleOutcome;
	messages: readonly MessageLike[];
	state: TaskState;
}

/**
 * Whether to block settlement. `aborted` and `error` runs are never blocked: the
 * user stopped on purpose, or the harness already failed.
 */
export function shouldInterceptSettle(input: SettleDecisionInput): boolean {
	if (input.outcome !== "completed") return false;
	if (!hasOpenTasks(input.state)) return false;
	if (remindedSinceLastPrompt(input.messages)) return false;
	return true;
}

/**
 * Swap the persisted marker for the live list on the request it triggers.
 * Returns `undefined` when the last message is not our marker, so every other
 * request keeps the transcript (and its cache prefix) untouched.
 */
export function expandReminderMarker<T extends MessageLike>(
	messages: readonly T[],
	state: TaskState,
): { messages: T[] } | undefined {
	const last = messages[messages.length - 1];
	if (!isReminderMessage(last)) return undefined;
	if (!hasOpenTasks(state)) return undefined;
	const next = [...messages];
	next[next.length - 1] = { ...(last as T), content: formatReminder(state) };
	return { messages: next };
}

/** Ids of the open tasks, for the persisted marker details and for logging. */
export function openTaskIds(state: TaskState): number[] {
	return openTasks(state).map((task) => task.id);
}

/** What the model reads when editing before any open task has been started. */
export function formatUnstartedBlock(state: TaskState): string {
	const open = openTasks(state);
	return [
		`Blocked: ${open.length} task${open.length === 1 ? " is" : "s are"} pending and none is in progress.`,
		"Open tasks:",
		...open.map((task) => `- #${task.id} ${task.activeForm ?? task.subject}`),
		"Mark the task you are starting in_progress with `todo` update, then retry the edit.",
	].join("\n");
}
