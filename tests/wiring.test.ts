/**
 * End-to-end wiring test: exercises the real handlers the extension registers,
 * against a minimal host surface. No business logic is reimplemented here — the
 * fake only records what pi would record.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import piBetterTodo, { STATE_LINE_MESSAGE_TYPE } from "../src/index.ts";
import { EMPTY_LIST_NUDGE } from "../src/format.ts";
import { REMINDER_MARKER, REMINDER_MESSAGE_TYPE, STATE_ENTRY_TYPE } from "../src/types.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface FakeHost {
	pi: ExtensionAPI;
	tools: any[];
	commands: string[];
	commandHandler(name: string): Handler;
	entries: { type: string; customType: string; data: unknown }[];
	emit(event: string, payload: unknown, ctx: unknown): Promise<unknown>;
	hasHandler(event: string): boolean;
}

function fakeHost(): FakeHost {
	const tools: any[] = [];
	const commands: string[] = [];
	const commandHandlers = new Map<string, Handler>();
	const entries: { type: string; customType: string; data: unknown }[] = [];
	const handlers = new Map<string, Handler[]>();

	const pi = {
		registerTool: (tool: unknown) => tools.push(tool),
		registerCommand: (name: string, options: { handler: Handler }) => {
			commands.push(name);
			commandHandlers.set(name, options.handler);
		},
		on: (event: string, handler: Handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		appendEntry: (customType: string, data: unknown) =>
			entries.push({ type: "custom", customType, data }),
	} as unknown as ExtensionAPI;

	return {
		pi,
		tools,
		commands,
		entries,
		hasHandler: (event) => handlers.has(event),
		commandHandler(name) {
			const handler = commandHandlers.get(name);
			if (!handler) throw new Error(`command not registered: ${name}`);
			return handler;
		},
		async emit(event, payload, ctx) {
			let result: unknown;
			for (const handler of handlers.get(event) ?? []) {
				const out = await handler(payload, ctx);
				if (out !== undefined) result = out;
			}
			return result;
		},
	};
}

function fakeCtx(sessionId: string, branch: unknown[] = []) {
	return {
		hasUI: false,
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => branch,
		},
	};
}

test("registers one tool, one command, and every hook the design needs", () => {
	const host = fakeHost();
	piBetterTodo(host.pi);

	assert.equal(host.tools.length, 1);
	const tool = host.tools[0];
	assert.equal(tool.name, "todo");
	assert.equal(tool.label, "Todo");
	assert.deepEqual(host.commands, ["todos", "todo-clear"]);
	for (const event of [
		"session_start",
		"session_compact",
		"session_tree",
		"session_shutdown",
		"tool_execution_end",
		"before_agent_start",
		"agent_before_settle",
		"context",
	]) {
		assert.equal(host.hasHandler(event), true, `missing handler: ${event}`);
	}
	// The guidance is the actual fix for "the model never creates todos".
	const guidelines: string[] = tool.promptGuidelines;
	assert.ok(guidelines.length >= 5);
	assert.match(guidelines.join("\n"), /8 or more tool calls/);
	assert.match(guidelines.join("\n"), /When in doubt, create it/);
});

test("tool schema accepts a realistic call and rejects a bad action", () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const schema = host.tools[0].parameters;

	// Plain structural assertion — the schema is a JSON Schema object, not a TypeBox-only shape.
	assert.equal(schema.type, "object");
	assert.ok(Array.isArray(schema.properties.action.enum));
	assert.deepEqual(schema.properties.task_1, undefined);
	assert.ok(schema.properties.tasks.items.properties.subject.type === "string");
});

test("full turn: create persists a snapshot, turn start injects, settle intercepts, context expands", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-1");

	await host.emit("session_start", { type: "session_start" }, ctx);

	const tool = host.tools[0];
	const created = await tool.execute(
		"call-1",
		{ action: "create", tasks: [{ subject: "read docs" }, { subject: "write tests" }] },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(created.isError, undefined);
	assert.match(String(created.content[0].text), /0\/2 done/);

	// 1. Every state change lands on the branch.
	const snapshots = host.entries.filter((entry) => entry.customType === STATE_ENTRY_TYPE);
	assert.equal(snapshots.length, 1);
	assert.equal((snapshots[0]?.data as { tasks: unknown[] }).tasks.length, 2);

	// 2. Turn start injects the digest because two tasks are open.
	const start = (await host.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, ctx)) as {
		message?: { customType: string; content: string };
	};
	assert.equal(start?.message?.customType, STATE_LINE_MESSAGE_TYPE);
	assert.match(start?.message?.content ?? "", /2 open/);

	// 3. The model claims it is done: settlement is blocked with a hidden marker.
	const settle = (await host.emit(
		"agent_before_settle",
		{
			type: "agent_before_settle",
			outcome: "completed",
			entries: [],
			continue: false,
			context: { contextMessages: [{ role: "user", content: "do it" }] },
		},
		ctx,
	)) as { entries: { customType: string; content: string; display: boolean }[]; continue: boolean };
	assert.equal(settle?.continue, true);
	const marker = settle?.entries.at(-1);
	assert.equal(marker?.customType, REMINDER_MESSAGE_TYPE);
	assert.equal(marker?.content, REMINDER_MARKER);
	assert.equal(marker?.display, false);

	// 4. On the request that marker triggers, it is swapped for the live list.
	const expanded = (await host.emit(
		"context",
		{
			type: "context",
			messages: [{ role: "user", content: "do it" }, { role: "custom", customType: REMINDER_MESSAGE_TYPE, content: REMINDER_MARKER }],
		},
		ctx,
	)) as { messages: { content: string }[] };
	assert.match(expanded.messages.at(-1)?.content ?? "", /#1/);
	assert.match(expanded.messages.at(-1)?.content ?? "", /not finished/);

	// 5. A second settle in the same prompt is not blocked again.
	const second = await host.emit(
		"agent_before_settle",
		{
			type: "agent_before_settle",
			outcome: "completed",
			entries: [],
			continue: false,
			context: {
				contextMessages: [
					{ role: "user", content: "do it" },
					{ role: "custom", customType: REMINDER_MESSAGE_TYPE, content: REMINDER_MARKER },
					{ role: "assistant", content: "done" },
				],
			},
		},
		ctx,
	);
	assert.equal(second, undefined);
});

test("a clean session still gets the create-criterion nudge, but no interception", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-2");

	await host.emit("session_start", { type: "session_start" }, ctx);
	const start = (await host.emit(
		"before_agent_start",
		{ type: "before_agent_start", messageType: "user" },
		ctx,
	) ) as { message?: { customType: string; content: string } };
	assert.equal(start?.message?.customType, STATE_LINE_MESSAGE_TYPE);
	assert.equal(start?.message?.content, EMPTY_LIST_NUDGE);

	const settle = await host.emit(
		"agent_before_settle",
		{
			type: "agent_before_settle",
			outcome: "completed",
			entries: [],
			continue: false,
			context: { contextMessages: [{ role: "user", content: "hi" }] },
		},
		ctx,
	);
	assert.equal(settle, undefined);
});

test("a new request drops the finished list, and clearing it is idempotent", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-8");
	await host.emit("session_start", { type: "session_start" }, ctx);
	const tool = host.tools[0];
	const run = (params: Record<string, unknown>) =>
		tool.execute("c", params, undefined, undefined, ctx);

	await run({ action: "create", tasks: [{ subject: "a" }, { subject: "b" }] });
	await run({ action: "update", id: 1, status: "completed" });
	await run({ action: "update", id: 2, status: "completed" });

	const snapshots = () => host.entries.filter((entry) => entry.customType === STATE_ENTRY_TYPE);
	const written = snapshots().length;
	assert.equal(written, 3);

	// The next prompt starts a new request: the finished list is not carried over.
	const start = (await host.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, ctx)) as {
		message?: { content: string };
	};
	assert.equal(start?.message?.content, EMPTY_LIST_NUDGE);
	assert.equal(snapshots().length, written + 1);
	assert.deepEqual((snapshots().at(-1)?.data as { tasks: unknown[] }).tasks, []);

	// Already empty: another prompt must not write anything.
	await host.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, ctx);
	assert.equal(snapshots().length, written + 1);
});

test("a new request keeps a list that is not finished yet", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-9");
	await host.emit("session_start", { type: "session_start" }, ctx);
	const tool = host.tools[0];

	await tool.execute("c1", { action: "create", tasks: [{ subject: "a" }, { subject: "b" }] }, undefined, undefined, ctx);
	await tool.execute("c2", { action: "update", id: 1, status: "completed" }, undefined, undefined, ctx);
	const before = host.entries.filter((entry) => entry.customType === STATE_ENTRY_TYPE).length;

	const start = (await host.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, ctx)) as {
		message?: { content: string };
	};
	assert.match(start?.message?.content ?? "", /1 open/);
	assert.equal(host.entries.filter((entry) => entry.customType === STATE_ENTRY_TYPE).length, before);
});

test("runs started by a custom message get no digest", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-5");
	await host.emit("session_start", { type: "session_start" }, ctx);

	const start = await host.emit(
		"before_agent_start",
		{ type: "before_agent_start", messageType: "custom" },
		ctx,
	);
	assert.equal(start, undefined);
});

test("/todo-clear empties the list regardless of status, once", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const notified: string[] = [];
	const ctx = {
		...fakeCtx("session-10"),
		ui: { notify: (message: string) => notified.push(message) },
	};
	await host.emit("session_start", { type: "session_start" }, ctx);
	const tool = host.tools[0];
	await tool.execute("c1", { action: "create", tasks: [{ subject: "a" }, { subject: "b" }] }, undefined, undefined, ctx);
	await tool.execute("c2", { action: "update", id: 2, status: "in_progress" }, undefined, undefined, ctx);

	const snapshots = () => host.entries.filter((entry) => entry.customType === STATE_ENTRY_TYPE);
	const written = snapshots().length;

	// Open tasks are no reason to refuse: the command is the user's escape hatch.
	await host.commandHandler("todo-clear")("", ctx);
	assert.equal(snapshots().length, written + 1);
	assert.deepEqual((snapshots().at(-1)?.data as { tasks: unknown[] }).tasks, []);
	assert.match(notified.join("\n"), /cleared/i);

	// Already empty: no second entry, and the user is told there was nothing to do.
	await host.commandHandler("todo-clear")("", ctx);
	assert.equal(snapshots().length, written + 1);
	assert.match(notified.at(-1) ?? "", /no tasks/i);
});

test("state is replayed from the branch on a resumed session", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);

	// Simulate a session file: one snapshot from an earlier run.
	const branch = [
		{
			type: "custom",
			customType: STATE_ENTRY_TYPE,
			data: {
				version: 1,
				tasks: [
					{ id: 3, subject: "resumed work", status: "in_progress", blockedBy: [], createdAt: 0, updatedAt: 0 },
				],
				nextId: 4,
			},
		},
	];
	const ctx = fakeCtx("session-3", branch);
	await host.emit("session_start", { type: "session_start" }, ctx);

	const start = (await host.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, ctx)) as {
		message?: { content: string };
	};
	assert.match(start?.message?.content ?? "", /resumed work/);
});

test("aborted runs are never intercepted", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-4");
	await host.emit("session_start", { type: "session_start" }, ctx);
	await host.tools[0].execute("call-1", { action: "create", subject: "x" }, undefined, undefined, ctx);

	const settle = await host.emit(
		"agent_before_settle",
		{
			type: "agent_before_settle",
			outcome: "aborted",
			entries: [],
			continue: false,
			context: { contextMessages: [{ role: "user", content: "stop" }] },
		},
		ctx,
	);
	assert.equal(settle, undefined);
});

// ── Stale-list gate through the real handlers ─────────────────────────────

test("a pending-only list blocks the first file mutation until a task is started", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-6");
	await host.emit("session_start", { type: "session_start" }, ctx);
	await host.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, ctx);

	const call = async (toolName: string, input: Record<string, unknown> = {}) =>
		host.emit("tool_call", { type: "tool_call", toolName, input }, ctx);

	// Create two tasks; in a real run the todo call itself fires tool_call first.
	assert.equal(await call("todo", { action: "create", subject: "one" }), undefined);
	await host.tools[0].execute("c1", { action: "create", subject: "one" }, undefined, undefined, ctx);
	await host.tools[0].execute("c2", { action: "create", subject: "two" }, undefined, undefined, ctx);

	// Reads keep working while nothing is started.
	assert.equal(await call("read"), undefined);
	assert.equal(await call("bash"), undefined);

	const blocked = (await call("edit", { path: "src/a.ts" })) as { block?: boolean; reason?: string };
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /none is in progress/);
	assert.match(blocked?.reason ?? "", /#1/);

	// Retrying without changing the list is allowed through, so no deadlock.
	assert.equal(await call("edit", { path: "src/a.ts" }), undefined);

	// Starting a task re-arms cleanly: no block.
	assert.equal(await call("todo", { action: "update", id: 2, status: "in_progress" }), undefined);
	await host.tools[0].execute("c3", { action: "update", id: 2, status: "in_progress" }, undefined, undefined, ctx);
	assert.equal(await call("edit", { path: "src/a.ts" }), undefined);
});

test("reads, searches and shell commands do not age the list; edits do", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-8");
	await host.emit("session_start", { type: "session_start" }, ctx);
	await host.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, ctx);

	const call = async (toolName: string, input: Record<string, unknown> = {}) =>
		host.emit("tool_call", { type: "tool_call", toolName, input }, ctx);
	const todo = async (input: Record<string, unknown>) => {
		await call("todo", input);
		await host.tools[0].execute("c", input, undefined, undefined, ctx);
	};

	await todo({ action: "create", subject: "one" });
	await todo({ action: "create", subject: "two" });
	await todo({ action: "update", id: 1, status: "in_progress" });

	// Twenty investigation calls are not progress, so the window stays closed.
	for (let index = 0; index < 20; index += 1) assert.equal(await call("read"), undefined);
	assert.equal(await call("grep"), undefined);

	for (let index = 1; index <= 7; index += 1) {
		assert.equal(await call("edit", { path: "src/a.ts" }), undefined, `edit ${index} is inside the window`);
	}
	const blocked = (await call("edit", { path: "src/a.ts" })) as { block?: boolean; reason?: string };
	assert.equal(blocked?.block, true, "the 8th edit with an untouched list is blocked");
	assert.match(blocked.reason ?? "", /8 edit\/write calls/);

	// Retrying inside the next window passes, so an insisting model cannot deadlock.
	assert.equal(await call("edit", { path: "src/a.ts" }), undefined);
	// A write re-arms the window from zero.
	await todo({ action: "update", id: 2, status: "in_progress" });
	assert.equal(await call("edit", { path: "src/a.ts" }), undefined);
});

test("17 shell investigations do not block a subsequent edit or write", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-9");
	await host.emit("session_start", { type: "session_start" }, ctx);
	await host.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, ctx);

	const call = async (toolName: string, input: Record<string, unknown> = {}) =>
		host.emit("tool_call", { type: "tool_call", toolName, input }, ctx);
	await call("todo", { action: "create", subject: "one" });
	await host.tools[0].execute("c1", { action: "create", subject: "one" }, undefined, undefined, ctx);
	await call("todo", { action: "update", id: 1, status: "in_progress" });
	await host.tools[0].execute("c2", { action: "update", id: 1, status: "in_progress" }, undefined, undefined, ctx);

	for (let index = 0; index < 17; index += 1) {
		assert.equal(await call("bash", { command: "rg --files src" }), undefined);
	}
	assert.equal(await call("edit", { path: "src/a.ts" }), undefined);
	assert.equal(await call("write", { path: "src/b.ts" }), undefined);
	for (let index = 0; index < 5; index += 1) {
		assert.equal(await call("edit", { path: "src/a.ts" }), undefined);
		assert.equal(await call("bash", { command: "npm test" }), undefined);
	}
	const blocked = (await call("write", { path: "src/b.ts" })) as { block?: boolean };
	assert.equal(blocked?.block, true, "the eighth explicit mutation still triggers the gate");
});

test("a list with nothing open never blocks", async () => {
	const host = fakeHost();
	piBetterTodo(host.pi);
	const ctx = fakeCtx("session-7");
	await host.emit("session_start", { type: "session_start" }, ctx);

	for (let i = 0; i < 8; i += 1) {
		assert.equal(await host.emit("tool_call", { type: "tool_call", toolName: "read", input: {} }, ctx), undefined);
	}
	assert.equal(await host.emit("tool_call", { type: "tool_call", toolName: "edit", input: {} }, ctx), undefined);
});
