/** @fileoverview Follow Full's theme preference on this dashboard origin. */

const key = "phx:theme";

/**
 * Apply the selected mode and keep same-origin tabs in sync. A blocked
 * storage API only limits persistence, even during initial sign-in.
 * @param {(dark: boolean) => void} [onChange] Update theme-dependent content.
 * @return {void}
 */
export function bindTheme(onChange) {
	const system = window.matchMedia("(prefers-color-scheme: dark)");
	const controls = document.querySelectorAll(".themes button");
	/** @param {string|null|undefined} value Stored preference or system default. */
	function apply(value) {
		const root = document.documentElement;
		if (value === "dark" || value === "light") root.dataset.theme = value;
		else delete root.dataset.theme;
		for (const button of controls) {
			button.setAttribute(
				"aria-pressed",
				String(button.getAttribute("data-theme") === (root.dataset.theme ?? "system")),
			);
		}
		onChange?.(root.dataset.theme ? root.dataset.theme === "dark" : system.matches);
	}
	system.addEventListener("change", () => {
		if (!document.documentElement.dataset.theme) onChange?.(system.matches);
	});
	try {
		apply(localStorage.getItem(key));
	} catch {
		apply(null);
	}
	for (const button of controls) {
		button.addEventListener("click", () => {
			const mode = button.getAttribute("data-theme");
			apply(mode);
			try {
				if (mode === "system" || !mode) localStorage.removeItem(key);
				else localStorage.setItem(key, mode);
			} catch {
				// Private browsing can disable storage. Keep the current selection in memory.
			}
		});
	}
	window.addEventListener("storage", (event) => {
		if (event.key === key || event.key === null) apply(event.newValue);
	});
}
