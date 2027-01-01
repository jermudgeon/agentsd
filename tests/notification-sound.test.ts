import { beforeEach, describe, expect, it, vi } from "vitest";
import { playOnNotification } from "../src/notification-sound";
import { SessionManager } from "../src/session-manager";
import type { HookEventName, PendingPermission } from "../src/types";

const A = "sess-a";
const B = "sess-b";

let manager: SessionManager;
let stops: ReturnType<typeof vi.fn>[];
let play: ReturnType<typeof vi.fn<() => () => void>>;

const send = (event: HookEventName, id = A) => manager.handleEvent(event, { session_id: id, tool_name: "Bash" });

function ask(id = A) {
  send("PermissionRequest", id);
  const res = { writableEnded: false, destroyed: false, writeHead: vi.fn(), end: vi.fn() };
  const timer = setTimeout(() => {}, 0);
  manager.setPendingPermission(id, { req: {}, res, toolName: "Bash", timer } as unknown as PendingPermission);
}

beforeEach(() => {
  manager = new SessionManager();
  stops = [];
  play = vi.fn(() => {
    const stop = vi.fn();
    stops.push(stop);
    return stop;
  });
  playOnNotification(manager, play);
});

describe("playOnNotification", () => {
  it("plays only on a notification", () => {
    ask();
    expect(play).not.toHaveBeenCalled();
    send("Notification");
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("plays for a session it has not seen, such as after a plugin restart", () => {
    send("Notification");
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("stays silent when a session is only idle", () => {
    send("SessionStart");
    manager.handleEvent("Notification", { session_id: A, notification_type: "idle_prompt" });
    expect(play).not.toHaveBeenCalled();
  });

  it("plays for a permission prompt", () => {
    ask();
    manager.handleEvent("Notification", { session_id: A, notification_type: "permission_prompt" });
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("stops the sound once the prompt is answered on the deck", () => {
    ask();
    send("Notification");
    manager.resolvePermission(A, true);
    expect(stops[0]).toHaveBeenCalledTimes(1);
  });

  it("stops the sound when the user replies in the terminal", () => {
    send("SessionStart");
    send("Notification");
    send("UserPromptSubmit");
    expect(stops[0]).toHaveBeenCalledTimes(1);
  });

  it("keeps the sound while the prompt is open, whatever else happens", () => {
    ask(A);
    ask(B);
    send("Notification", A);
    send("PreToolUse", A);
    manager.resolvePermission(B, true);
    expect(stops[0]).not.toHaveBeenCalled();
  });
});
