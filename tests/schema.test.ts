/**
 * Guard against the pi 1.5 schema switch.
 *
 * pi validates tool arguments with `@earendil-works/pi-schema`, not TypeBox. This
 * test compiles the real `TodoParamsSchema` with pi's own `compile({coerce:true})`
 * and asserts that realistic calls pass, that loose types are coerced, and that
 * bad input fails with a readable message. It skips (rather than fails) when the
 * package is not installed in the test environment.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { TodoParamsSchema } from "../src/types.ts";

type ParseResult = { ok: boolean; value?: unknown; errors?: { path: string; message: string }[] };

async function loadCompiler(): Promise<((schema: unknown) => { parse(value: unknown): ParseResult }) | undefined> {
	try {
		const mod = (await import("@earendil-works/pi-schema")) as {
			compile: (schema: unknown, options: { coerce: true }) => { parse(value: unknown): ParseResult };
		};
		return (schema) => mod.compile(schema, { coerce: true });
	} catch {
		return undefined;
	}
}

const compiler = await loadCompiler();

test("pi-schema accepts the todo parameters", async (t) => {
	if (!compiler) {
		t.skip("@earendil-works/pi-schema is not installed");
		return;
	}
	const validate = compiler(TodoParamsSchema);

	assert.equal(validate.parse({ action: "create", subject: "x" }).ok, true);
	assert.equal(
		validate.parse({ action: "create", tasks: [{ subject: "a" }, { subject: "b", blockedBy: [1] }] }).ok,
		true,
	);
	assert.equal(validate.parse({ action: "update", id: 3, status: "completed" }).ok, true);
	assert.equal(validate.parse({ action: "list" }).ok, true);
	assert.equal(validate.parse({ action: "clear" }).ok, true);
});

test("pi-schema coerces loose argument types", async (t) => {
	if (!compiler) {
		t.skip("@earendil-works/pi-schema is not installed");
		return;
	}
	const validate = compiler(TodoParamsSchema);

	const numericId = validate.parse({ action: "get", id: "3" });
	assert.equal(numericId.ok, true);
	assert.equal((numericId.value as { id: number }).id, 3);

	const numericArray = validate.parse({ action: "update", id: 2, addBlockedBy: ["1", "2"] });
	assert.equal(numericArray.ok, true);
	assert.deepEqual((numericArray.value as { addBlockedBy: number[] }).addBlockedBy, [1, 2]);
});

test("pi-schema rejects bad arguments with a readable message", async (t) => {
	if (!compiler) {
		t.skip("@earendil-works/pi-schema is not installed");
		return;
	}
	const validate = compiler(TodoParamsSchema);

	const badAction = validate.parse({ action: "nope" });
	assert.equal(badAction.ok, false);
	assert.match(badAction.errors?.[0]?.message ?? "", /expected one of/);

	const badStatus = validate.parse({ action: "update", id: 1, status: "done" });
	assert.equal(badStatus.ok, false);

	const missingAction = validate.parse({});
	assert.equal(missingAction.ok, false);
	assert.equal(missingAction.errors?.[0]?.message, "missing");
});
