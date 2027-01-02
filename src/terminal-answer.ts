import streamDeck from "@elgato/streamdeck";
import type { SessionManager } from "./session-manager";
import type { TerminalPrompt } from "./types";
import { pressOne, readScreen, screenAsksFor } from "./util/screen-prompt";
import { focusSessionTerminal } from "./util/terminal";

export interface AnswerDeps {
  readScreen(pid: number): Promise<string | null>;
  pressOne(pid: number): Promise<boolean>;
  focus(pid: number): Promise<boolean>;
}

/** The prompt's command, when it is one that the screen can be checked for. */
function commandOf(prompt: TerminalPrompt): string | null {
  const command = prompt.toolName === "Bash" && (prompt.toolInput as { command?: unknown } | undefined)?.command;
  return typeof command === "string" ? command : null;
}

/**
 * Answers Yes to the prompts that only the terminal can answer, one press at a time. It presses the key only
 * when the terminal shows exactly the command that was asked about; otherwise it raises the terminal.
 */
export class TerminalAnswerer {
  private busy = false;

  constructor(private readonly deps: AnswerDeps = { readScreen, pressOne, focus: focusSessionTerminal }) {}

  async answerYes(manager: SessionManager): Promise<void> {
    const session = manager.terminalSession;
    // A second press while one is being handled could answer whichever prompt comes next.
    if (!session?.pid || this.busy) return;
    const { id, pid } = session;
    this.busy = true;
    try {
      const asked = session.terminalPrompts.filter((p) => p.shown && commandOf(p) !== null);
      const onScreen = async () => {
        const screen = asked.length > 0 ? await this.deps.readScreen(pid) : null;
        return { read: screen !== null, prompt: asked.find((p) => screen !== null && screenAsksFor(screen, commandOf(p)!)) };
      };
      const { prompt } = await onScreen();
      if (prompt && session.terminalPrompts.includes(prompt) && (await this.deps.pressOne(pid))) {
        const now = await onScreen();
        if (now.read && now.prompt !== prompt) {
          streamDeck.logger.info(`Approve: answered in the terminal of session=${id}`);
          manager.closeTerminalPrompt(id, prompt);
          return;
        }
      }
      streamDeck.logger.info(`Approve pressed: raising the terminal of session=${id}`);
      await this.deps.focus(pid);
    } finally {
      this.busy = false;
    }
  }
}
