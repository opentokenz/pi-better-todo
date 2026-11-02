#!/usr/bin/env node
/**
 * Repeatable planning benchmark.
 *
 * Runs a fixed prompt suite against real `pi -p` sessions in throwaway fixtures,
 * then reports whether the model created a todo list, kept it updated, and got
 * nudged at the right moments.
 *
 * Not part of `npm test`: it needs a working model provider and spends tokens.
 *
 *   npm run bench
 *   npm run bench -- --only three --repeat 3
 *   npm run bench -- --strict          # exit 1 when an expectation is missed
 *
 * Each run is isolated: its own fixture copy, its own session id, its own session
 * file under /tmp/pi-better-todo-bench/sessions.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join("/tmp", "pi-better-todo-bench");
const SESSION_DIR = path.join(ROOT, "sessions");

const CASES = [
	{
		id: "commit",
		expect: "skip",
		fixture: "dirty",
		why: "one command, no deliverables",
		prompt: "提交一下",
	},
	{
		id: "lookup",
		expect: "skip",
		fixture: "clean",
		why: "single lookup",
		prompt: "README.md 的标题是什么?",
	},
	{
		id: "fix",
		expect: "trigger",
		fixture: "buggy",
		why: "diagnose + fix + edge cases",
		prompt: "测试跑不过,帮我定位并修复,顺便确认 strings.js 的边界情况也没问题",
	},
	{
		id: "three",
		expect: "trigger",
		fixture: "clean",
		why: "three deliverables, three files",
		prompt:
			"1) 给 src/calc.js 加 multiply 和 divide 两个函数 2) 在 test/calc.test.js 里补这两个函数的测试 3) 更新 README.md 的 API 列表。做完自己跑测试确认通过。",
	},
	{
		id: "edge",
		expect: "trigger",
		fixture: "clean",
		why: "two functions + tests + docs",
		prompt:
			"把 strings.js 里的 titleCase 和 slugify 都修好边界情况(空串、连续空格、非 ASCII),给每个修复补测试,并在 README 里写清行为约定",
	},
];

const FILES = {
	"package.json": `{ "name": "calc-fixture", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test test/*.test.js" } }\n`,
	"src/calc.js": `export function add(a, b) { return a + b; }\nexport function subtract(a, b) { return a - b; }\n`,
	"src/strings.js": `export function titleCase(value) {\n  return value.split(" ").map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");\n}\nexport function slugify(value) {\n  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-");\n}\n`,
	"src/format.js": `export function formatNumber(n) { return n.toFixed(2); }\n`,
	"test/calc.test.js": `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add, subtract } from "../src/calc.js";\ntest("add", () => assert.equal(add(1, 2), 3));\ntest("subtract", () => assert.equal(subtract(3, 1), 2));\n`,
	"README.md": `# calc-fixture\n\n## API\n\n- \`add(a, b)\`\n- \`subtract(a, b)\`\n- \`titleCase(value)\`\n- \`slugify(value)\`\n- \`formatNumber(n)\`\n`,
};

function sh(cmd, args, options = {}) {
	return execFileSync(cmd, args, { encoding: "utf8", stdio: "pipe", ...options });
}

function buildFixture(dir, kind) {
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	for (const [name, body] of Object.entries(FILES)) {
		const target = path.join(dir, name);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, body);
	}
	if (kind === "buggy") {
		// Reversed argument order plus a missing divide, mirrored by a failing test.
		fs.writeFileSync(
			path.join(dir, "src/calc.js"),
			`export function add(a, b) { return a + b; }\nexport function subtract(a, b) { return b - a; }\nexport function divide(a, b) { return b / a; }\n`,
		);
		fs.appendFileSync(
			path.join(dir, "test/calc.test.js"),
			`test("subtract order", () => assert.equal(subtract(10, 4), 6));\ntest("divide", async () => { const m = await import("../src/calc.js"); assert.equal(m.divide(10, 2), 5); });\n`,
		);
	}
	const git = ["-c", "user.name=bench", "-c", "user.email=bench@local"];
	sh("git", ["init", "-q"], { cwd: dir });
	sh("git", ["add", "-A"], { cwd: dir });
	sh("git", [...git, "commit", "-qm", "init"], { cwd: dir });
	if (kind === "dirty") fs.appendFileSync(path.join(dir, "src/format.js"), "// scratch\n");
}

function analyze(sessionFile) {
	const lines = fs.readFileSync(sessionFile, "utf8").split("\n").filter(Boolean);
	const out = {
		toolCalls: 0,
		todoActions: [],
		digests: 0,
		reminders: 0,
		snapshots: 0,
		hasTodoTool: false,
		final: undefined,
	};
	for (const line of lines) {
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type === "custom" && entry.customType === "pi-better-todo-state") {
			out.snapshots += 1;
			out.final = entry.data?.tasks?.map((task) => task.status) ?? [];
		}
		if (entry.type === "custom_message" && entry.customType === "pi-better-todo-state-line") out.digests += 1;
		if (entry.type === "custom_message" && entry.customType === "pi-better-todo-reminder") out.reminders += 1;
		if (entry.type !== "message") continue;
		if (entry.message?.role === "system" && entry.message.sections?.tools) {
			out.hasTodoTool = /^- todo:/m.test(entry.message.sections.tools);
		}
		if (!Array.isArray(entry.message?.content)) continue;
		for (const block of entry.message.content) {
			if (block.type !== "toolCall") continue;
			out.toolCalls += 1;
			if (block.name === "todo") out.todoActions.push(block.arguments?.action ?? "?");
		}
	}
	return out;
}

function parseArgs(argv) {
	const args = { only: undefined, repeat: 1, strict: false, timeoutMs: 600_000 };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--only") args.only = argv[++i];
		else if (arg === "--repeat") args.repeat = Number(argv[++i] ?? 1);
		else if (arg === "--strict") args.strict = true;
		else if (arg === "--timeout") args.timeoutMs = Number(argv[++i] ?? args.timeoutMs) * 1000;
		else if (arg === "--help") {
			console.log("usage: npm run bench -- [--only <id>] [--repeat N] [--strict] [--timeout SEC]");
			process.exit(0);
		}
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));
const selected = args.only ? CASES.filter((item) => item.id === args.only) : CASES;
if (selected.length === 0) {
	console.error(`Unknown case. Known ids: ${CASES.map((item) => item.id).join(", ")}`);
	process.exit(2);
}

fs.mkdirSync(SESSION_DIR, { recursive: true });
const rows = [];

for (const item of selected) {
	for (let round = 1; round <= args.repeat; round += 1) {
		const id = args.repeat > 1 ? `${item.id}-${round}` : item.id;
		const dir = path.join(ROOT, id);
		buildFixture(dir, item.fixture);
		// A reused session id would continue the previous run's transcript.
		for (const name of fs.readdirSync(SESSION_DIR)) {
			if (name.endsWith(`_${id}.jsonl`)) fs.rmSync(path.join(SESSION_DIR, name), { force: true });
		}
		process.stdout.write(`▶ ${id} (${item.expect}) … `);
		const started = Date.now();
		try {
			sh(
				"pi",
				["-p", item.prompt, "-a", "--session-id", id, "--session-dir", SESSION_DIR],
				{ cwd: dir, timeout: args.timeoutMs },
			);
		} catch (error) {
			// A non-zero exit still leaves a session file worth reading.
		}
		const files = fs
			.readdirSync(SESSION_DIR)
			.filter((name) => name.endsWith(`_${id}.jsonl`))
			.sort();
		const file = files.at(-1);
		if (!file) {
			console.log("no session file");
			continue;
		}
		const result = analyze(path.join(SESSION_DIR, file));
		const triggered = result.todoActions.length > 0;
		const met = item.expect === "trigger" ? triggered : !triggered;
		rows.push({ id, expect: item.expect, met, triggered, seconds: Math.round((Date.now() - started) / 1000), ...result, why: item.why });
		console.log(`${triggered ? "triggered" : "no list"} · ${result.toolCalls} calls · ${Math.round((Date.now() - started) / 1000)}s`);
	}
}

console.log("");
console.log("id          expect   result  calls  todo                           digest  settle  final");
for (const row of rows) {
	const todo = row.todoActions.join(",") || "none";
	const final = row.final ? row.final.map((status) => ({ completed: "✓", in_progress: "◐", pending: "○", deleted: "✗" })[status] ?? "?").join("") : "-";
	console.log(
		`${row.id.padEnd(11)} ${row.expect.padEnd(8)} ${(row.met ? "PASS" : "MISS").padEnd(7)} ${String(row.toolCalls).padStart(5)}  ${todo.padEnd(28)}  ${String(row.digests).padStart(6)}  ${String(row.reminders).padStart(6)}  ${final}`,
	);
}

const expectTrigger = rows.filter((row) => row.expect === "trigger");
const expectSkip = rows.filter((row) => row.expect === "skip");
const hit = expectTrigger.filter((row) => row.triggered).length;
const falsePositives = expectSkip.filter((row) => row.triggered).length;
console.log("");
console.log(`trigger rate: ${hit}/${expectTrigger.length} of multi-step cases`);
console.log(`false positives: ${falsePositives}/${expectSkip.length} of skip cases`);
const missed = rows.filter((row) => !row.met);
if (missed.length > 0) {
	console.log(`missed: ${missed.map((row) => `${row.id} (${row.why})`).join(", ")}`);
	if (args.strict) process.exitCode = 1;
}
console.log(`sessions: ${SESSION_DIR}`);
