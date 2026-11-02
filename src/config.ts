/**
 * Minimal config: one optional JSON file, read once per extension load.
 *
 * Path: `~/.config/pi-better-todo/config.json` (or `$XDG_CONFIG_HOME/pi-better-todo/config.json`).
 * A missing or malformed file falls back to the defaults below; the extension never
 * writes this file.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface BetterTodoConfig {
	/** Content rows the overlay may occupy, heading included. Minimum 3. */
	maxWidgetLines: number;
}

export const DEFAULT_CONFIG: BetterTodoConfig = {
	maxWidgetLines: 12,
};

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_CONFIG_HOME?.trim();
	const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
	return join(base, "pi-better-todo", "config.json");
}

export function loadConfig(path = configPath()): BetterTodoConfig {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return { ...DEFAULT_CONFIG };
	}
	if (typeof raw !== "object" || raw === null) return { ...DEFAULT_CONFIG };
	const lines = (raw as { maxWidgetLines?: unknown }).maxWidgetLines;
	if (typeof lines !== "number" || !Number.isFinite(lines) || lines < 3) {
		return { ...DEFAULT_CONFIG };
	}
	return { maxWidgetLines: Math.floor(lines) };
}
