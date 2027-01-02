import streamDeck, { action, type KeyDownEvent } from "@elgato/streamdeck";
import { ManagedAction } from "./base";
import { STATE_COLORS } from "../session-view";
import { State } from "../types";
import { iconButton, textButton } from "../util/svg";
import { focusSessionTerminal } from "../util/terminal";

@action({ UUID: "com.paultyng.agentsd.approve" })
export class ApproveButton extends ManagedAction {
  /** Answers the oldest held request. With none, raises the terminal that shows a permission prompt. */
  override onKeyDown(_ev: KeyDownEvent): void {
    const inTerminal = this.manager?.terminalSession;
    if (inTerminal) {
      streamDeck.logger.info(`Approve pressed: raising the terminal of session=${inTerminal.id}`);
      if (inTerminal.pid) void focusSessionTerminal(inTerminal.pid);
      return;
    }
    const id = this.manager?.resolveOldest(true);
    streamDeck.logger.info(id ? `Approve: answered session=${id}` : this.manager?.attentionQueue.length ? "Approve pressed: the oldest question is waiting in the terminal" : "Approve pressed: no request is held");
  }

  protected render(): void {
    if (this.manager?.terminalSession) {
      const image = textButton(STATE_COLORS[State.AWAITING_PERMISSION], ["In terminal"]);
      for (const act of this.keyActions()) {
        act.setTitle("");
        act.setImage(image);
      }
      return;
    }
    const awaiting = !!this.manager?.waitingSession;
    const icon = iconButton(
      awaiting ? "#1a7f37" : "#555555",
      `<path d="M40 72 L62 94 L104 52" stroke="white" stroke-width="10" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
    for (const act of this.keyActions()) {
      act.setTitle("Approve");
      act.setImage(icon);
    }
  }
}
