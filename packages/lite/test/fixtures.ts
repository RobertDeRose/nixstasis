import { env } from "cloudflare:workers";
import {
	applyD1Migrations,
	createExecutionContext,
	waitOnExecutionContext,
	reset,
	type D1Migration,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import { generateKeyPair, SignJWT } from "jose";
import { runInput } from "../dashboard/state.js";
import worker from "../src/index.ts";
import type { Snapshot } from "../src/operator.ts";
import { hash } from "../src/common.ts";
import { accessReady } from "../src/access.ts";
import { provision } from "../src/broker.ts";

const background: Promise<unknown>[] = [];
// Unlike the context's method, the imported waitUntil is not tracked by the test runner.
vi.mock("cloudflare:workers", async (orig) => ({
	...(await orig<typeof import("cloudflare:workers")>()),
	waitUntil: (promise: Promise<unknown>) => void background.push(promise),
}));
vi.mock("../src/access.ts", async (orig) => ({
	...(await orig<typeof import("../src/access.ts")>()),
	accessReady: vi.fn(),
}));
// Spares would replace the provisioning that most tests observe.
vi.mock("../src/spares.ts", () => ({ prepare: vi.fn() }));
vi.mock("../src/broker.ts", () => ({ provision: vi.fn(), retire: vi.fn() }));
vi.mock("jose", async (orig) => {
	const actual = await orig<typeof import("jose")>();
	return { ...actual, createRemoteJWKSet: () => async () => keys.publicKey };
});

const keys = await generateKeyPair("RS256");
const audience = "c".repeat(64);
const origin = "https://console.example.com";
const api = "/api/operator/devices";
const registration = "/api/v1/devices/register";
const admin = "enroll@example.com";
const support = "support@example.com";
const other = "elsewhere@example.com";
const token = "a".repeat(43),
	replacement = "b".repeat(43);
const payload = {
	mac_address: "10:22:33:44:55:66",
	product_name: "atom-102233445566",
	registration_token: token,
	replacement_token: replacement,
};
const runtime = "Bearer " + replacement;
const present = { capabilities: ["cloudflare-web-v1"], connection_status: { active: false } };

let config: Env;
async function signed(
	email: string,
	aud = audience,
	subject = "sub-" + email,
	claims: Record<string, unknown> = {},
) {
	return new SignJWT({ ...claims, email })
		.setSubject(subject)
		.setIssuer("https://testing.cloudflareaccess.com")
		.setExpirationTime(typeof claims.exp === "number" ? claims.exp : "1h")
		.setProtectedHeader({ alg: "RS256" })
		.setAudience(aud)
		.sign(keys.privateKey);
}
async function call(path: string, data?: unknown, as?: string, override?: Record<string, string>) {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		origin,
		"X-Lite-Action": "1",
	};
	if (as?.startsWith("Bearer ")) headers.authorization = as;
	else if (as) headers["Cf-Access-Jwt-Assertion"] = await signed(as);
	const req = new Request(origin + path, {
		method: data ? "POST" : "GET",
		body: JSON.stringify(data),
		headers: { ...headers, ...override },
	});
	const ctx = createExecutionContext();
	const res = await worker.fetch(req, config, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}
async function snapshot(email: string) {
	const res = await call(api, undefined, email);
	expect(res.status).toBe(200);
	return (await res.json<{ data: Snapshot }>()).data;
}
async function devices(email: string) {
	return (await snapshot(email)).devices;
}
async function confirmation(email: string, action: string) {
	const model = await snapshot(email);
	return runInput(model, model.devices[0], action);
}
async function enroll() {
	const res = await call(registration, payload);
	expect(res.status).toBe(201);
	const {
		data: { id },
	} = await res.json<{ data: { id: string } }>();
	const path = api + "/" + id;
	const code = (await hash(token)).slice(0, 12);
	expect(code).toBe("66d34fba71f8");
	expect((await call(path + "/approve", { code, scope: "lab" }, admin)).status).toBe(200);
	expect((await call(registration, payload)).status).toBe(201);
	const beat = "/api/v1/devices/" + id + "/heartbeat";
	expect((await call(beat, present, runtime)).status).toBe(200);
	return { id, path, beat };
}

// A push that outlives its test would reach into the next one.
afterEach(async () => {
	await Promise.all(background.splice(0));
});

beforeEach(async () => {
	await reset();
	config = {
		...env,
		DB: env.DB,
		WEB_PATHS: {},
		ENROLL: env.ENROLL,
		ENTRA_PHOTOS: { tenantId: "", clientId: "" },
		ACCESS_TEAM: "testing",
		ACCESS_AUD: audience,
		OPERATORS: JSON.stringify({
			[admin]: { scope: "lab", admin: true },
			[support]: { scope: "lab" },
			[other]: { scope: "store" },
		}),
		TUNNEL_ZONE: "example.com",
		TUNNEL_SEED: "e".repeat(64),
		CF_ACCOUNT_ID: "f".repeat(32),
	};
	vi.resetAllMocks();
	vi.mocked(accessReady).mockResolvedValue(true);
	vi.mocked(provision).mockImplementation(async (_env, _lease, _secret, save) => {
		await save({ tunnel_id: "example" });
		return { tunnel_id: "caeb84af-8421-4983-8464-ec43e5528d73", aud: "a".repeat(64) };
	});
	const { TEST_MIGRATIONS } = env as Env & { TEST_MIGRATIONS: D1Migration[] };
	await applyD1Migrations(config.DB, TEST_MIGRATIONS);
});

const quick = { action: "pulse", revision: "Q".repeat(26) };
const identifying = {
	...present,
	capabilities: ["cloudflare-web-v1", "actions-v1"],
	actions: {
		revision: quick.revision,
		items: [{ id: quick.action, label: "Flash LEDs", type: "quick" }],
	},
	label: "AP-4821",
	host: "apollo-4821.local",
};
// Real SSH wire layout, deterministic public bytes and no corresponding private keys.
const edKey = (byte: number) =>
	"ssh-ed25519 " + btoa("\0\0\0\x0bssh-ed25519\0\0\0\x20" + String.fromCharCode(byte).repeat(32));
const host = edKey(1);
const ephemeral = edKey(2);
const sshReport = {
	...present,
	capabilities: [...present.capabilities, "cloudflare-ssh-v1"],
	ssh_host_key: host,
};
const sshOperator = "tech@example.com";

async function sshFixture() {
	const unit = await enroll();
	config.OPERATORS = JSON.stringify({
		...JSON.parse(config.OPERATORS),
		[sshOperator]: { scope: "lab", ssh: true },
	});
	expect((await call(unit.beat, sshReport, runtime)).status).toBe(200);
	const fingerprint = (await devices(admin))[0].ssh?.fingerprint;
	return { ...unit, fingerprint };
}

export {
	confirmation,
	config,
	signed,
	call,
	devices,
	enroll,
	api,
	origin,
	registration,
	admin,
	support,
	other,
	token,
	replacement,
	payload,
	runtime,
	present,
	identifying,
	quick,
	audience,
	edKey,
	host,
	ephemeral,
	sshReport,
	sshOperator,
	sshFixture,
};
