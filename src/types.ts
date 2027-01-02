import type { IncomingMessage, ServerResponse } from "node:http";

export enum State {
  DISCONNECTED = "DISCONNECTED",
  IDLE = "IDLE",
  PROCESSING = "PROCESSING",
  AWAITING_PERMISSION = "AWAITING_PERMISSION",
  AWAITING_ELICITATION = "AWAITING_ELICITATION",
}

export type HookEventName =
  | "SessionStart"
  | "SessionEnd"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "Stop"
  | "StopFailure"
  | "PermissionRequest"
  | "Notification"
  | "SubagentStart"
  | "SubagentStop"
  | "TaskCreated"
  | "TaskCompleted"
  | "Elicitation"
  | "ElicitationResult";

export interface HookPayload {
  /** Unique session identifier */
  session_id: string;
  /** Working directory of the Claude Code session */
  cwd?: string;
  /** Permission mode (e.g. "default", "plan", "bypassPermissions") */
  permission_mode?: string;
  /** Tool name for PreToolUse/PostToolUse events */
  tool_name?: string;
  /** Identifies the tool call (absent on PermissionRequest) */
  tool_use_id?: string;
  /** Identifies the background agent an event comes from */
  agent_id?: string;
  /** Tool arguments for tool and permission events */
  tool_input?: unknown;
  /** Error message for PostToolUseFailure */
  error?: string;
  /** What a Notification is about, such as "permission_prompt" or "idle_prompt" */
  notification_type?: string;
  /** Notification text */
  message?: string;
  /** Model identifier (present on SessionStart) */
  model?: string;
  /** Path to the session transcript JSONL file */
  transcript_path?: string;
}

export interface PendingPermission {
  req: IncomingMessage;
  res: ServerResponse;
  toolName?: string;
  /** Arguments of the tool call awaiting permission, used to recognise when that call finishes. */
  toolInput?: unknown;
  /** Timeout handle — cleared on resolution or cleanup. */
  timer: ReturnType<typeof setTimeout>;
}

/** A background agent's permission prompt, which the terminal shows. */
export interface TerminalPrompt {
  toolName?: string;
  toolInput?: unknown;
  agentId: string;
  /** True while the terminal is known to show a permission prompt. The deck ignores this one otherwise. */
  shown?: boolean;
  /** Answers the prompt. Set while Claude Code relays it to the deck; without it, only the terminal can answer. */
  answer?: (allow: boolean) => void;
  /** Called once the prompt is no longer open. */
  onClosed?: () => void;
}

export interface SessionState {
  id: string;
  state: State;
  cwd: string;
  permissionMode: string;
  currentTool: string | null;
  activeWork: number;
  lastError: string | null;
  model: string | null;
  pendingPermission: PendingPermission | null;
  /** Further held requests from the same session, such as from parallel agents, oldest first. */
  heldBehind: PendingPermission[];
  /** Background agents' prompts that are open in the terminal. */
  terminalPrompts: TerminalPrompt[];
  /** Epoch ms when the session started waiting on the user; null when it is not waiting. */
  waitingSince: number | null;
  /** True when the deck holds nothing and the prompt is open in the terminal. */
  permissionInTerminal: boolean;
  /** PID of the Claude Code process, resolved from hook connection. */
  pid: number | null;
  /** Epoch ms of last hook event, used for stale-session pruning. */
  lastActivity: number;
}

/**
 * Serializable view of a session for the /debug/sessions endpoint.
 * Strips the PendingPermission's live req/res/timer references.
 */
export interface SessionSnapshot {
  id: string;
  state: State;
  cwd: string;
  permissionMode: string;
  currentTool: string | null;
  activeWork: number;
  lastError: string | null;
  model: string | null;
  pid: number | null;
  lastActivity: number;
  hasPendingPermission: boolean;
  pendingPermissionToolName: string | null;
}
