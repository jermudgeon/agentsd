import { spawn } from "node:child_process";
import streamDeck from "@elgato/streamdeck";
import type { SessionManager } from "./session-manager";
import type { HookEventName, HookPayload, SessionState, State } from "./types";

const SOUND = "/System/Library/Sounds/Glass.aiff";

/** Play the notification sound. Returns a function that stops it. */
function playSound(): () => void {
  const player = spawn("/usr/bin/afplay", [SOUND], { stdio: "ignore" });
  player.on("error", (err) => streamDeck.logger.error(`Failed to play the notification sound: ${err}`));
  return () => player.kill();
}

/**
 * Play a sound when Claude Code notifies that a session wants attention, and stop it once the session
 * moves on. A session that is only idle stays silent. afplay can take seconds to become audible, so
 * without the stop it can sound after the user has already answered.
 */
export function playOnNotification(manager: SessionManager, play: () => () => void = playSound): void {
  const playing = new Map<string, { state: State; stop: () => void }>();
  manager.on("sessionUpdated", (session: SessionState, event: HookEventName, payload?: HookPayload) => {
    const wantsSound = event === "Notification" && payload?.notification_type !== "idle_prompt";
    const current = playing.get(session.id);
    if (current && (wantsSound || session.state !== current.state)) {
      current.stop();
      playing.delete(session.id);
    }
    if (wantsSound) playing.set(session.id, { state: session.state, stop: play() });
  });
}
