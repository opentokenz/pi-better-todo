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
import { EMPTY_LIST_NUDGE, formatStateLine } from "./format.ts";
import { TodoOverlay } from "./overlay.ts";
import {
	countsAsProgress,
	expandReminderMarker,
	formatStaleBlock,
	openTaskIds,
	shouldBlockStaleUpdate,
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

/** Actions that change the list; `list` and `get` are reads and do not refresh it. */
const WRITE_ACTIONS = new Set(["create", "update", "delete", "clear"]);

interface RunTracking {
	/** Progress calls in the current run, this one included. */
	sequence: number;
	/** Sequence of the last `todo` write in this run. */
	lastWrite: number;
	/** Sequence of the last stale-block, to stop a retry loop. */
	blockedAt?: number;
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
			entry = { sequence: 0, lastWrite: 0 };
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

	// ── Hard half: a list that exists must stay current ─────────────────────
	// Creating a list is optional. Once one exists with open tasks, a file
	// mutation after several calls without an update is blocked, so the list can
	// never drift out of date while the work moves on.
	pi.on("tool_call", async (event, ctx) => {
		const id = sessionId(ctx);
		const run = tracking(id);
		if (event.toolName === TOOL_NAME) {
			const action = (event.input as { action?: unknown } | undefined)?.action;
			if (typeof action === "string" && WRITE_ACTIONS.has(action)) run.lastWrite = run.sequence;
			return undefined;
		}
		// Investigation is not drift: reads, searches and questions leave the clock
		// alone, so a model that reads six files is not blocked on the first edit.
		if (!countsAsProgress(event.toolName)) return undefined;
		run.sequence += 1;

		const state = get(id);
		const c = counts(state);
		const gate = {
			toolName: event.toolName,
			pending: c.pending,
			inProgress: c.in_progress,
			sequence: run.sequence,
			lastWrite: run.lastWrite,
			...(run.blockedAt === undefined ? {} : { blockedAt: run.blockedAt }),
		};
		if (!shouldBlockStaleUpdate(gate)) return undefined;
		run.blockedAt = run.sequence;
		return { block: true, reason: formatStaleBlock(state, gate) };
	});

	// ── Injection 1: turn-start digest ──────────────────────────────────────
	// The empty-list variant repeats the create-criterion at the tail of the
	// context, where the decision to start editing is actually made: one measured
	// probe task never considered the `todo` tool with the rules block alone.
	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return undefined;
		const id = sessionId(ctx);
		// Each user prompt starts a fresh run: reset the staleness counters.
		runs.set(id, { sequence: 0, lastWrite: 0 });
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
