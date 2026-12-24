/** @fileoverview Optional, in-memory Microsoft Graph photo for the current Lite session. */

import { validAvatar, validLabel } from "../src/operator.ts";

/** @import {Profile} from "../src/operator.ts" */
/** @import {AuthenticationResult} from "@azure/msal-browser" */
/** @typedef {{name: string|null, jpeg?: string}} DirectoryProfile */

/**
 * Reads only the delegated account. A second Microsoft account in the same
 * browser must never supply the current operator's name or image.
 * @param {string} tenantId Configured directory.
 * @param {string} email Verified Access email.
 * @param {Pick<AuthenticationResult, "accessToken" | "tenantId">} result Microsoft response.
 * @return {Promise<DirectoryProfile|null>} Display fields, without credentials.
 */
export async function readPhoto(tenantId, email, result) {
	if (result.tenantId !== tenantId || !result.accessToken) return null;
	const options = /** @type {const} */ ({
		headers: { Authorization: "Bearer " + result.accessToken },
		cache: "no-store",
		credentials: "omit",
		referrerPolicy: "no-referrer",
		redirect: "error",
		signal: AbortSignal.timeout(10000),
	});
	const me = "https://graph.microsoft.com/v1.0/me";
	const response = await fetch(me + "?$select=mail,userPrincipalName,displayName", options);
	if (!response.ok) return null;
	const account = await response.json();
	const address = account?.mail || account?.userPrincipalName;
	if (typeof address !== "string" || address.toLowerCase() !== email) return null;
	const name =
		validLabel(account.displayName, 128) && !account.displayName.includes("@")
			? account.displayName.trim()
			: null;
	const photo = await fetch(me + "/photos/48x48/$value", options);
	if (!photo.ok || photo.headers.get("content-type")?.split(";")[0] !== "image/jpeg")
		return { name };
	const bytes = new Uint8Array(await photo.arrayBuffer());
	if (bytes.length > 12288) return { name };
	const jpeg = btoa(String.fromCharCode(...bytes));
	return validAvatar(jpeg) ? { name, jpeg } : { name };
}

/**
 * Tries SSO without interrupting the dashboard. Only a direct user gesture
 * can open a popup when Microsoft cannot complete silent sign-in.
 * Keeps the saved photo unless Graph supplies a valid replacement for the same account.
 * @param {Profile} profile Current verified Lite profile, updated in memory only.
 * @param {HTMLButtonElement} button Optional interactive retry.
 * @param {() => boolean} current Whether this profile is still active.
 * @param {() => void} display Redraw after applying a matching Graph result.
 * @return {Promise<void>} Resolves after silent sign-in or setup of the interactive retry.
 */
export async function loadPhoto(profile, button, current, display) {
	const { entraPhotos: directory, email } = profile;
	if (!directory) return;
	try {
		const { PublicClientApplication, ProtocolMode } = await import("@azure/msal-browser");
		if (!current()) return;
		const app = new PublicClientApplication({
			auth: {
				clientId: directory.clientId,
				authority: "https://login.microsoftonline.com/" + directory.tenantId,
				redirectUri: location.origin + "/photo/",
				// Photos need only the current session, so omit offline_access.
				OIDCOptions: { defaultScopes: ["openid", "profile"] },
			},
			system: { protocolMode: ProtocolMode.OIDC },
			cache: { cacheLocation: "memoryStorage" },
		});
		await app.initialize();
		const request = { scopes: ["https://graph.microsoft.com/User.Read"], loginHint: email };
		/** @param {boolean=} interactive Allow a popup after a user gesture. */
		const attempt = async (interactive = false) => {
			if (!current()) return;
			button.hidden = true;
			let result;
			try {
				result = await (interactive ? app.acquireTokenPopup(request) : app.ssoSilent(request));
			} catch {
				if (current() && !profile.avatarJpeg) {
					button.hidden = false;
					button.onclick = () => void attempt(true);
				}
				return;
			}
			if (!current()) return;
			const photo = await readPhoto(directory.tenantId, email, result).catch(() => null);
			// A JPEG header alone cannot tell us whether the browser can display the image.
			if (photo?.jpeg) {
				const image = new Image();
				image.src = "data:image/jpeg;base64," + photo.jpeg;
				try {
					await image.decode();
				} catch {
					delete photo.jpeg;
				}
			}
			if (current()) {
				button.onclick = null;
				if (photo) {
					profile.fullName ??= photo.name;
					if (photo.jpeg) profile.avatarJpeg = photo.jpeg;
					display();
				}
			}
		};
		await attempt();
	} catch {
		// Keep the saved photo or initials if Microsoft sign-in cannot initialize.
	}
}
