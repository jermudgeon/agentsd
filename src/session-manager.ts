import { EventEmitter } from "node:events";
import streamDeck from "@elgato/streamdeck";
import { transition } from "./state-machine";
import type { HookEventName, HookPayload, PendingPermission, SessionSnapshot, SessionState, TerminalPrompt } from "./types";
import { State } from "./types";
import { extractModel } from "./util/transcript";
import { configDirFromTranscript } from "./usage/accounts";
import { canAnswer, relayedPrompt } from "./session-view";

/** Prune idle/disconnected sessions with no activity for 1 minute. */
const STALE_MS = 60 * 1000;
const STALE_PRUNE_STATES = new Set([State.IDLE, State.DISCONNECTED]);
const PRUNE_INTERVAL_MS = 60 * 1000;

export function isSameCall(pending: Pick<PendingPermission, "toolName" | "toolInput">, payload: Pick<HookPayload, "tool_name" | "tool_input">): boolean {
  return (
    pending.toolName !== undefined &&
    pending.toolName === payload.tool_name &&
    JSON.stringify(pending.toolInput) === JSON.stringify(payload.tool_input)
  );
}

/** True when a relayed preview describes the call. Claude Code folds whitespace in it, and may shorten or mask values. */
function matchesPreview(toolInput: unknown, preview: string): boolean {
  try {
    const shown = JSON.parse(preview) as Record<string, unknown>;
    return Object.entries(toolInput as object).every(([key, value]) =>
      typeof value !== "string" || (typeof shown[key] === "string" && shown[key].trim() === value.replace(/\s+/g, " ").trim()));
  } catch {
    return false;
  }
}

/** Events that show a terminal permission prompt was answered. */
const TERMINAL_ANSWERED = new Set<HookEventName>(["PostToolUse", "PostToolUseFailure", "UserPromptSubmit", "StopFailure"]);

/** True when a background agent's prompt is known to be open in the terminal. */
function hasShownPrompt(session: SessionState): boolean {
  return session.terminalPrompts.some((p) => p.shown);
}

export class SessionManager extends EventEmitter {
  private readonly sessions = new Map<string, SessionState>();
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private _activeIndex = 0;
  /** Session IDs with pending permissions, ordered by arrival. */
  private permissionQueue: string[] = [];

  constructor() {
    super();
    // 7 managed actions × 2 events + headroom
    this.setMaxListeners(20);
  }

  start(): void {
    this.pruneTimer = setInterval(() => this.pruneStale(), PRUNE_INTERVAL_MS);
  }

  stop(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    for (const session of this.sessions.values()) {
      this.clearPendingPermission(session);
    }
    this.sessions.clear();
  }

  get activeSession(): SessionState | undefined {
    const ids = [...this.sessions.keys()];
    if (ids.length === 0) return undefined;
    this._activeIndex = Math.min(this._activeIndex, ids.length - 1);
    return this.sessions.get(ids[this._activeIndex]);
  }

  get activeIndex(): number {
    return this._activeIndex;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Serializable per-session view for the /debug/sessions endpoint and tests.
   * Drops PendingPermission's req/res/timer, which are not JSON-safe.
   */
  getSnapshot(): SessionSnapshot[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      state: s.state,
      cwd: s.cwd,
      permissionMode: s.permissionMode,
      currentTool: s.currentTool,
      activeWork: s.activeWork,
      lastError: s.lastError,
      model: s.model,
      pid: s.pid,
      lastActivity: s.lastActivity,
      hasPendingPermission: !!s.pendingPermission,
      pendingPermissionToolName: s.pendingPermission?.toolName ?? null,
    }));
  }

  cycleSession(direction: number): SessionState | undefined {
    const count = this.sessions.size;
    if (count === 0) return undefined;
    this._activeIndex = ((this._activeIndex + direction) % count + count) % count;
    const session = this.activeSession;
    this.emit("activeSessionChanged", session);
    return session;
  }

  handleEvent(event: HookEventName, payload: HookPayload): SessionState | undefined {
    const id = payload.session_id;
    if (!id) return undefined;

    const configDir = configDirFromTranscript(payload.transcript_path);
    if (configDir) {
      try {
        this.emit("configDirSeen", configDir);
      } catch {
        // A usage-side failure must never affect hook handling.
      }
    }

    let session = this.sessions.get(id);

    if (!session) {
      // Auto-create session on any event (handles missed SessionStart or plugin restart).
      // Starts as IDLE (not DISCONNECTED) so subsequent tool events can transition normally.
      session = {
        id,
        state: State.IDLE,
        cwd: payload.cwd ?? "unknown",
        permissionMode: payload.permission_mode ?? "default",
        currentTool: null,
        activeWork: 0,
        lastError: null,
        model: payload.model ?? null,
        pendingPermission: null,
        heldBehind: [],
        terminalPrompts: [],
        permissionInTerminal: false,
        waitingSince: null,
        pid: null,
        lastActivity: Date.now(),
      };
      this.sessions.set(id, session);

      // Backfill model from transcript if not in payload
      if (!session.model && payload.transcript_path) {
        extractModel(payload.transcript_path).then((model) => {
          const s = this.sessions.get(id);
          if (model && s && !s.model) {
            s.model = model;
            this.emit("sessionUpdated", s, event);
          }
        });
      }
    }

    session.lastActivity = Date.now();
    if (payload.model) session.model = payload.model;

    // The tool call we are holding a request for has finished, so it was answered elsewhere
    // (the terminal prompt or Claude Code's own checker): drop the request instead of showing it.
    if (event === "PostToolUse" || event === "PostToolUseFailure") {
      const finished = this.heldRequests(session).find((p) => isSameCall(p, payload));
      if (finished) this.takeHeld(session, finished, {});
      else this.closeTerminalPrompts(session, (p) => isSameCall(p, payload));
    } else if (event === "SubagentStop") {
      this.closeTerminalPrompts(session, (p) => p.agentId === payload.agent_id);
    }

    // Apply state transition
    const prevState = session.state;
    let nextState = transition(session.state, event);

    // The notification does not say which prompt it is about, so a held request takes it.
    if (event === "Notification" && payload.notification_type === "permission_prompt" && this.markShown(session)) {
      nextState = State.AWAITING_PERMISSION;
    }

    // Guard: while a request is held, only answering it or the session's end may end the wait.
    // Other events come from parallel work, including the main turn stopping while a
    // background agent's request is still open.
    const leavingWait =
      prevState === State.AWAITING_PERMISSION &&
      nextState !== null &&
      nextState !== State.AWAITING_PERMISSION &&
      event !== "PermissionRequest" &&
      event !== "SessionEnd";
    if (leavingWait && (session.pendingPermission || hasShownPrompt(session))) nextState = null;
    // While the prompt is open in the terminal, only an event that shows it was answered
    // there may end the wait; a parallel PreToolUse must not.
    if (leavingWait && session.permissionInTerminal && event !== "Stop" && !TERMINAL_ANSWERED.has(event)) nextState = null;

    if (nextState !== null) {
      // Clear error indicator when leaving IDLE
      if (prevState === State.IDLE && nextState !== State.IDLE) {
        session.lastError = null;
      }
      session.state = nextState;
    }
    if (session.state !== State.AWAITING_PERMISSION) session.permissionInTerminal = false;
    this.syncWaiting(session);

    streamDeck.logger.info(`Event: ${event} session=${id} prev=${prevState} next=${session.state} hasPending=${!!session.pendingPermission} pid=${session.pid}`);

    // Auto-foreground sessions needing user attention
    if (event === "Elicitation") {
      this.focusSession(id);
    }

    // Event-specific side effects
    switch (event) {
      case "PreToolUse":
        session.currentTool = payload.tool_name ?? null;
        break;
      case "PostToolUse":
        session.currentTool = null;
        break;
      case "PostToolUseFailure":
        session.currentTool = null;
        session.lastError = payload.error ?? "Tool failed";
        break;
      case "SubagentStart":
      case "TaskCreated":
        session.activeWork++;
        break;
      case "SubagentStop":
      case "TaskCompleted":
        session.activeWork = Math.max(0, session.activeWork - 1);
        break;
      case "Stop":
        session.currentTool = null;
        break;
      case "StopFailure":
        session.currentTool = null;
        session.lastError = payload.error ?? "Agent stopped due to error";
        break;
      case "SessionEnd":
        this.clearPendingPermission(session);
        // Emit before deleting so listeners can still read the session
        this.emit("sessionUpdated", session, event);
        this.sessions.delete(id);
        this.clampActiveIndex();
        return session;
    }

    this.emit("sessionUpdated", session, event, payload);
    return session;
  }

  /** Store the resolved PID for a session. Updated on every hook event to stay fresh. */
  setSessionPid(sessionId: string, pid: number): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.pid = pid;
    }
  }

  /** Send SIGINT to the active session's Claude Code process. Returns true if signal was sent. */
  interruptActiveSession(): boolean {
    const session = this.activeSession;
    if (!session?.pid) return false;
    if (session.state === State.DISCONNECTED || session.state === State.IDLE) return false;
    try {
      process.kill(session.pid, "SIGINT");
      return true;
    } catch {
      return false;
    }
  }

  /** Bring a session to the foreground by ID. */
  focusSession(sessionId: string): void {
    const ids = [...this.sessions.keys()];
    const idx = ids.indexOf(sessionId);
    if (idx >= 0 && idx !== this._activeIndex) {
      this._activeIndex = idx;
      this.emit("activeSessionChanged", this.activeSession);
    }
  }

  setPendingPermission(sessionId: string, pending: PendingPermission): void {
    const session = this.sessions.get(sessionId);
    if (!session) return this.send(pending, {});
    session.permissionInTerminal = false;
    if (session.pendingPermission) session.heldBehind.push(pending);
    else session.pendingPermission = pending;
    if (!this.permissionQueue.includes(sessionId)) {
      this.permissionQueue.push(sessionId);
    }
    // Only auto-foreground if this is the first (or only) queued permission
    if (this.permissionQueue[0] === sessionId) {
      this.focusSession(sessionId);
    }
    this.emit("sessionUpdated", session, "PermissionRequest");
  }

  /** Hand a session's oldest held request to the terminal, which keeps showing the prompt. */
  clearPendingPermissionById(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session?.pendingPermission) this.handToTerminal(sessionId, session.pendingPermission);
  }

  /** Stop holding a request without a decision: the session waits until an event shows it was answered. */
  handToTerminal(sessionId: string, pending: PendingPermission): void {
    const session = this.sessions.get(sessionId);
    if (!session || !this.heldRequests(session).includes(pending)) return;
    this.takeHeld(session, pending, {}, State.AWAITING_PERMISSION);
    session.permissionInTerminal = !session.pendingPermission;
    this.emit("sessionUpdated", session, "PermissionRequest");
    this.advancePermissionQueue();
  }

  /**
   * Track a background agent's prompt until its call settles or the agent stops. The deck shows it
   * once Claude Code's status or a notification says that a permission prompt is waiting.
   */
  addTerminalPrompt(sessionId: string, prompt: TerminalPrompt): void {
    const session = this.sessions.get(sessionId);
    session?.terminalPrompts.push(prompt);
  }

  /** Mark a session's background agents' prompts as open in the terminal. False when a held request is open instead. */
  private markShown(session: SessionState): boolean {
    if (session.pendingPermission || session.terminalPrompts.length === 0) return false;
    for (const prompt of session.terminalPrompts) prompt.shown = true;
    session.permissionInTerminal = true;
    return true;
  }

  /** Show or hide a session's background agents' prompts, as its terminal opens or closes a permission prompt. */
  showTerminalPrompts(sessionId: string, open: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.terminalPrompts.every((p) => !!p.shown === open)) return;
    if (open) {
      if (!this.markShown(session)) return;
      session.state = State.AWAITING_PERMISSION;
      this.syncWaiting(session);
    } else {
      for (const prompt of session.terminalPrompts) prompt.shown = false;
      this.endTerminalWait(session);
    }
    this.emit("sessionUpdated", session, "PermissionRequest");
  }

  /**
   * Let the deck answer a background agent's prompt that Claude Code relays from the process `pid`.
   * Returns the prompt, or undefined when it is not one the deck leaves to the terminal.
   */
  relayPrompt(pid: number, toolName: string, preview: string, answer: (allow: boolean) => void): TerminalPrompt | undefined {
    for (const session of this.sessions.values()) {
      if (session.pid !== pid) continue;
      const open = session.terminalPrompts.filter((p) => !p.answer && p.toolName === toolName);
      const prompt = open.find((p) => matchesPreview(p.toolInput, preview)) ?? open[0];
      if (!prompt) continue;
      prompt.answer = answer;
      prompt.shown = true;
      if (!session.pendingPermission) {
        session.permissionInTerminal = true;
        session.state = State.AWAITING_PERMISSION;
        this.syncWaiting(session);
      }
      this.emit("sessionUpdated", session, "PermissionRequest");
      return prompt;
    }
    return undefined;
  }

  /** The relay went away: only the terminal can answer the prompt now. */
  endRelay(prompt: TerminalPrompt): void {
    prompt.answer = undefined;
    const session = [...this.sessions.values()].find((s) => s.terminalPrompts.includes(prompt));
    if (session) this.emit("sessionUpdated", session, "PermissionRequest");
  }

  private endTerminalWait(session: SessionState): void {
    if (session.pendingPermission) return;
    if (session.state === State.AWAITING_PERMISSION) session.state = State.PROCESSING;
    session.permissionInTerminal = false;
    this.syncWaiting(session);
  }

  /** Stop showing a background agent's prompt. Does nothing if it is no longer shown. */
  closeTerminalPrompt(sessionId: string, prompt: TerminalPrompt): void {
    const session = this.sessions.get(sessionId);
    if (!session?.terminalPrompts.includes(prompt)) return;
    this.closeTerminalPrompts(session, (p) => p === prompt);
    this.emit("sessionUpdated", session, "PermissionRequest");
  }

  private closeTerminalPrompts(session: SessionState, matches: (prompt: TerminalPrompt) => boolean): void {
    const closed = session.terminalPrompts.filter(matches);
    if (closed.length === 0) return;
    session.terminalPrompts = session.terminalPrompts.filter((p) => !closed.includes(p));
    for (const prompt of closed) prompt.onClosed?.();
    if (closed.some((p) => p.shown) && !hasShownPrompt(session)) this.endTerminalWait(session);
  }

  /**
   * Every session waiting on the user. Requests the deck can answer come first, then prompts and
   * questions only the terminal can answer; each group oldest first.
   */
  get attentionQueue(): SessionState[] {
    return [...this.sessions.values()]
      .filter((s) => s.waitingSince !== null)
      .sort((a, b) => Number(!canAnswer(a)) - Number(!canAnswer(b)) || a.waitingSince! - b.waitingSince!);
  }

  /** The session the deck describes: the first waiting one, else the active session. */
  get foregroundSession(): SessionState | undefined {
    return this.attentionQueue[0] ?? this.activeSession;
  }

  /** The oldest waiting session, when the deck can answer it; otherwise undefined. */
  get waitingSession(): SessionState | undefined {
    const head = this.attentionQueue[0];
    return head && canAnswer(head) ? head : undefined;
  }

  /** The oldest session whose permission prompt only the terminal can answer, when the deck has none to answer. */
  get terminalSession(): SessionState | undefined {
    return this.waitingSession ? undefined : this.attentionQueue.find((s) => s.state === State.AWAITING_PERMISSION);
  }

  private heldRequests(session: SessionState): PendingPermission[] {
    return session.pendingPermission ? [session.pendingPermission, ...session.heldBehind] : [];
  }

  /** Release a held request that was settled outside the deck. Does nothing if it is no longer held. */
  releaseHeld(sessionId: string, pending: PendingPermission): void {
    const session = this.sessions.get(sessionId);
    if (!session || !this.heldRequests(session).includes(pending)) return;
    streamDeck.logger.info(`Releasing held request for session=${sessionId}: its ${pending.toolName} call was settled outside the deck`);
    this.settle(session, pending, {});
  }

  /** Send a held request's answer and move the session on to its next one, if any. */
  private takeHeld(session: SessionState, pending: PendingPermission, body: object, stateAfterLast = State.PROCESSING): void {
    this.send(pending, body);
    if (session.pendingPermission === pending) session.pendingPermission = session.heldBehind.shift() ?? null;
    else session.heldBehind = session.heldBehind.filter((p) => p !== pending);
    if (!session.pendingPermission) {
      session.permissionInTerminal = hasShownPrompt(session);
      session.state = session.permissionInTerminal ? State.AWAITING_PERMISSION : stateAfterLast;
      this.removeFromPermissionQueue(session.id);
    }
    this.syncWaiting(session);
  }

  private settle(session: SessionState, pending: PendingPermission, body: object): void {
    this.takeHeld(session, pending, body);
    this.emit("sessionUpdated", session, "PermissionRequest");
    this.advancePermissionQueue();
  }

  /** Answer the hook. An empty body is no decision: the prompt stays open in the terminal. */
  private send({ res, timer }: PendingPermission, body: object): void {
    clearTimeout(timer);
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private syncWaiting(session: SessionState): void {
    const waiting = session.state === State.AWAITING_PERMISSION || session.state === State.AWAITING_ELICITATION;
    if (!waiting) session.waitingSince = null;
    else if (session.waitingSince === null) session.waitingSince = Date.now();
  }

  /** Answer the oldest request the deck can answer. Returns its session id, or null when there is none. */
  resolveOldest(allow: boolean): string | null {
    const session = this.waitingSession;
    return session && this.resolvePermission(session.id, allow) ? session.id : null;
  }

  resolveOldestAlwaysAllow(): string | null {
    const session = this.waitingSession;
    return session && this.resolvePermissionAlwaysAllow(session.id) ? session.id : null;
  }

  resolvePermissionAlwaysAllow(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session?.pendingPermission) return false;

    const pending = session.pendingPermission;
    this.settle(session, pending, {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedPermissions: [{
            type: "addRules",
            rules: [{ toolName: pending.toolName ?? "*", ruleContent: "*" }],
            behavior: "allow",
            destination: "session",
          }],
        },
      },
    });
    return true;
  }

  resolvePermission(sessionId: string, allow: boolean, reason?: string): boolean {
    const session = this.sessions.get(sessionId);
    const relayed = session && !session.pendingPermission && relayedPrompt(session);
    if (relayed) {
      relayed.answer?.(allow);
      this.closeTerminalPrompt(sessionId, relayed);
      return true;
    }
    if (!session?.pendingPermission) return false;

    const decision = allow
      ? { behavior: "allow" }
      : { behavior: "deny", message: reason ?? "Denied via Stream Deck" };
    this.settle(session, session.pendingPermission, { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
    return true;
  }

  /** Let go of everything a session holds without a decision. */
  private clearPendingPermission(session: SessionState): void {
    for (const pending of this.heldRequests(session)) this.send(pending, {});
    session.pendingPermission = null;
    session.heldBehind = [];
    this.closeTerminalPrompts(session, () => true);
    this.removeFromPermissionQueue(session.id);
  }

  private removeFromPermissionQueue(sessionId: string): void {
    const idx = this.permissionQueue.indexOf(sessionId);
    if (idx >= 0) this.permissionQueue.splice(idx, 1);
  }

  private advancePermissionQueue(): void {
    if (this.permissionQueue.length > 0) {
      const nextId = this.permissionQueue[0];
      this.focusSession(nextId);
      const next = this.sessions.get(nextId);
      if (next) this.emit("sessionUpdated", next, "PermissionRequest");
    }
  }

  private clampActiveIndex(): void {
    const count = this.sessions.size;
    if (count === 0) {
      this._activeIndex = 0;
    } else {
      this._activeIndex = Math.min(this._activeIndex, count - 1);
    }
  }

  private pruneStale(): void {
    const now = Date.now();
    // Collect stale IDs first to avoid mutating during iteration
    const staleIds: string[] = [];
    for (const [id, session] of this.sessions) {
      if (now - session.lastActivity > STALE_MS && STALE_PRUNE_STATES.has(session.state)) {
        staleIds.push(id);
      }
    }
    for (const id of staleIds) {
      const session = this.sessions.get(id)!;
      this.clearPendingPermission(session);
      this.emit("sessionUpdated", { ...session, state: State.DISCONNECTED }, "SessionEnd");
      this.sessions.delete(id);
    }
    if (staleIds.length > 0) {
      this.clampActiveIndex();
    }
  }
}
