/**
 * Above-editor overlay. Purely a view: it renders whatever state it is given and
 * never mutates tasks.
 *
 * Registered **once** per session as a component, then refreshed with
 * `tui.requestRender()`. That is deliberate: pi 1.5 renders same-placement widgets
 * in insertion order, and `setWidget` deletes-then-inserts, so every re-set moves
 * the widget to the bottom. Re-setting on each change would flip the overlay below
 * any other above-editor widget that updates later (the English companion, for
 * instance). Registering once keeps our position — the first one registered stays
 * on top.
 *
 * Trade-off, accepted: pi always adds one spacer line for a registered widget, so
 * the overlay reserves one blank line even when the list is empty.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { counts, emptyState, visibleTasks } from "./state.ts";
import { glyphFor } from "./format.ts";
import { WIDGET_KEY, type Task, type TaskState } from "./types.ts";

type UICtx = Pick<ExtensionUIContext, "setWidget" | "theme">;
type TuiLike = { requestRender(force?: boolean): void };

export class TodoOverlay {
	private uiCtx: UICtx | undefined;
	private tui: TuiLike | undefined;
	private fallbackTheme: UICtx["theme"] | undefined;
	private state: TaskState = emptyState();
	private registered = false;
	private maxWidgetLines: number;

	constructor(maxWidgetLines = 12) {
		this.maxWidgetLines = maxWidgetLines;
	}

	/**
	 * Bind the UI and register the widget. A repeat call with the same context is a
	 * no-op; a new context means pi replaced the session, which also ran
	 * `clearExtensionWidgets()`, so the widget must be registered again.
	 */
	register(ctx: UICtx): void {
		const sessionReplaced = ctx !== this.uiCtx;
		this.uiCtx = ctx;
		if (this.registered && !sessionReplaced) return;
		this.registered = false;
		ctx.setWidget(
			WIDGET_KEY,
			(tui, theme) => {
				this.tui = tui;
				this.fallbackTheme = theme;
				return {
					render: (width: number) => this.render(width),
					// Nothing is cached between frames: render() reads the live theme.
					invalidate: () => {},
				};
			},
			{ placement: "aboveEditor" },
		);
		this.registered = true;
	}

	/** Store the newest state and repaint. Never re-registers, so the position holds. */
	update(state: TaskState): void {
		this.state = state;
		this.tui?.requestRender();
	}

	isRegistered(): boolean {
		return this.registered;
	}

	dispose(): void {
		if (this.registered) this.uiCtx?.setWidget(WIDGET_KEY, undefined);
		this.registered = false;
		this.tui = undefined;
		this.uiCtx = undefined;
	}

	private render(width: number): string[] {
		const visible = visibleTasks(this.state);
		if (visible.length === 0) return [];
		const theme = this.uiCtx?.theme ?? this.fallbackTheme;
		const c = counts(this.state);

		const headingParts = [`Todos ${c.completed}/${c.total}`];
		if (c.in_progress > 0) headingParts.push(`${c.in_progress} in progress`);
		if (c.pending > 0) headingParts.push(`${c.pending} pending`);
		const heading = headingParts.join(" · ");

		// Completed rows stay on the panel while work is running: the user asked to see
		// what is already done, not just what is left. Live rows sort first, so the
		// budget below trims finished work before unfinished work.
		const order: Record<string, number> = { in_progress: 0, pending: 1, completed: 2, deleted: 3 };
		const rows = [...visible].sort(
			(a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.id - b.id,
		);

		const budget = Math.max(1, this.maxWidgetLines - 1);
		const shown = rows.slice(0, budget);
		const hidden = rows.length - shown.length;

		const lines = [theme ? theme.bold(heading) : heading];
		for (const task of shown) lines.push(this.renderRow(task, theme));
		if (hidden > 0) {
			const more = `… ${hidden} more`;
			lines.push(theme ? theme.fg("muted", more) : more);
		}
		// pi throws and drops the whole screen when one widget line is wider than the
		// terminal, and task subjects are the user's own text. Every line is clipped
		// here, after theming, so the ellipsis and the reset code stay well-formed.
		return lines.map((line) => truncateToWidth(line, width, "…"));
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
