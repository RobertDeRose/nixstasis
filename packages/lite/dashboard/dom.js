/** @fileoverview Shared dashboard text and element updates. */

/**
 * @template {HTMLElement} [T=HTMLElement]
 * @param {ParentNode} root Page or device container.
 * @param {string} selector Required element in the template.
 * @param {(new () => T)=} type Expected element class for specialized controls.
 * @return {T} Matching element.
 */
export function child(root, selector, type) {
	const node = root.querySelector(selector);
	if (!(node instanceof (type ?? HTMLElement)))
		throw new Error("Missing dashboard element " + selector);
	return /** @type {T} */ (node);
}

/**
 * @template {HTMLElement} [T=HTMLElement]
 * @param {string} id ID from the dashboard markup.
 * @param {(new () => T)=} type Expected element class for specialized controls.
 * @return {T} Required element.
 */
export function el(id, type) {
	return child(document, "#" + id, type);
}

/**
 * Sets plain text while preserving unchanged text nodes across polls.
 * @param {Element} node Text container.
 * @param {string} value Plain text.
 */
export function text(node, value) {
	if (node.textContent !== value) node.textContent = value;
}

/**
 * Titles the browser tab, followed by the deployment's brand name from the page's own markup.
 * @param {string} value Page or device.
 */
export function pageTitle(value) {
	document.title =
		value + " · " + child(document, "meta[name=application-name]", HTMLMetaElement).content;
}

/**
 * @param {string} id Optional message container.
 * @param {string=} value Plain text, empty to hide.
 */
export function message(id, value = "") {
	const node = el(id);
	text(node, value);
	node.hidden = !value;
}

/**
 * Updates the persistent status region without hiding it between announcements.
 * @param {string} value Plain text to announce.
 */
export function announce(value) {
	el("live").textContent = value;
}
