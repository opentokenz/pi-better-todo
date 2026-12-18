/**
 * The injection layer — the reason this extension exists.
 *
 * Two independent nudges, both driven by the live task state:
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

/**
 * Progress calls allowed to pass without a `todo` write while tasks are open,
 * before the next file mutation is blocked. Only calls that can move the work
 * forward are counted — see {@link PROGRESS_TOOLS}. Reading five files is
 * investigation, not drift, and blocking on it fires in every multi-file task.
 */
export const STALE_PROGRESS_LIMIT = 8;

/**
 * Only explicit file mutation calls age the list. Shell commands may inspect,
 * test or modify files; counting them all causes false blocks, and parsing
 * arbitrary shell scripts cannot reliably distinguish those cases.
 */
export const PROGRESS_TOOLS: readonly string[] = ["edit", "write"];

export function countsAsProgress(toolName: string): boolean {
	return PROGRESS_TOOLS.includes(toolName);
}

/**
 * Tools that change deliverables. Blocking one of these is how "a list must stay
 * current" is enforced. `bash` is deliberately excluded: test runs and greps are
 * not progress on a task, and blocking them would interrupt real work.
 */
export const MUTATING_TOOLS: readonly string[] = ["edit", "write"];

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

export interface StaleGateInput {
	/** Tool the model is about to run. */
	toolName: string;
	/** Open tasks by status, from the current list. */
	pending: number;
	inProgress: number;
	/** Progress calls in this run, this one included. */
	sequence: number;
	/** Sequence of the last `todo` write in this run. `0` means none yet this run. */
	lastWrite: number;
	/** Sequence at which the previous block fired, if any. */
	blockedAt?: number;
}

/**
 * Whether to stop a file mutation because the list does not describe the work.
 *
 * Two triggers, both meaning "the list is stale":
 * 1. **Unstarted work** — tasks are pending while nothing is in progress, yet the
 *    model is already editing files. This is the common shape: a list is created
 *    and then never touched while the real work happens.
 * 2. **Drift** — nothing has been written to the list for
 *    {@link STALE_PROGRESS_LIMIT} progress calls.
 *
 * One block per window keeps a model that insists on retrying from looping.
 */
export function shouldBlockStaleUpdate(input: StaleGateInput): boolean {
	if (!MUTATING_TOOLS.includes(input.toolName)) return false;
	if (input.pending === 0 && input.inProgress === 0) return false;
	if (input.blockedAt !== undefined && input.sequence - input.blockedAt < STALE_PROGRESS_LIMIT) {
		return false;
	}
	if (isUnstarted(input)) return true;
	return input.sequence - input.lastWrite >= STALE_PROGRESS_LIMIT;
}

/** True when the list exists but no task has been started. */
export function isUnstarted(counts: Pick<StaleGateInput, "pending" | "inProgress">): boolean {
	return counts.inProgress === 0 && counts.pending > 0;
}

/** What the model reads when its file mutation is blocked. */
export function formatStaleBlock(
	state: TaskState,
	input: Pick<StaleGateInput, "pending" | "inProgress" | "sequence" | "lastWrite">,
): string {
	const open = openTasks(state);
	const active = open.find((task) => task.status === "in_progress");
	const head = isUnstarted(input)
		? `Blocked: ${input.pending} task${input.pending === 1 ? " is" : "s are"} pending and none is in progress, yet you are already editing files. The list does not describe the work.`
		: `Blocked: ${input.sequence - input.lastWrite} edit/write calls since the todo list was last updated, so it no longer matches the work.`;
	const lines = [
		head,
		active ? `In progress: #${active.id} ${active.activeForm ?? active.subject}` : "In progress: nothing",
		"Open tasks:",
		...open.map((task) => `- #${task.id} [${task.status}] ${task.activeForm ?? task.subject}`),
		"Call `todo` with action update to reflect the current task (refresh the existing in_progress task if it is still correct), then retry this call.",
	];
	return lines.join("\n");
}
