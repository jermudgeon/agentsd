import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/session-manager";
import { TerminalAnswerer } from "../src/terminal-answer";

const A = "sess-a";
const asks = (command: string) => `${"─".repeat(40)}
 Bash command · from the general-purpose agent
 Test
${"╌".repeat(40)}
 │ ${command}
${"╌".repeat(40)}

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 tab to amend · esc to cancel`;

let manager: SessionManager;
let screens: (string | null)[];
const deps = { readScreen: vi.fn(async () => screens.shift() ?? null), pressOne: vi.fn(async () => true), focus: vi.fn(async () => true) };
let answerer: TerminalAnswerer;

function prompt(command: string, toolName = "Bash") {
  manager.handleEvent("PreToolUse", { session_id: A, tool_name: toolName });
  manager.setSessionPid(A, 42);
  manager.addTerminalPrompt(A, { toolName, toolInput: { command }, agentId: "x" });
}
const notify = () => manager.handleEvent("Notification", { session_id: A, notification_type: "permission_prompt" });

beforeEach(() => {
  vi.clearAllMocks();
  manager = new SessionManager();
  answerer = new TerminalAnswerer(deps);
});

describe("TerminalAnswerer", () => {
  it("answers the prompt on screen and stops showing it", async () => {
    prompt("make a");
    notify();
    screens = [asks("make a"), "working"];
    await answerer.answerYes(manager);
    expect(deps.pressOne).toHaveBeenCalledExactlyOnceWith(42);
    expect(deps.focus).not.toHaveBeenCalled();
    expect(manager.terminalSession).toBeUndefined();
  });

  it("answers the one of two prompts that is on screen, and keeps showing the other", async () => {
    prompt("make a");
    prompt("make b");
    notify();
    screens = [asks("make b"), asks("make a")];
    await answerer.answerYes(manager);
    expect(manager.terminalSession?.terminalPrompts.map((p) => p.toolInput)).toEqual([{ command: "make a" }]);
  });

  it.each([
    ["another command is on screen", asks("rm -rf x")],
    ["the screen cannot be read", null],
  ])("presses nothing and raises the terminal when %s", async (_name, screen) => {
    prompt("make a");
    notify();
    screens = [screen];
    await answerer.answerYes(manager);
    expect(deps.pressOne).not.toHaveBeenCalled();
    expect(deps.focus).toHaveBeenCalledWith(42);
    expect(manager.terminalSession?.id).toBe(A);
  });

  it("raises the terminal without reading it for a tool other than Bash", async () => {
    prompt("make a", "WebFetch");
    notify();
    await answerer.answerYes(manager);
    expect(deps.readScreen).not.toHaveBeenCalled();
    expect(deps.focus).toHaveBeenCalledWith(42);
  });

  it.each([["still there", asks("make a")], ["unknown", null]])(
    "keeps showing the prompt and raises the terminal when it is %s after the key press",
    async (_name, after) => {
      prompt("make a");
      notify();
      screens = [asks("make a"), after];
      await answerer.answerYes(manager);
      expect(deps.focus).toHaveBeenCalledWith(42);
      expect(manager.terminalSession?.id).toBe(A);
    },
  );

  it("presses once however often the key is pressed meanwhile", async () => {
    prompt("make a");
    notify();
    screens = [asks("make a"), "working"];
    await Promise.all([answerer.answerYes(manager), answerer.answerYes(manager), answerer.answerYes(manager)]);
    expect(deps.pressOne).toHaveBeenCalledTimes(1);
  });

  it("presses nothing when the prompt was settled while the screen was read", async () => {
    prompt("make a");
    notify();
    deps.readScreen.mockImplementationOnce(async () => {
      manager.handleEvent("PostToolUse", { session_id: A, tool_name: "Bash", tool_input: { command: "make a" } });
      return asks("make a");
    });
    await answerer.answerYes(manager);
    expect(deps.pressOne).not.toHaveBeenCalled();
  });
});
