/**
 * Above-editor overlay. Purely a view: it renders whatever state it is given and
 * never mutates tasks. Rows are pre-coloured strings handed to `ctx.ui.setWidget`,
 * which is the simplest form of the widget contract.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { counts, visibleTasks } from "./state.ts";
import { glyphFor } from "./format.ts";
import { WIDGET_KEY, type Task, type TaskState } from "./types.ts";

type UICtx = Pick<ExtensionUIContext, "setWidget" | "theme">;

export class TodoOverlay {
	private uiCtx: UICtx | undefined;
	private registered = false;
	private lastLines: string[] = [];
	private maxWidgetLines: number;

	constructor(maxWidgetLines = 12) {
		this.maxWidgetLines = maxWidgetLines;
	}

	setUICtx(ctx: UICtx): void {
		// Identity-compare so repeated session_start handlers stay idempotent; a new
		// ctx (after /reload) invalidates the binding so update() re-registers.
		if (ctx !== this.uiCtx) {
			this.uiCtx = ctx;
			this.registered = false;
		}
	}

	isRegistered(): boolean {
		return this.registered;
	}

	update(state: TaskState): void {
		if (!this.uiCtx) return;
		const lines = this.buildLines(state);
		if (lines.length === 0) {
			this.clear();
			return;
		}
		if (this.registered && sameLines(lines, this.lastLines)) return;
		this.uiCtx.setWidget(WIDGET_KEY, lines, { placement: "aboveEditor" });
		this.registered = true;
		this.lastLines = lines;
	}

	clear(): void {
		if (!this.registered || !this.uiCtx) {
			this.lastLines = [];
			return;
		}
		this.uiCtx.setWidget(WIDGET_KEY, undefined);
		this.registered = false;
		this.lastLines = [];
	}

	private buildLines(state: TaskState): string[] {
		const visible = visibleTasks(state);
		if (visible.length === 0) return [];
		const theme = this.uiCtx?.theme;
		const c = counts(state);

		const headingParts = [`Todos ${c.completed}/${c.total}`];
		if (c.in_progress > 0) headingParts.push(`${c.in_progress} in progress`);
		if (c.pending > 0) headingParts.push(`${c.pending} pending`);
		const heading = headingParts.join(" · ");

		const open = visible.filter((task) => task.status !== "completed");
		// Completed rows are noise while work is running; they only show on a fully
		// finished list so the panel still proves what got done.
		const rows = open.length > 0 ? open : visible;

		const budget = Math.max(1, this.maxWidgetLines - 1);
		const shown = rows.slice(0, budget);
		const hidden = rows.length - shown.length;

		const lines = [theme ? theme.bold(heading) : heading];
		for (const task of shown) lines.push(this.renderRow(task, theme));
		if (hidden > 0) {
			const more = `… ${hidden} more`;
			lines.push(theme ? theme.fg("muted", more) : more);
		}
		return lines;
	}

	private renderRow(task: Task, theme: UICtx["theme"] | undefined): string {
		const label = task.status === "in_progress" && task.activeForm ? task.activeForm : task.subject;
		const text = `${glyphFor(task.status)} ${label}`;
		if (!theme) return text;
		if (task.status === "in_progress") return theme.fg("accent", text);
		if (task.status === "completed") return theme.fg("success", text);
		return theme.fg("muted", text);
	}
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index += 1) {
		if (a[index] !== b[index]) return false;
	}
	return true;
}
