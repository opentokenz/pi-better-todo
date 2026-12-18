/**
 * Overlay behaviour that is easy to regress and invisible in a headless test run:
 * the widget is registered exactly once, and later updates repaint instead of
 * re-registering. pi 1.5 renders same-placement widgets in insertion order and
 * `setWidget` moves the key to the end, so a second registration would drop the
 * panel below any other above-editor widget.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { TodoOverlay } from "../src/overlay.ts";
import { applyMutation, emptyState } from "../src/state.ts";
import { WIDGET_KEY } from "../src/types.ts";

interface SetWidgetCall {
	key: string;
	content: unknown;
	options: unknown;
}

type UICtx = Parameters<TodoOverlay["register"]>[0];
/** The first captured call, which every test renders from. */
function first(calls: readonly SetWidgetCall[]): SetWidgetCall {
	const call = calls.at(0);
	if (!call) throw new Error("setWidget was never called");
	return call;
}

function fakeUi() {
	const calls: SetWidgetCall[] = [];
	const theme = {
		bold: (text: string) => `**${text}**`,
		fg: (color: string, text: string) => `<${color}>${text}</>`,
	};
	// Only the two members the overlay touches; the full Theme is pi-owned.
	const ui = {
		theme,
		setWidget: (key: string, content: unknown, options: unknown) => {
			calls.push({ key, content, options });
		},
	} as unknown as UICtx;
	return { ui, calls };
}

function fakeTui() {
	let renders = 0;
	return {
		tui: { requestRender: () => { renders += 1; } },
		get renders() {
			return renders;
		},
	};
}

/** Pull the component out of the registered factory and render it. */
function renderNow(call: SetWidgetCall, tui: unknown, theme: unknown, width = 60): string[] {
	const factory = call.content as (t: unknown, th: unknown) => { render(w: number): string[] };
	return factory(tui, theme).render(width);
}

function populated() {
	return applyMutation(emptyState(), {
		action: "create",
		tasks: [{ subject: "read docs" }, { subject: "write tests", activeForm: "writing tests" }],
	}).state;
}

test("registers the widget exactly once, with aboveEditor placement", () => {
	const { ui, calls } = fakeUi();
	const overlay = new TodoOverlay();
	overlay.register(ui);
	overlay.register(ui);

	assert.equal(calls.length, 1);
	assert.equal(first(calls)?.key, WIDGET_KEY);
	assert.deepEqual(first(calls)?.options, { placement: "aboveEditor" });
	assert.equal(overlay.isRegistered(), true);
});

test("later updates repaint instead of re-registering", () => {
	const { ui, calls } = fakeUi();
	const tui = fakeTui();
	const overlay = new TodoOverlay();

	overlay.register(ui);
	renderNow(first(calls), tui.tui, ui.theme); // capture tui through the factory

	overlay.update(populated());
	overlay.update(emptyState());

	assert.equal(calls.length, 1, "setWidget must not be called again");
	assert.ok(tui.renders >= 2, "each update should request a render");
});

test("an empty list renders no lines", () => {
	const { ui, calls } = fakeUi();
	const overlay = new TodoOverlay();
	overlay.register(ui);
	overlay.update(emptyState());
	assert.deepEqual(renderNow(first(calls), fakeTui().tui, ui.theme), []);
});

test("rows show the heading, status glyphs and the active label", () => {
	const { ui, calls } = fakeUi();
	const overlay = new TodoOverlay();
	overlay.register(ui);

	let state = populated();
	state = applyMutation(state, { action: "update", id: 2, status: "in_progress" }).state;
	overlay.update(state);

	const lines = renderNow(first(calls), fakeTui().tui, ui.theme);
	assert.match(lines[0] ?? "", /Todos 0\/2/);
	assert.match(lines[0] ?? "", /1 in progress/);
	assert.ok(lines.some((line) => line.includes("writing tests")));
	assert.ok(lines.some((line) => line.startsWith("<accent>◐")));
});

test("every rendered line fits the width the host passes in", () => {
	const { ui, calls } = fakeUi();
	const overlay = new TodoOverlay();
	overlay.register(ui);

	// A real crash: a task subject from the session log was 118 characters, so the
	// row rendered 120 columns wide into a 103-column terminal and pi threw.
	const long = "Shared ask-rules block in use-apex + requirements (mode first, one question)";
	overlay.update(
		applyMutation(emptyState(), { action: "create", tasks: [{ subject: long }] }).state,
	);

	const width = 40;
	const lines = renderNow(first(calls), fakeTui().tui, ui.theme, width);

	for (const line of lines) {
		assert.ok(visibleWidth(line) <= width, `line exceeds ${width} columns: ${JSON.stringify(line)}`);
	}
	assert.ok(!lines.some((line) => line.includes("one question")), "the tail must be cut, not kept");
});

test("rows are capped and the overflow is announced", () => {
	const { ui, calls } = fakeUi();
	const overlay = new TodoOverlay(4); // heading + 3 rows
	overlay.register(ui);

	const state = applyMutation(emptyState(), {
		action: "create",
		tasks: [1, 2, 3, 4, 5].map((n) => ({ subject: `task ${n}` })),
	}).state;
	overlay.update(state);

	const lines = renderNow(first(calls), fakeTui().tui, ui.theme);
	assert.equal(lines.length, 5); // heading + 3 rows + "… N more"
	assert.match(lines.at(-1) ?? "", /… 2 more/);
});

test("completed rows stay visible while the list is still running", () => {
	const { ui, calls } = fakeUi();
	const overlay = new TodoOverlay();
	overlay.register(ui);

	let state = populated();
	state = applyMutation(state, { action: "update", id: 1, status: "completed" }).state;
	state = applyMutation(state, { action: "update", id: 2, status: "in_progress" }).state;
	overlay.update(state);

	const lines = renderNow(first(calls), fakeTui().tui, ui.theme);
	assert.equal(lines.length, 3); // heading + both rows
	assert.match(lines[1] ?? "", /writing tests/);
	assert.match(lines[2] ?? "", /<success>✓ read docs/);
});

test("overflow trims completed rows before live ones", () => {
	const { ui, calls } = fakeUi();
	const overlay = new TodoOverlay(3); // heading + 2 rows
	let state = applyMutation(emptyState(), {
		action: "create",
		tasks: [1, 2, 3, 4].map((n) => ({ subject: `task ${n}` })),
	}).state;
	state = applyMutation(state, { action: "update", id: 1, status: "completed" }).state;
	state = applyMutation(state, { action: "update", id: 2, status: "completed" }).state;
	overlay.register(ui);
	overlay.update(state);

	const lines = renderNow(first(calls), fakeTui().tui, ui.theme);
	assert.deepEqual(
		lines.map((line) => line.replace(/<[^>]+>/g, "").replace(/\*\*/g, "")),
		["Todos 2/4 · 2 pending", "○ task 3", "○ task 4", "… 2 more"],
	);
});

test("a new session context re-registers, because pi cleared the widget", () => {
	const firstUi = fakeUi();
	const overlay = new TodoOverlay();
	overlay.register(firstUi.ui);
	overlay.register(firstUi.ui);
	assert.equal(firstUi.calls.length, 1);

	// /resume, fork and /reload run clearExtensionWidgets() and hand out a new ctx.
	const secondUi = fakeUi();
	overlay.register(secondUi.ui);
	assert.equal(secondUi.calls.length, 1);
	assert.equal(secondUi.calls[0]?.key, WIDGET_KEY);
});

test("dispose unregisters the widget", () => {
	const { ui, calls } = fakeUi();
	const overlay = new TodoOverlay();
	overlay.register(ui);
	overlay.dispose();

	assert.equal(calls.length, 2);
	assert.equal(calls[1]?.content, undefined);
	assert.equal(overlay.isRegistered(), false);
});
