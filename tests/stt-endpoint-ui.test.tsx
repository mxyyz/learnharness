import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";

const originalFetch = globalThis.fetch;

(globalThis as { React?: typeof React }).React = React;
const dom = parseHTML("<!doctype html><html><body></body></html>");
const { window, document } = dom;
Object.defineProperty(document, "oninput", { configurable: true, value: null });
Object.assign(globalThis, {
	window,
	document,
	Element: window.Element,
	HTMLElement: window.HTMLElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLSelectElement: window.HTMLSelectElement,
	HTMLButtonElement: window.HTMLButtonElement,
	Node: window.Node,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	MouseEvent: window.MouseEvent,
	KeyboardEvent: window.KeyboardEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
if (!window.matchMedia) {
	window.matchMedia = (() => ({ matches: false, media: "", onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
}
if (!globalThis.requestAnimationFrame) {
	globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0)) as unknown as typeof requestAnimationFrame;
}
if (!globalThis.cancelAnimationFrame) {
	globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as unknown as typeof cancelAnimationFrame;
}
// Controlled checkboxes: flip the value before the native click so React's
// onChange sees the new state (the knowledge-picker suite's discipline).
const nativeInputClick = window.HTMLInputElement.prototype.click;
window.HTMLInputElement.prototype.click = function (this: HTMLInputElement) {
	if (this.type === "checkbox") this.checked = !this.checked;
	return nativeInputClick.call(this);
};

const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { KeysSection } = await import("../components/settings/keys-section.tsx");
const { DICTATION_ENDPOINT_ROW } = await import("../components/dictation.tsx");

const mockBaseUrl = "http://localhost:8080";

/** Only the renderer is under test here. All responses are in-memory
 *  fixtures; the /api/stt/endpoint route tests independently cover the
 *  server's storage contract (tests/stt-endpoint.test.ts). */
const connectRequests: { body: unknown; ifMatch: string | null }[] = [];
let disconnectRequests = 0;
let testRequests = 0;
let testFailure: { status: number; message: string } | null = null;
let configured: { baseUrl: string; authMode: "keyless" | "apiKey"; keySource: "none" | "env" | "file" } | null = null;
let rejectSave: { status: number; error: string } | null = null;
async function fixtureFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
	const parsed = new URL(url, "http://localhost");
	if (parsed.pathname === "/api/stt/endpoint") {
		if (init?.method === "POST") {
			connectRequests.push({ body: JSON.parse(String(init.body)), ifMatch: new Headers(init.headers).get("if-match") });
			if (rejectSave) return Response.json({ error: rejectSave.error }, { status: rejectSave.status });
			configured = {
				baseUrl: (JSON.parse(String(init.body)) as { baseUrl: string }).baseUrl,
				authMode: (JSON.parse(String(init.body)) as { authMode: "keyless" | "apiKey" }).authMode,
				keySource: "none",
			};
			return Response.json({ ok: true }, { headers: { etag: '"fixture"' } });
		}
		if (init?.method === "DELETE") {
			disconnectRequests++;
			configured = null;
			return Response.json({ ok: true }, { headers: { etag: '"fixture"' } });
		}
		const authMode = configured?.authMode ?? "keyless";
		return Response.json({
			baseUrl: configured?.baseUrl ?? "",
			authMode,
			keySource: configured?.keySource ?? "none",
			keyPresent: configured?.authMode === "apiKey",
			keyReuseRequired: false,
		}, { headers: { etag: '"stt-fixture"' } });
	}
	if (parsed.pathname === "/api/stt/transcribe" && (init?.method ?? "GET") === "POST") {
		testRequests++;
		if (testFailure) return Response.json({ message: testFailure.message }, { status: testFailure.status });
		return Response.json({ text: "test-tone" });
	}
	if ((init?.method ?? "GET") !== "GET") return new Response(null, { status: 405 });
	if (parsed.pathname === "/api/keys") return Response.json({ keys: [], providers: [] });
	if (parsed.pathname === "/api/custom-provider") return Response.json({}, { headers: { etag: '"fixture"' } });
	if (parsed.pathname === "/api/stt/status") return Response.json(configured
		? { available: true, provider: "custom", reason: "dictation provider: custom (auto)", missing: null }
		: { available: false, provider: null, reason: "no dictation provider configured — add a Deepgram API key or a custom transcription endpoint in Settings → Providers → Dictation", missing: "deepgram-key" });
	if (parsed.pathname === "/api/settings") {
		return Response.json({ settings: { version: 1, dictation: { language: "en" } } });
	}
	return Response.json({});
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function byTestid<T extends HTMLElement = HTMLElement>(id: string): T {
	const el = host?.querySelector<T>(`[data-testid="${id}"]`);
	assert.ok(el, `missing [data-testid="${id}"]`);
	return el;
}

function typeField(element: HTMLInputElement, next: string) {
	element.focus?.();
	Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(element, next);
	element.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function selectField(element: HTMLSelectElement, next: string) {
	for (const option of Array.from(element.querySelectorAll("option"))) {
		option.selected = option.value === next;
	}
	element.dispatchEvent(new window.Event("change", { bubbles: true }));
}

async function waitFor(condition: () => boolean, description: string) {
	for (let i = 0; i < 100; i++) {
		if (condition()) return;
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
	}
	assert.ok(condition(), description);
}

afterEach(async () => {
	try {
		if (root) await act(async () => root!.unmount());
	} finally {
		host?.remove();
		root = null;
		host = null;
		globalThis.fetch = originalFetch;
	}
});

async function mountKeysSection(initialRow?: string) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	globalThis.fetch = fixtureFetch;
	await act(async () => {
		root!.render(
			<InteractionLayersProvider>
				<KeysSection initialRow={initialRow} />
			</InteractionLayersProvider>,
		);
	});
	await waitFor(() => Boolean(host?.querySelector('[data-testid="add-provider"]')), "provider list loaded");
}

test("the endpoint editor hides the key input in Keyless and reveals it only in API key mode", async () => {
	await mountKeysSection();
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-add").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-editor"]')), "editor opened");
	assert.equal(host!.querySelector('[data-testid="dictation-endpoint-key-input"]'), null, "keyless hides the key input");
	await act(async () => { selectField(byTestid<HTMLSelectElement>("dictation-endpoint-auth-mode"), "apiKey"); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-key-input"]')), "key input revealed");
	assert.equal(byTestid<HTMLInputElement>("dictation-endpoint-key-input").getAttribute("type"), "password");
	await act(async () => { selectField(byTestid<HTMLSelectElement>("dictation-endpoint-auth-mode"), "keyless"); });
	assert.equal(host!.querySelector('[data-testid="dictation-endpoint-key-input"]'), null, "back to keyless hides the key input");
});

test("a keyless save POSTs the composed config once, with the etag guard, and folds on success", async () => {
	configured = null;
	connectRequests.length = 0;
	await mountKeysSection();
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-add").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-editor"]')), "editor opened");
	await act(async () => { typeField(byTestid<HTMLInputElement>("dictation-endpoint-baseurl-input"), mockBaseUrl); });
	await waitFor(() => !byTestid<HTMLButtonElement>("dictation-endpoint-save").disabled, "keyless needs only a base URL");
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-save").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-row-btn"]')) && !host?.querySelector('[data-testid="dictation-endpoint-editor"]'), "save folds the editor");
	assert.deepEqual(connectRequests, [{ body: { baseUrl: mockBaseUrl, authMode: "keyless", reuseKey: false }, ifMatch: '"stt-fixture"' }]);
});

test("a server rejection lands inline and folds nothing", async () => {
	configured = null;
	connectRequests.length = 0;
	rejectSave = { status: 400, error: "Base URL must be http(s), with no credentials, query or fragment." };
	try {
		await mountKeysSection();
		await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-add").click(); });
		await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-editor"]')), "editor opened");
		await act(async () => { typeField(byTestid<HTMLInputElement>("dictation-endpoint-baseurl-input"), "ftp://nope"); });
		await waitFor(() => !byTestid<HTMLButtonElement>("dictation-endpoint-save").disabled, "a draft enables Connect (the server validates)");
		await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-save").click(); });
		await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-error"]')), "the error renders");
		assert.match(byTestid("dictation-endpoint-error").textContent!, /Base URL must be http\(s\)/);
		assert.ok(host!.querySelector('[data-testid="dictation-endpoint-editor"]'), "the editor stays open — the error is the way out");
	} finally {
		rejectSave = null;
	}
});

test("a URL change with a stored key requires re-consent before Connect; the reuse checkbox releases it", async () => {
	configured = { baseUrl: mockBaseUrl, authMode: "apiKey", keySource: "file" };
	connectRequests.length = 0;
	await mountKeysSection();
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-row-btn").click(); });
	await waitFor(() => !byTestid<HTMLButtonElement>("dictation-endpoint-save").disabled, "the effective key keeps Connect open for the same URL");
	await act(async () => { typeField(byTestid<HTMLInputElement>("dictation-endpoint-baseurl-input"), "http://localhost:9090"); });
	assert.equal(byTestid<HTMLButtonElement>("dictation-endpoint-save").disabled, true, "a changed URL locks Connect without consent");
	assert.ok(host!.querySelector('[data-testid="dictation-endpoint-reuse-key"]'), "the re-consent checkbox appears");
	await act(async () => {
		const box = byTestid<HTMLInputElement>("dictation-endpoint-reuse-key");
		box.click();
	});
	await waitFor(() => !byTestid<HTMLButtonElement>("dictation-endpoint-save").disabled, "explicit consent releases Connect");
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-save").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-row-btn"]')) && !host?.querySelector('[data-testid="dictation-endpoint-editor"]'), "save folds the editor");
	assert.equal(connectRequests.length, 1);
	assert.deepEqual((connectRequests[0]!.body as { reuseKey: boolean }).reuseKey, true, "the consent rides the POST");
});

test("an env-owned key disables the paste box, shows the note, and never sends a key", async () => {
	configured = { baseUrl: mockBaseUrl, authMode: "apiKey", keySource: "env" };
	connectRequests.length = 0;
	await mountKeysSection();
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-row-btn").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-env-owned"]')), "the env-owned note appears");
	assert.equal(byTestid<HTMLInputElement>("dictation-endpoint-key-input").disabled, true, "the paste box is inert");
	assert.equal(byTestid<HTMLInputElement>("dictation-endpoint-key-input").value, "", "env-owned keys clear the draft");
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-save").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-row-btn"]')) && !host?.querySelector('[data-testid="dictation-endpoint-editor"]'), "save folds the editor");
	const body = connectRequests[0]!.body as Record<string, unknown>;
	assert.equal("key" in body, false, "the env-owned key never rides the POST");
});

test("disconnect fires DELETE with the etag and folds the editor", async () => {
	configured = { baseUrl: mockBaseUrl, authMode: "keyless", keySource: "none" };
	disconnectRequests = 0;
	await mountKeysSection();
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-row-btn").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-delete"]')), "Disconnect is offered for a stored endpoint");
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-delete").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-row-btn"]')) === false && !host?.querySelector('[data-testid="dictation-endpoint-editor"]'), "the status row and editor fold");
	assert.equal(disconnectRequests, 1);
});

test("the test button exists only for a saved endpoint and sends a silent WAV to the same proxy", async () => {
	configured = null;
	testRequests = 0;
	await mountKeysSection();
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-add").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-editor"]')), "editor opened");
	assert.equal(host!.querySelector('[data-testid="dictation-endpoint-test"]'), null, "nothing saved — nothing to test");
	// Connect first, reopen the editor, then test the saved endpoint.
	await act(async () => { typeField(byTestid<HTMLInputElement>("dictation-endpoint-baseurl-input"), mockBaseUrl); });
	await waitFor(() => !byTestid<HTMLButtonElement>("dictation-endpoint-save").disabled, "draft enables Connect");
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-save").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-row-btn"]')) && !host?.querySelector('[data-testid="dictation-endpoint-editor"]'), "save folds the editor");
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-row-btn").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-test"]')), "the test button appears for the saved endpoint");
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-test").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-test-outcome"]')), "the outcome renders");
	assert.match(byTestid("dictation-endpoint-test-outcome").textContent!, /Transcription test succeeded/);
	assert.equal(testRequests, 1);
});

test("a failed test surfaces the endpoint's own error verbatim", async () => {
	configured = { baseUrl: mockBaseUrl, authMode: "keyless", keySource: "none" };
	testRequests = 0;
	testFailure = { status: 404, message: "The transcription endpoint failed (404): {\"error\":{\"message\":\"no such route\"}}" };
	try {
		await mountKeysSection();
		await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-row-btn").click(); });
		await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-test"]')), "the test button appears");
		await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-test").click(); });
		await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-test-outcome"]')), "the outcome renders");
		const outcome = byTestid("dictation-endpoint-test-outcome");
		assert.match(outcome.textContent!, /\(404\)/);
		assert.match(outcome.textContent!, /no such route/);
		assert.equal(outcome.getAttribute("role"), "alert", "a failed test is announced");
	} finally {
		testFailure = null;
	}
});

test("unsaved draft edits disable the test and explain why", async () => {
	configured = { baseUrl: mockBaseUrl, authMode: "keyless", keySource: "none" };
	testRequests = 0;
	await mountKeysSection();
	await act(async () => { byTestid<HTMLButtonElement>("dictation-endpoint-row-btn").click(); });
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-test"]')), "the test button appears");
	assert.equal(byTestid<HTMLButtonElement>("dictation-endpoint-test").disabled, false);
	await act(async () => { typeField(byTestid<HTMLInputElement>("dictation-endpoint-baseurl-input"), "http://localhost:9090"); });
	assert.equal(byTestid<HTMLButtonElement>("dictation-endpoint-test").disabled, true, "an edited draft cannot be tested");
	assert.match(byTestid("dictation-endpoint-test-hint").textContent!, /Save changes to test them/);
	// Restoring the draft re-enables the test.
	await act(async () => { typeField(byTestid<HTMLInputElement>("dictation-endpoint-baseurl-input"), mockBaseUrl); });
	assert.equal(byTestid<HTMLButtonElement>("dictation-endpoint-test").disabled, false);
	assert.equal(host!.querySelector('[data-testid="dictation-endpoint-test-hint"]'), null, "the hint leaves with the divergence");
});

test("the deep-link row id opens the editor even while nothing is configured", async () => {	configured = null;
	await mountKeysSection(DICTATION_ENDPOINT_ROW);
	await waitFor(() => Boolean(host?.querySelector('[data-testid="dictation-endpoint-editor"]')), "the editor unfolded on arrival");
	assert.ok(byTestid<HTMLInputElement>("dictation-endpoint-baseurl-input"), "the base URL field is ready");
});
