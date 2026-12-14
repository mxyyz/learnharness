import { initAuthEnv } from "./keys.ts";
import { refreshVibeInstallation, vibeEnabled } from "./vibe-config.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

/** The Settings status seam: initialize provenance before any child env is copied. */
export async function vibeInstallationStatus() {
	initAuthEnv();
	return refreshVibeInstallation();
}

/** Same-origin browser intent, not user authentication. No CORS grants.
 * A public/shared server still requires its own access-control boundary. */
export async function vibeInstallationResponse(
	request: Request,
	inspect = vibeInstallationStatus,
	enabled = vibeEnabled,
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET" || !origin
		|| request.headers.get("x-learnharness-vibe") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "Vibe checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	if (!enabled()) return Response.json({ error: "Vibe is disabled." }, { status: 403, headers });
	return Response.json(await inspect(), { headers });
}
