/**
 * pi-better-todo — a todo list that talks back.
 *
 * Wiring only. The behaviour that matters lives in:
 * - `state.ts`     pure state machine, dependency rules, branch replay
 * - `reminders.ts` when to nudge the model, and what to say
 * - `tool.ts`      the `todo` tool and the guidance the model reads
 *
 * Two injections, per the design agreed in the session:
 * 1. a one-line task digest at the start of every turn that has open tasks;
 * 2. a wrap-up interception that refuses to settle while tasks are open, then
 *    replaces its hidden marker with the live list for that one request.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { formatStateLine } from "./format.ts";
import { TodoOverlay } from "./overlay.ts";
import {
	expandReminderMarker,
	openTaskIds,
	shouldInterceptSettle,
	type MessageLike,
	type SettleOutcome,
} from "./reminders.ts";
import { emptyState, replayFromBranch, snapshotOf, type SnapshotEntryLike } from "./state.ts";
import { registerTodoTool, TODOS_COMMAND } from "./tool.ts";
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

function sessionId(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionId();
}

export default function piBetterTodo(pi: ExtensionAPI): void {
	const sessions = new Map<string, TaskState>();
	const overlay = new TodoOverlay(loadConfig().maxWidgetLines);

	const get = (id: string): TaskState => sessions.get(id) ?? emptyState();

	const refresh = (id: string): void => {
		overlay.update(get(id));
	};

	// Snapshot every state-changing call on the session branch, so the list
	// survives `/reload`, compaction and branch navigation.
	const commit = (id: string, state: TaskState): void => {
		sessions.set(id, state);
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

	const replay = (ctx: ExtensionContext): string => {
		const id = sessionId(ctx);
		sessions.set(id, replayFromBranch(ctx.sessionManager.getBranch() as SnapshotEntryLike[]));
		return id;
	};

	pi.on("session_start", async (_event, ctx) => {
		const id = replay(ctx);
		if (!ctx.hasUI) return;
		overlay.setUICtx(ctx.ui);
		refresh(id);
	});

	pi.on("session_compact", async (_event, ctx) => {
		const id = replay(ctx);
		if (ctx.hasUI) refresh(id);
	});

	pi.on("session_tree", async (_event, ctx) => {
		const id = replay(ctx);
		if (ctx.hasUI) refresh(id);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		sessions.delete(sessionId(ctx));
		if (ctx.hasUI) overlay.clear();
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		if (event.toolName !== TOOL_NAME || event.isError) return;
		if (ctx.hasUI) refresh(sessionId(ctx));
	});

	// ── Injection 1: turn-start digest ──────────────────────────────────────
	pi.on("before_agent_start", async (_event, ctx) => {
		const line = formatStateLine(get(sessionId(ctx)));
		if (!line) return undefined;
		return {
			message: {
				customType: STATE_LINE_MESSAGE_TYPE,
				content: line,
				display: false,
			},
		};
	});

	// ── Injection 2: refuse to settle with open tasks ────────────────────────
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

	// Swap the marker for the live list on the one request it triggered.
	pi.on("context", async (event, ctx) => {
		const expanded = expandReminderMarker(event.messages as MessageLike[], get(sessionId(ctx)));
		return expanded ? { messages: expanded.messages as typeof event.messages } : undefined;
	});
}
