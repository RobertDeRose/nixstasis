/** @fileoverview Copy only the signed-in user's Microsoft Graph profile to Lite. */
import { execFileSync } from "node:child_process";
import { emailPattern, uuid } from "../src/constants.ts";
import { validAvatar, validLabel } from "../src/operator.ts";

/**
 * Builds a parameterized D1 update from Graph responses for a single identity.
 * @param {string} email Expected lowercase Lite email.
 * @param {(path: string) => Promise<Response>} get Authenticated Graph request.
 * @return {Promise<{sql: string, params: string[]}>} Only display fields leave the machine.
 * @throws {Error} A mismatch or failed download must preserve the saved profile.
 */
export async function profileQuery(email, get) {
	const me = await get("/me?$select=displayName,mail");
	if (!me.ok) throw new Error("Graph account lookup failed (" + me.status + ").");
	const account = await me.json();
	if (typeof account?.mail !== "string" || account.mail.toLowerCase() !== email)
		throw new Error("Graph mail does not match the specified Lite email.");
	if (!validLabel(account.displayName, 128) || account.displayName.includes("@"))
		throw new Error("Expected a Microsoft Graph display name.");

	const photo = await get("/me/photos/48x48/$value");
	let jpeg = "";
	if (photo.status === 404) {
		// A removed photo should also disappear from Lite on the next sync.
		if ((await photo.json())?.error?.code !== "ImageNotFound")
			throw new Error("Graph could not find the photo endpoint.");
	} else {
		if (!photo.ok || photo.headers.get("content-type")?.split(";")[0] !== "image/jpeg")
			throw new Error("Graph photo request failed (" + photo.status + ").");
		jpeg = Buffer.from(await photo.arrayBuffer()).toString("base64");
		if (!validAvatar(jpeg)) throw new Error("Expected a small JPEG profile photo.");
	}

	return {
		sql: `INSERT INTO operator_profiles (email, display_name, avatar_jpeg) VALUES (?, ?, nullif(?, ''))
			ON CONFLICT(email) DO UPDATE SET display_name=excluded.display_name, avatar_jpeg=excluded.avatar_jpeg`,
		params: [email, account.displayName.trim(), jpeg],
	};
}

/**
 * Uses the local Azure CLI login only against Microsoft's fixed Graph origin.
 * @param {string} tenant Home tenant UUID.
 * @return {(path: string) => Promise<Response>} Short-lived Graph reader.
 */
function graphReader(tenant) {
	const token = execFileSync(
		"az",
		[
			"account",
			"get-access-token",
			"--tenant",
			tenant,
			"--resource-type",
			"ms-graph",
			"--query",
			"accessToken",
			"--output",
			"tsv",
		],
		{ encoding: "utf8", timeout: 30000 },
	).trim();
	return (path) =>
		fetch("https://graph.microsoft.com/v1.0" + path, {
			headers: { Authorization: "Bearer " + token },
			redirect: "error",
			signal: AbortSignal.timeout(15000),
		});
}

/**
 * Writes the profile using the project cf CLI in process so the photo never
 * appears in shell arguments or a temporary SQL file.
 * @param {string[]} args Database, expected Lite email and home tenant or --remove.
 */
async function sync(args) {
	const [database, address, tenant] = args;
	if (
		args.length !== 3 ||
		!uuid.test(database) ||
		!emailPattern.test(address) ||
		(tenant !== "--remove" && !uuid.test(tenant))
	)
		throw new Error(
			"Usage: node scripts/sync-profile.mjs DATABASE_UUID EMAIL TENANT_UUID|--remove",
		);
	const email = address.toLowerCase();
	const query =
		tenant === "--remove"
			? { sql: "DELETE FROM operator_profiles WHERE email = ?", params: [email] }
			: await profileQuery(email, graphReader(tenant));
	const { runMain } = await import("cf");
	await runMain(["d1", "query", database, "--body", JSON.stringify(query)]);
}

if (import.meta.main) {
	try {
		await sync(process.argv.slice(2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
