import streamDeck, { action, type KeyDownEvent } from "@elgato/streamdeck";
import { ManagedAction } from "./base";
import { STATE_COLORS } from "../session-view";
import { TerminalAnswerer } from "../terminal-answer";
import { State } from "../types";
import { iconButton } from "../util/svg";

@action({ UUID: "com.paultyng.agentsd.approve" })
export class ApproveButton extends ManagedAction {
  private readonly answerer = new TerminalAnswerer();

  /** Answers the oldest held request. With none, answers the oldest prompt that only a terminal shows. */
  override onKeyDown(_ev: KeyDownEvent): void {
    if (this.manager?.terminalSession) {
      void this.answerer.answerYes(this.manager);
      return;
    }
    const id = this.manager?.resolveOldest(true);
    streamDeck.logger.info(id ? `Approve: answered session=${id}` : this.manager?.attentionQueue.length ? "Approve pressed: the oldest question is waiting in the terminal" : "Approve pressed: no request is held");
  }

  protected render(): void {
    const inTerminal = !!this.manager?.terminalSession;
    const awaiting = !!this.manager?.waitingSession;
    const icon = iconButton(
      inTerminal ? STATE_COLORS[State.AWAITING_PERMISSION] : awaiting ? "#1a7f37" : "#555555",
      `<path d="M40 72 L62 94 L104 52" stroke="white" stroke-width="10" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
    for (const act of this.keyActions()) {
      act.setTitle("Approve");
      act.setImage(icon);
    }
  }
}
