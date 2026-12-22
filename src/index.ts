/**
 * pi-better-todo — a todo list that talks back.
 *
 * Wiring only. The behaviour that matters lives in:
 * - `state.ts`     pure state machine, dependency rules, branch replay
 * - `reminders.ts` when to nudge the model, and what to say
 * - `tool.ts`      the `todo` tool and the guidance the model reads
 *
 * The model sees a turn-start digest, an occasional edit reminder, and one
 * wrap-up check for tasks that are still open.
 */

import { resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { EMPTY_LIST_NUDGE, formatStateLine } from "./format.ts";
import { TodoOverlay } from "./overlay.ts";
import {
	EDIT_REMINDER_LIMIT,
	expandReminderMarker,
	formatUnstartedBlock,
	isFileMutation,
	openTaskIds,
	shouldInterceptSettle,
	type MessageLike,
	type SettleOutcome,
} from "./reminders.ts";
import { emptyState, applyMutation, counts, hasOpenTasks, replayFromBranch, snapshotOf, type SnapshotEntryLike } from "./state.ts";
import { registerTodoTool, CLEAR_COMMAND, TODOS_COMMAND } from "./tool.ts";
import {
	REMINDER_MARKER,
	REMINDER_MESSAGE_TYPE,
	STATE_ENTRY_TYPE,
	TOOL_NAME,
	type TaskSnapshot,
	type TaskState,
} from "./types.ts";

/** Custom message type of the turn-start digest. */
export const STATE_LINE_MESSAGE_TYPE = "pi-better-todo-state-line";
const MISSING_LIST_MESSAGE_TYPE = "pi-better-todo-missing-list";
const MISSING_LIST_FILE_LIMIT = 3;

interface RunTracking {
	editsSinceChange: number;
	unstartedBlocked: boolean;
	missingList: Set<string> | "due" | "sent";
}

function sessionId(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionId();
}

export default function piBetterTodo(pi: ExtensionAPI): void {
	const sessions = new Map<string, TaskState>();
	const runs = new Map<string, RunTracking>();
	const overlay = new TodoOverlay(loadConfig().maxWidgetLines);

	const tracking = (id: string): RunTracking => {
		let entry = runs.get(id);
		if (!entry) {
			entry = { editsSinceChange: 0, unstartedBlocked: false, missingList: new Set() };
			runs.set(id, entry);
		}
		return entry;
	};

	const get = (id: string): TaskState => sessions.get(id) ?? emptyState();

	const refresh = (id: string): void => {
		overlay.update(get(id));
	};

	// Snapshot every state-changing call on the session branch, so the list
	// survives `/reload`, compaction and branch navigation.
	const commit = (id: string, state: TaskState): void => {
		sessions.set(id, state);
		const run = runs.get(id);
		if (run) {
			run.editsSinceChange = 0;
			run.unstartedBlocked = false;
			if (run.missingList !== "sent") run.missingList = new Set();
		}
		pi.appendEntry<TaskSnapshot>(STATE_ENTRY_TYPE, snapshotOf(state));
		refresh(id);
	};

	registerTodoTool(pi, { get, commit });

	pi.registerCommand(TODOS_COMMAND, {
		description: "Show the current todo list",
		handler: async (_args, ctx) => {
			const state = get(sessionId(ctx));
			const line = formatStateLine(state);
			if (!line) {
				ctx.ui.notify("No tasks. Ask the agent to plan something.", "info");
				return;
			}
			const rows = state.tasks
				.filter((task) => task.status !== "deleted")
				.map((task) => `#${task.id} [${task.status}] ${task.activeForm ?? task.subject}`);
			ctx.ui.notify([line, ...rows].join("\n"), "info");
		},
	});

	pi.registerCommand(CLEAR_COMMAND, {
		description: "Clear this session's todo list, open tasks included",
		handler: async (_args, ctx) => {
			const id = sessionId(ctx);
			// Deliberately status-blind: this is the user's way out when the list no
			// longer describes the work, so an open task must not block it.
			const cleared = applyMutation(get(id), { action: "clear" });
			if (!cleared.changed) {
				ctx.ui.notify("No tasks to clear.", "info");
				return;
			}
			commit(id, cleared.state);
			ctx.ui.notify("Todo list cleared.", "info");
		},
	});

	const replay = (ctx: ExtensionContext): string => {
		const id = sessionId(ctx);
		sessions.set(id, replayFromBranch(ctx.sessionManager.getBranch() as SnapshotEntryLike[]));
		return id;
	};

	pi.on("session_start", async (_event, ctx) => {
		const id = replay(ctx);
		if (!ctx.hasUI) return;
		// Register once: re-setting the widget would move it below any other
		// above-editor widget that updates later (pi renders in insertion order).
		overlay.register(ctx.ui);
		refresh(id);
	});

	pi.on("session_compact", async (_event, ctx) => {
		const id = replay(ctx);
		if (ctx.hasUI) refresh(id);
	});

	pi.on("session_tree", async (_event, ctx) => {
		const id = replay(ctx);
		runs.delete(id);
		if (ctx.hasUI) refresh(id);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		sessions.delete(sessionId(ctx));
		runs.delete(sessionId(ctx));
		if (ctx.hasUI) overlay.dispose();
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		if (event.toolName !== TOOL_NAME || event.isError) return;
		if (ctx.hasUI) refresh(sessionId(ctx));
	});

	pi.on("tool_call", (event, ctx) => {
		if (!isFileMutation(event.toolName)) return undefined;
		const id = sessionId(ctx);
		const state = get(id);
		const c = counts(state);
		if (c.pending === 0 || c.in_progress > 0) return undefined;
		const run = tracking(id);
		if (run.unstartedBlocked) return undefined;
		run.unstartedBlocked = true;
		return { block: true, reason: formatUnstartedBlock(state) };
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.isError || !isFileMutation(event.toolName)) return undefined;
		const id = sessionId(ctx);
		const c = counts(get(id));
		if (c.total === 0) {
			const path = event.input?.path;
			if (event.parentToolCallId || typeof path !== "string" || path.length === 0) return undefined;
			const run = tracking(id);
			if (run.missingList instanceof Set) {
				run.missingList.add(resolve(ctx.cwd, path));
				if (run.missingList.size === MISSING_LIST_FILE_LIMIT) run.missingList = "due";
			}
			return undefined;
		}
		if (c.in_progress === 0) return undefined;
		const run = tracking(id);
		// Equality keeps this to one reminder until the list actually changes.
		if (++run.editsSinceChange !== EDIT_REMINDER_LIMIT) return undefined;
		return {
			content: [...event.content, {
				type: "text" as const,
				text: `[todo] ${EDIT_REMINDER_LIMIT} edit/write calls finished since the last task change. Update the list if the task changed or is blocked; otherwise keep working without updating it.`,
			}],
			structuredContent: event.structuredContent,
		};
	});

	// ── Injection 1: turn-start digest ──────────────────────────────────────
	// The empty-list variant repeats the create-criterion at the tail of the
	// context, where the decision to start editing is actually made: one measured
	// probe task never considered the `todo` tool with the rules block alone.
	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return undefined;
		const id = sessionId(ctx);
		// Give the new request its own reminder and one-shot block.
		runs.delete(id);
		// A new prompt is a new unit of work. A finished list is dropped here, so a
		// long session does not pile one request's rows onto the next; an unfinished
		// one is kept whole, however many of its tasks are already done.
		const state = get(id);
		if (!hasOpenTasks(state)) {
			const swept = applyMutation(state, { action: "clear" });
			if (swept.changed) commit(id, swept.state);
		}
		const content = formatStateLine(get(id)) ?? EMPTY_LIST_NUDGE;
		return {
			message: {
				customType: STATE_LINE_MESSAGE_TYPE,
				content,
				display: false,
			},
		};
	});

	// ── Injection 2: check open tasks once before settling ───────────────────
	pi.on("agent_before_settle", async (event, ctx) => {
		const state = get(sessionId(ctx));
		const decided = shouldInterceptSettle({
			outcome: event.outcome as SettleOutcome,
			messages: event.context.contextMessages as MessageLike[],
			state,
		});
		if (!decided) return undefined;
		const draft: SessionBoundaryDraft = {
			type: "custom_message",
			customType: REMINDER_MESSAGE_TYPE,
			content: REMINDER_MARKER,
			display: false,
			details: { open: openTaskIds(state) },
		};
		return { entries: [...event.entries, draft], continue: true };
	});

	pi.on("context", async (event, ctx) => {
		const id = sessionId(ctx);
		const state = get(id);
		const expanded = expandReminderMarker(event.messages as MessageLike[], state);
		const messages = expanded ? expanded.messages as typeof event.messages : event.messages;
		const run = runs.get(id);
		// Deliver after a possible compaction, not in a tool result that it can summarize away.
		if (run?.missingList === "due" && counts(state).total === 0) {
			run.missingList = "sent";
			return {
				messages: [...messages, {
					role: "custom" as const,
					customType: MISSING_LIST_MESSAGE_TYPE,
					content: `[todo] You modified at least ${MISSING_LIST_FILE_LIMIT} files in this request and have no todo list. If implementation or verification remains, create a short list for the remaining milestones and mark one in_progress before continuing. Do not recreate completed work or retry any edit.`,
					display: false,
					timestamp: Date.now(),
				}],
			};
		}
		return expanded ? { messages } : undefined;
	});
}
