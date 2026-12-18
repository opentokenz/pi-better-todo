/**
 * Shared identities, task shapes and the `todo` parameter schema.
 *
 * The schema sticks to plain JSON Schema because pi 1.5 validates tool arguments
 * with `@earendil-works/pi-schema`. TypeBox features outside JSON Schema —
 * `Refine`, `BigInt`, `Undefined`, `Void`, codecs, custom `Format.Set` formats —
 * no longer apply, so the schema below only uses `object/array/string/number/
 * boolean` plus a literal `enum` produced by `stringEnum()`.
 */

import { Type } from "typebox";

export const TOOL_NAME = "todo";
export const TOOL_LABEL = "Todo";

/** Session entry type carrying the full post-mutation snapshot, replayed on resume. */
export const STATE_ENTRY_TYPE = "pi-better-todo-state";

/** Custom message type used for the hidden wrap-up reminder marker. */
export const REMINDER_MESSAGE_TYPE = "pi-better-todo-reminder";

/** Widget key for the above-editor overlay. */
export const WIDGET_KEY = "pi-better-todo";

/**
 * Text persisted for the wrap-up reminder. The `context` hook swaps this marker
 * for the live open-task list on the single request it triggers, so the list
 * itself never lands in the session file.
 */
export const REMINDER_MARKER = "[pi-better-todo] Tasks were still open when this run tried to finish.";

export const TASK_STATUSES = ["pending", "in_progress", "completed", "deleted"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_ACTIONS = ["create", "update", "list", "get", "delete", "clear"] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

export interface Task {
	id: number;
	subject: string;
	description?: string;
	/** Present-continuous label shown while `in_progress`, e.g. "writing tests". */
	activeForm?: string;
	status: TaskStatus;
	blockedBy: number[];
	createdAt: number;
	updatedAt: number;
}

export interface TaskState {
	tasks: Task[];
	nextId: number;
}

/** Snapshot persisted on the session branch after every state-changing call. */
export interface TaskSnapshot {
	version: 1;
	tasks: Task[];
	nextId: number;
}

/** Loose input bag accepted by the reducer, mirroring the wire parameters. */
export interface MutationParams {
	action: TaskAction;
	subject?: string;
	description?: string;
	activeForm?: string;
	blockedBy?: number[];
	tasks?: CreateInput[];
	id?: number;
	status?: TaskStatus;
	addBlockedBy?: number[];
	removeBlockedBy?: number[];
	includeDeleted?: boolean;
}

export interface CreateInput {
	subject: string;
	description?: string;
	activeForm?: string;
	blockedBy?: number[];
}

/**
 * `{ type: "string", enum: [...] }` — pure JSON Schema, no `const` unions, so
 * providers that cannot express `anyOf` of literals still receive a usable
 * schema. `Type.Unsafe` only carries the static type here.
 */
function stringEnum<T extends readonly string[]>(
	values: T,
	options: { description?: string } = {},
) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

const CreateInputSchema = Type.Object({
	subject: Type.String({ description: "Short imperative title, e.g. 'Research existing tool'" }),
	description: Type.Optional(Type.String({ description: "Long-form detail" })),
	activeForm: Type.Optional(
		Type.String({ description: "Present-continuous label, e.g. 'researching existing tool'" }),
	),
	blockedBy: Type.Optional(
		Type.Array(Type.Number(), {
			description:
				"Existing task ids this item waits on. Cannot name another item of the same batch.",
		}),
	),
});

export const TodoParamsSchema = Type.Object({
	action: stringEnum(TASK_ACTIONS, {
		description:
			"Required in every call. create (new task, or several independent tasks via tasks[]; if nothing is open, the finished list is dropped first), update (change status/fields/dependencies), list (all tasks), get (single task), delete (remove a task), clear (drop the whole list).",
	}),
	subject: Type.Optional(
		Type.String({ description: "Task title. Required for create unless tasks[] is set." }),
	),
	description: Type.Optional(Type.String({ description: "Long-form task description" })),
	activeForm: Type.Optional(
		Type.String({ description: "Present-continuous label, e.g. 'writing tests'" }),
	),
	tasks: Type.Optional(
		Type.Array(CreateInputSchema, {
			description:
				"Batch create: several independent tasks in one call. Do not also pass subject.",
		}),
	),
	id: Type.Optional(Type.Number({ description: "Task id (required for update, get, delete)" })),
	status: Type.Optional(
		stringEnum(TASK_STATUSES, {
			description:
				"update: the task's new status. list: filter by this status.",
		}),
	),
	blockedBy: Type.Optional(
		Type.Array(Type.Number(), { description: "Initial blockedBy ids (create only)" }),
	),
	addBlockedBy: Type.Optional(
		Type.Array(Type.Number(), { description: "Ids to add to blockedBy (additive merge)" }),
	),
	removeBlockedBy: Type.Optional(
		Type.Array(Type.Number(), { description: "Ids to remove from blockedBy (additive merge)" }),
	),
	includeDeleted: Type.Optional(
		Type.Boolean({ description: "list: include tombstoned tasks. Default false." }),
	),
});

export type TodoParams = MutationParams;
