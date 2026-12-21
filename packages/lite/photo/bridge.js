/** @fileoverview Return only the Microsoft response to the waiting MSAL window. */
import { broadcastResponseToMainFrame } from "@azure/msal-browser/redirect-bridge";

void broadcastResponseToMainFrame().catch(() => {
	document.body.textContent = "No pending photo request. You can close this tab.";
});
