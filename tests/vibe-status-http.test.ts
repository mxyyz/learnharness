/**
 * The Vibe status endpoint (task 7.1): the same-origin intent gate and the
 * probe protocol, twinned beside claude-code's status HTTP suite. The
 * request's provenance (origin, sec-fetch-site, intent header) decides
 * whether the CLI is ever probed; a disabled opt-in never probes either.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { vibeInstallationResponse as respond } from "../src/server/vibe.ts";
import { VIBE_MINIMUM_VERSION } from "../src/core/contracts/vibe.ts";

const vibeInstallationResponse: typeof respond = (request, inspect) => respond(request, inspect, () => true);

function request(headers: Record<string, string> = {}) {
	return new Request("http://localhost:3000/api/vibe", { headers: { "x-learnharness-vibe": "1", ...headers } });
}
const status = { state: "not-found" as const, version: null, minimumVersion: VIBE_MINIMUM_VERSION };

for (const headers of [
	{ origin: "https://attacker.invalid" },
	{ "sec-fetch-site": "cross-site" },
	{ origin: "http://localhost:3000", "sec-fetch-site": "cross-site" },
	{ origin: "null" },
	{ "x-learnharness-vibe": "" },
] as Record<string, string>[]) test(`unsafe status request ${JSON.stringify(headers)} never invokes the probe`, async () => {
	let probes = 0;
	const response = await vibeInstallationResponse(request(headers), async () => { probes++; return status; });
	assert.equal(response.status, 403); assert.equal(probes, 0);
	assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("disabled opt-in never starts even a version probe", async () => {
	let probes = 0;
	const response = await respond(request(), async () => { probes++; return status; }, () => false);
	assert.equal(response.status, 403); assert.equal(probes, 0);
});

test("ordinary image/subresource GET without intent header cannot start a probe", async () => {
	const response = await vibeInstallationResponse(new Request("http://localhost:3000/api/vibe"), async () => assert.fail("must not probe"));
	assert.equal(response.status, 403);
});

test("non-GET methods never start a probe", async () => {
	const response = await vibeInstallationResponse(new Request("http://localhost:3000/api/vibe", { method: "POST", headers: { "x-learnharness-vibe": "1" } }), async () => assert.fail("must not probe"));
	assert.equal(response.status, 403);
});

for (const headers of [{}, { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" }] as Record<string, string>[]) test(`legitimate Providers GET ${JSON.stringify(headers)} is supported`, async () => {
	let probes = 0;
	const response = await vibeInstallationResponse(request(headers), async () => { probes++; return status; });
	assert.equal(response.status, 200); assert.equal(probes, 1);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.deepEqual(await response.json(), status);
});

test("the probe result carries the reported version and the pinned minimum", async () => {
	const response = await vibeInstallationResponse(request(), async () => ({ state: "meets-minimum" as const, version: "3.2.3", minimumVersion: VIBE_MINIMUM_VERSION }));
	assert.deepEqual(await response.json(), { state: "meets-minimum", version: "3.2.3", minimumVersion: "3.2.3" });
});

test("a forged forwarded origin cannot authorize a foreign Origin header", async () => {
	const response = await vibeInstallationResponse(request({ origin: "https://attacker.invalid", "x-forwarded-host": "attacker.invalid", "x-forwarded-proto": "https" }), async () => assert.fail("must not probe"));
	assert.equal(response.status, 403);
});
