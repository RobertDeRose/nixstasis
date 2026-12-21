/** Applies the saved palette before CSS paints, even on a slow module load. */
try {
	const mode = localStorage.getItem("phx:theme");
	if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;
} catch {
	// Storage may be blocked. CSS already follows the system preference.
}
