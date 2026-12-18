/**
 * Pure task state machine: mutations, dependency validation and branch replay.
 *
 * Nothing here touches pi's runtime — `index.ts` owns persistence and events.
 * Keeping the reducer pure is what makes the whole extension testable without a
 * live session.
 */

import {
	STATE_ENTRY_TYPE,
	TASK_STATUSES,
	type MutationParams,
	type Task,
	type TaskSnapshot,
	type TaskState,
	type TaskStatus,
} from "./types.ts";

export class TodoError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "TodoError";
		this.code = code;
	}
}

export interface MutationResult {
	state: TaskState;
	/** False for read-only actions and for writes that changed nothing. */
	changed: boolean;
}

export function emptyState(): TaskState {
	return { tasks: [], nextId: 1 };
}

export function visibleTasks(state: TaskState): Task[] {
	return state.tasks.filter((task) => task.status !== "deleted");
}

/** Tasks the model still owes work on. */
export function openTasks(state: TaskState): Task[] {
	return state.tasks.filter(
		(task) => task.status === "pending" || task.status === "in_progress",
	);
}

export function hasOpenTasks(state: TaskState): boolean {
	return state.tasks.some(
		(task) => task.status === "pending" || task.status === "in_progress",
	);
}

export interface TaskCounts {
	total: number;
	pending: number;
	in_progress: number;
	completed: number;
}

export function counts(state: TaskState): TaskCounts {
	const result: TaskCounts = { total: 0, pending: 0, in_progress: 0, completed: 0 };
	for (const task of state.tasks) {
		if (task.status === "deleted") continue;
		result.total++;
		result[task.status]++;
	}
	return result;
}

export function findTask(state: TaskState, id: number): Task | undefined {
	return state.tasks.find((task) => task.id === id);
}

function requireTask(state: TaskState, id: number): Task {
	const task = findTask(state, id);
	if (!task) throw new TodoError("unknown_id", `No task with id ${id}.`);
	if (task.status === "deleted") {
		throw new TodoError("deleted_id", `Task ${id} is deleted. Create a new task instead.`);
	}
	return task;
}

/** True when `fromId` is reachable from `startId` by following blockedBy edges. */
function reaches(tasks: readonly Task[], startId: number, fromId: number): boolean {
	const seen = new Set<number>();
	const stack = [startId];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === undefined) break;
		if (current === fromId) return true;
		if (seen.has(current)) continue;
		seen.add(current);
		const task = tasks.find((candidate) => candidate.id === current);
		if (!task) continue;
		for (const dep of task.blockedBy) stack.push(dep);
	}
	return false;
}

function assertDependenciesExist(state: TaskState, ids: readonly number[], selfId?: number): void {
	for (const id of ids) {
		if (selfId !== undefined && id === selfId) {
			throw new TodoError("self_block", `Task ${id} cannot be blocked by itself.`);
		}
		const task = findTask(state, id);
		if (!task) throw new TodoError("unknown_dependency", `blockedBy names unknown task ${id}.`);
		if (task.status === "deleted") {
			throw new TodoError("deleted_dependency", `blockedBy names deleted task ${id}.`);
		}
	}
}

function assertNoCycle(state: TaskState, taskId: number, addedIds: readonly number[]): void {
	for (const dep of addedIds) {
		if (dep === taskId) {
			throw new TodoError("self_block", `Task ${taskId} cannot be blocked by itself.`);
		}
		if (reaches(state.tasks, dep, taskId)) {
			throw new TodoError(
				"cycle",
				`Adding ${dep} to task ${taskId} would create a dependency cycle.`,
			);
		}
	}
}

function clone(state: TaskState): TaskState {
	return { tasks: state.tasks.map((task) => ({ ...task, blockedBy: [...task.blockedBy] })), nextId: state.nextId };
}

function createOne(
	state: TaskState,
	input: { subject?: string; description?: string; activeForm?: string; blockedBy?: number[] },
	now: number,
): Task {
	const subject = input.subject?.trim();
	if (!subject) throw new TodoError("missing_subject", "create needs a non-empty subject.");
	const blockedBy = input.blockedBy ?? [];
	assertDependenciesExist(state, blockedBy);
	const id = state.nextId;
	const task: Task = {
		id,
		subject,
		status: "pending",
		blockedBy: [...blockedBy],
		createdAt: now,
		updatedAt: now,
	};
	if (input.description !== undefined) task.description = input.description;
	if (input.activeForm !== undefined) task.activeForm = input.activeForm;
	return task;
}

/**
 * Apply one tool call. Returns a fresh state; the caller decides whether to
 * persist it (`changed`) and how to render it.
 *
 * Invariants enforced here:
 * - exactly one task is `in_progress`: starting one demotes the previous one
 * - `deleted` is terminal and drops the id from every `blockedBy`
 * - dependencies must exist, cannot be deleted, cannot be self, cannot cycle
 */
export function applyMutation(state: TaskState, params: MutationParams, now = Date.now()): MutationResult {
	const next = clone(state);

	switch (params.action) {
		case "create": {
			// A list with nothing open is one finished unit of work: creating the next
			// task starts a new one, so the old rows go. Open tasks mean the unit is
			// still running, and then every row stays until the whole list is done.
			// Without this, each request adds rows that nothing ever removes.
			if (!hasOpenTasks(next)) next.tasks = [];
			const seeds = params.tasks;
			if (seeds !== undefined) {
				if (params.subject !== undefined) {
					throw new TodoError(
						"subject_and_tasks",
						"Pass either subject or tasks[], not both.",
					);
				}
				if (seeds.length === 0) {
					throw new TodoError("empty_batch", "tasks[] cannot be empty.");
				}
				for (const seed of seeds) {
					const task = createOne(next, seed, now);
					next.nextId = task.id + 1;
					next.tasks.push(task);
				}
				return { state: next, changed: true };
			}
			const task = createOne(next, params, now);
			next.nextId = task.id + 1;
			next.tasks.push(task);
			return { state: next, changed: true };
		}

		case "update": {
			if (params.id === undefined) throw new TodoError("missing_id", "update needs an id.");
			const task = next.tasks.find((candidate) => candidate.id === params.id);
			if (!task) throw new TodoError("unknown_id", `No task with id ${params.id}.`);
			if (task.status === "deleted") {
				throw new TodoError("deleted_id", `Task ${params.id} is deleted.`);
			}

			let changed = false;
			if (params.status !== undefined && params.status !== task.status) {
				if (!TASK_STATUSES.includes(params.status)) {
					throw new TodoError("bad_status", `Unknown status: ${String(params.status)}.`);
				}
				if (params.status === "in_progress") {
					for (const other of next.tasks) {
						if (other.id !== task.id && other.status === "in_progress") {
							other.status = "pending";
							other.updatedAt = now;
						}
					}
				}
				if (params.status === "deleted") {
					// `deleted` is terminal, and a tombstone is not worth a row: drop it now
					// so the list cannot grow without bound.
					next.tasks = next.tasks.filter((candidate) => candidate.id !== task.id);
					for (const other of next.tasks) {
						other.blockedBy = other.blockedBy.filter((id) => id !== task.id);
					}
					return { state: next, changed: true };
				}
				task.status = params.status;
				changed = true;
			}
			if (params.subject !== undefined) {
				const subject = params.subject.trim();
				if (!subject) throw new TodoError("missing_subject", "subject cannot be empty.");
				if (subject !== task.subject) {
					task.subject = subject;
					changed = true;
				}
			}
			if (params.description !== undefined && params.description !== task.description) {
				task.description = params.description;
				changed = true;
			}
			if (params.activeForm !== undefined && params.activeForm !== task.activeForm) {
				task.activeForm = params.activeForm;
				changed = true;
			}

			const added = params.addBlockedBy ?? [];
			if (added.length > 0) {
				assertDependenciesExist(next, added, task.id);
				assertNoCycle(next, task.id, added);
				for (const id of added) {
					if (!task.blockedBy.includes(id)) {
						task.blockedBy.push(id);
						changed = true;
					}
				}
			}
			const removed = new Set(params.removeBlockedBy ?? []);
			if (removed.size > 0) {
				const kept = task.blockedBy.filter((id) => !removed.has(id));
				if (kept.length !== task.blockedBy.length) {
					task.blockedBy = kept;
					changed = true;
				}
			}
			if (params.blockedBy !== undefined) {
				assertDependenciesExist(next, params.blockedBy, task.id);
				assertNoCycle(next, task.id, params.blockedBy);
				if (params.blockedBy.join(",") !== task.blockedBy.join(",")) {
					task.blockedBy = [...params.blockedBy];
					changed = true;
				}
			}

			if (changed) task.updatedAt = now;
			return { state: next, changed };
		}

		case "list":
		case "get": {
			if (params.action === "get") {
				if (params.id === undefined) throw new TodoError("missing_id", "get needs an id.");
				requireTask(next, params.id);
			}
			return { state: next, changed: false };
		}

		case "delete": {
			if (params.id === undefined) throw new TodoError("missing_id", "delete needs an id.");
			const task = next.tasks.find((candidate) => candidate.id === params.id);
			if (!task) throw new TodoError("unknown_id", `No task with id ${params.id}.`);
			// Same as `update status: deleted`: the row leaves the list, and the id is
			// dropped from every `blockedBy` so no edge points at nothing.
			next.tasks = next.tasks.filter((candidate) => candidate.id !== task.id);
			for (const other of next.tasks) {
				other.blockedBy = other.blockedBy.filter((id) => id !== task.id);
			}
			return { state: next, changed: true };
		}

		case "clear": {
			const changed = next.tasks.length > 0;
			next.tasks = [];
			return { state: next, changed };
		}

		default: {
			// Schema validation already rejects a missing `action`, but providers that ignore
			// `required` still reach here — say what to pass instead of echoing "undefined".
			if (params.action === undefined) {
				throw new TodoError(
					"bad_action",
					"`action` is required: pass one of create, update, list, get, delete, clear.",
				);
			}
			throw new TodoError(
				"bad_action",
				`Unknown action: ${String(params.action)}. Use one of create, update, list, get, delete, clear.`,
			);
		}
	}
}

/** Filtered view for `list`, honouring `includeDeleted` and `status`. */
export function selectForList(
	state: TaskState,
	params: { includeDeleted?: boolean; status?: TaskStatus },
): Task[] {
	return state.tasks.filter((task) => {
		if (!params.includeDeleted && task.status === "deleted") return false;
		if (params.status !== undefined && task.status !== params.status) return false;
		return true;
	});
}

export function snapshotOf(state: TaskState): TaskSnapshot {
	return { version: 1, tasks: state.tasks, nextId: state.nextId };
}

function isStatus(value: unknown): value is TaskStatus {
	return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

function reviveTask(value: unknown): Task | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.id !== "number" || !Number.isFinite(raw.id)) return undefined;
	if (typeof raw.subject !== "string" || raw.subject.length === 0) return undefined;
	if (!isStatus(raw.status)) return undefined;
	const blockedBy = Array.isArray(raw.blockedBy)
		? raw.blockedBy.filter((id): id is number => typeof id === "number")
		: [];
	const task: Task = {
		id: raw.id,
		subject: raw.subject,
		status: raw.status,
		blockedBy,
		createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
		updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
	};
	if (typeof raw.description === "string") task.description = raw.description;
	if (typeof raw.activeForm === "string") task.activeForm = raw.activeForm;
	return task;
}

export interface SnapshotEntryLike {
	type?: unknown;
	customType?: unknown;
	data?: unknown;
}

/**
 * Rebuild state from the active branch: the newest well-formed snapshot wins.
 * Malformed snapshots are skipped rather than replacing a valid older one, so a
 * half-written entry can never wipe a list.
 */
export function replayFromBranch(entries: readonly SnapshotEntryLike[]): TaskState {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (!entry || entry.type !== "custom" || entry.customType !== STATE_ENTRY_TYPE) continue;
		const data = entry.data as Partial<TaskSnapshot> | undefined;
		if (!data || data.version !== 1 || !Array.isArray(data.tasks)) continue;
		const tasks: Task[] = [];
		// `maxId` covers tombstones too, so an id that an older version wrote as
		// deleted is never handed out again.
		let usable = 0;
		let maxId = 0;
		for (const raw of data.tasks) {
			const task = reviveTask(raw);
			if (!task) continue;
			usable += 1;
			maxId = Math.max(maxId, task.id);
			// Older versions kept tombstones on the list; today they are dropped on write.
			if (task.status === "deleted") continue;
			tasks.push(task);
		}
		// A snapshot without a single usable row is corruption, not an empty list:
		// keep walking back so it cannot wipe a valid older snapshot.
		if (usable === 0 && data.tasks.length > 0) continue;
		const nextId =
			typeof data.nextId === "number" && data.nextId > maxId ? data.nextId : maxId + 1;
		return { tasks, nextId };
	}
	return emptyState();
}
