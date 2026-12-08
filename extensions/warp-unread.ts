/**
 * warp-unread: put Warp's unread dot back on this tab.
 *
 * Why: the attention dot is Warp's own notification state. A CLI-agent
 * notification lights it, navigating into the tab clears it, and there is no
 * way back — Warp ships no "mark as unread" action and no tab context-menu
 * API. A half-read answer could not be flagged to come back to.
 *
 * The way back is to fire the notification the session already earned. One
 * catch, measured on Warp v0.2026.12.02 (stable): an emit aimed at a FOCUSED
 * tab is dropped silently — no toast, no dot — and the same emit aimed at an
 * unfocused tab lights the dot. Since the command is typed in the very tab
 * being flagged, the emit waits until you have had time to leave: `/unread`
 * schedules exactly one, a few seconds out.
 *
 * Nothing persists. Warp clears the dot when you navigate back in, and typing
 * `/unread` again re-arms it — no flag to clear, no state to inspect.
 *
 * Payloads come from rpiv-warp's builders and OSC transport, so the toast is
 * byte-identical to the one the session emits at `agent_end`.
 *
 * Not imported: rpiv-warp's title-spinner (stateful; a second instance would
 * race the real one).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	buildStopPayload,
	serializePayload,
} from "../node_modules/@juicesharp/rpiv-warp/payload.ts";
import { detectWarpEnvironment } from "../node_modules/@juicesharp/rpiv-warp/protocol.ts";
import { writeOSC777 } from "../node_modules/@juicesharp/rpiv-warp/warp-notify.ts";

// ---------------------------------------------------------------------------
// Tunables — single definition site
// ---------------------------------------------------------------------------

/**
 * How long the emit waits. Long enough to switch tabs or apps after typing the
 * command, short enough that the dot is already there when you look. Raise it
 * if you tend to linger before leaving.
 */
const FIRE_DELAY_MS = 5000;
const TITLE = "warp://cli-agent";

// ---------------------------------------------------------------------------
// State — at most one emit scheduled; nothing survives `session_shutdown`
// ---------------------------------------------------------------------------

let pending: ReturnType<typeof setTimeout> | undefined;

function cancel(): void {
	if (pending === undefined) return;
	clearTimeout(pending);
	pending = undefined;
}

function fire(ctx: ExtensionContext): void {
	writeOSC777(TITLE, serializePayload(buildStopPayload(ctx, ctx.sessionManager.getBranch())));
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI): void {
	const warp = detectWarpEnvironment();
	if (!warp.isWarp || !warp.supportsStructured) return;
	if (process.env.PI_SUBAGENT_CHILD) return;

	pi.registerCommand("unread", {
		description: "Light this tab's unread dot once you have left it",
		handler: async (_args, ctx) => {
			cancel();
			pending = setTimeout(() => {
				pending = undefined;
				try {
					fire(ctx);
				} catch {
					// Session replaced under us (reload, /new) — the dot is simply
					// not re-lit; nothing to repair.
				}
			}, FIRE_DELAY_MS);
			pending.unref?.();
			ctx.ui.notify(`Unread dot in ${FIRE_DELAY_MS / 1000}s — switch away from this tab.`, "info");
		},
	});

	// Typing a real prompt within the window means you stayed (or came back);
	// a pending dot would land on a tab you are already looking at. A custom
	// (`triggerTurn`) run is not you, so it leaves the schedule alone.
	pi.on("before_agent_start", async (event) => {
		if (event.messageType === "custom") return;
		cancel();
	});

	pi.on("session_shutdown", async () => {
		cancel();
	});
}
