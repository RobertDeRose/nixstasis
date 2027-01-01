import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		name: "nixstasis-lite",
		compatibilityDate: "2026-12-08",
		compatibilityFlags: ["global_fetch_strictly_public"],
		entrypoint,
		workersDev: false,
		previewUrls: false,
		assets: { runWorkerFirst: ["/api/*"] },
		triggers: [triggers.scheduled({ schedule: "* * * * *" })],
		env: {
			DB: bindings.d1(
				mode === "development"
					? { id: "00000000-0000-4000-8000-000000000002" }
					: { name: "nixstasis-lite" },
			),
			ENROLL: bindings.rateLimit({ namespace: "1001", simple: { limit: 120, period: 60 } }),
			// Start of the session name that operators see when they sign in. Cleanup finds sessions by this
			// name, so retire every session before changing it. Lowercase letters, digits and hyphens, ending in -.
			// Hostnames start with web-, ssh- or term-, so the prefix cannot be one of these or the end of one.
			LEASE_PREFIX: bindings.text<string>("nixstasis-lite-"),
			// Map approved device UUIDs to relative web UI paths rooted at /.
			WEB_PATHS: bindings.json<Record<string, string>>({}),
			// Optional display labels for Lite scopes without directory group names.
			SCOPE_NAMES: bindings.json<Record<string, string>>({}),
			// Optional public identifiers for delegated Microsoft Graph photos.
			ENTRA_PHOTOS: bindings.json({ tenantId: "", clientId: "" }),
			ACCESS_TEAM: bindings.secret(),
			ACCESS_AUD: bindings.secret(),
			OPERATORS: bindings.secret(),
			// Map exact, signed OIDC group IDs to Lite scopes. Empty by default.
			OPERATOR_GROUPS: bindings.json<Record<string, string>>({}),
			TUNNEL_ZONE: bindings.secret(),
			TUNNEL_SEED: bindings.secret(),
			CF_ACCOUNT_ID: bindings.secret(),
			CF_ZONE_ID: bindings.secret(),
			CF_IDP_ID: bindings.secret(),
			CF_API_TOKEN: bindings.secret(),
		},
		// One object per device holds its outbound connection. The free plan allows only SQLite classes.
		exports: { DeviceSocket: exports.durableObject({ storage: "sqlite" }) },
	},
}));
