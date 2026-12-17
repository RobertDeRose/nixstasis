/** @fileoverview Import-free public key validation for the browser and Worker. */

/**
 * Accepts a single RFC 4253 Ed25519 key without options or comments.
 * The final length byte shares a base64 sextet with the first key byte.
 *
 * @return The canonical OpenSSH line, or null for invalid input.
 */
export function publicKey(input: unknown): string | null {
	return typeof input === "string" &&
		input.length === 80 &&
		/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42}$/.test(input)
		? input
		: null;
}
