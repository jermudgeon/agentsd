import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import streamDeck from "@elgato/streamdeck";
import { isSameCall, type SessionManager } from "./session-manager";
import type { HookEventName, HookPayload, PendingPermission, TerminalPrompt } from "./types";
import { watchCallOutcome } from "./util/call-outcome";
import { callerPid } from "./util/caller-pid";
import { watchPermissionPrompt } from "./util/session-status";
import { configDirFromTranscript } from "./usage/accounts";

const VALID_EVENTS = new Set<HookEventName>([
  "SessionStart", "SessionEnd", "UserPromptSubmit",
  "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "Stop", "StopFailure", "PermissionRequest", "Notification",
  "SubagentStart", "SubagentStop", "TaskCreated", "TaskCompleted",
  "Elicitation", "ElicitationResult",
]);

/**
 * Default time to hold a PermissionRequest response open before leaving the prompt to the terminal,
 * which shows it all along. Shorter than the 12h hook timeout hooks:install sets, so the plugin
 * lets go first.
 */
const PERMISSION_TIMEOUT_MS = (12 * 60 - 1) * 60 * 1000;
/** Maximum request body size (1 MB). */
const MAX_BODY_BYTES = 1_024 * 1_024;
/** Recent tool calls remembered per session, to find the call a PermissionRequest is about. */
const RECENT_CALLS = 20;

/** The transcript that records a call: the session's own, or its background agent's. */
function transcriptOf(call: HookPayload): string | undefined {
  if (!call.transcript_path || !call.agent_id) return call.transcript_path;
  return join(call.transcript_path.replace(/\.jsonl$/, ""), "subagents", `agent-${call.agent_id}.jsonl`);
}

/**
 * True when a background agent made the call. Hook payloads do not say, but Claude Code records it in
 * an undocumented file beside the agent's transcript. False when that file cannot be read.
 */
function isBackgroundAgent(call: HookPayload): boolean {
  const transcript = call.agent_id && transcriptOf(call);
  if (!transcript) return false;
  try {
    return JSON.parse(readFileSync(transcript.replace(/\.jsonl$/, ".meta.json"), "utf8")).requestShape === "background";
  } catch {
    return false;
  }
}

export interface HookServerOptions {
  /** Expose GET /debug/sessions returning serialized session state. Defaults to env AGENTSD_DEBUG="1". */
  debugEnabled?: boolean;
  /** PermissionRequest hold-open timeout in ms. Defaults to just under 12h. */
  permissionTimeoutMs?: number;
  /** Finds the PID behind a hook request's remote port. Defaults to a bounded lsof lookup. */
  callerPid?: (remotePort: number) => Promise<number | null>;
}

export class HookServer {
  private server: Server | null = null;
  private readonly connections = new Set<Socket>();
  private readonly debugEnabled: boolean;
  private readonly permissionTimeoutMs: number;
  private readonly callerPid: (remotePort: number) => Promise<number | null>;
  /** Sessions with a PID lookup in flight; a session never has more than one. */
  private readonly pidLookups = new Set<string>();
  /** Each session's latest PreToolUse payloads, newest first. */
  private readonly recentCalls = new Map<string, HookPayload[]>();

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly port: number = 9200,
    options: HookServerOptions = {},
  ) {
    this.debugEnabled = options.debugEnabled ?? process.env.AGENTSD_DEBUG === "1";
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS;
    this.callerPid = options.callerPid ?? ((port) => callerPid(port));
  }

  /** Resolved port after start() (useful when constructed with port=0). */
  get listeningPort(): number | null {
    const addr = this.server?.address();
    return addr && typeof addr === "object" ? addr.port : null;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          streamDeck.logger.error(`Unhandled error in request handler: ${err}`);
          if (!res.writableEnded) {
            res.writeHead(500);
            res.end();
          }
        });
      });

      // Track connections for clean shutdown
      this.server.on("connection", (socket: Socket) => {
        this.connections.add(socket);
        socket.on("close", () => this.connections.delete(socket));
      });

      // Persistent error handler for post-startup errors
      this.server.on("error", (err) => {
        streamDeck.logger.error(`HTTP server error: ${err}`);
      });

      this.server.maxConnections = 100;

      this.server.listen(this.port, "127.0.0.1", () => resolve());
      this.server.once("error", reject);
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      // Destroy open connections so server.close() doesn't hang
      for (const socket of this.connections) {
        socket.destroy();
      }
      this.connections.clear();
      this.server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Parse URL once for both debug and hook paths.
    const url = new URL(req.url ?? "", "http://localhost");

    // Debug endpoint (gated). GET only; serves a snapshot of current sessions.
    if (this.debugEnabled && req.method === "GET" && url.pathname === "/debug/sessions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(this.sessionManager.getSnapshot()));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }

    if (url.pathname === "/relay") return this.handleRelay(req, res);

    const segments = url.pathname.split("/");
    const eventName = segments[2];

    if (!eventName || !VALID_EVENTS.has(eventName as HookEventName)) {
      res.writeHead(404);
      res.end();
      return;
    }

    const validEvent = eventName as HookEventName;

    let payload: HookPayload;
    try {
      payload = await readJson(req);
    } catch (err) {
      const status = err instanceof PayloadTooLargeError ? 413 : 400;
      res.writeHead(status);
      res.end();
      return;
    }

    streamDeck.logger.debug(`Hook request: ${validEvent} session=${payload.session_id ?? "unknown"}`);

    // Claude Code shows a background agent's prompt only after this hook answers, so holding the
    // response would hide the prompt from the terminal. Answer with no decision instead.
    if (validEvent === "PermissionRequest" && isBackgroundAgent(payload)) {
      const id = payload.session_id;
      streamDeck.logger.info(`PermissionRequest: leaving background agent ${payload.agent_id}'s prompt to the terminal for session=${id} tool=${payload.tool_name ?? "unknown"}`);
      const prompt: TerminalPrompt = { toolName: payload.tool_name, toolInput: payload.tool_input, agentId: payload.agent_id! };
      const stopOutcome = this.watchOutcome(id, prompt, () => this.sessionManager.closeTerminalPrompt(id, prompt));
      this.sessionManager.addTerminalPrompt(id, prompt);
      const configDir = configDirFromTranscript(payload.transcript_path);
      const stopStatus = configDir ? watchPermissionPrompt(configDir, id, (open) => this.sessionManager.showTerminalPrompts(id, open)) : undefined;
      prompt.onClosed = () => {
        stopOutcome?.();
        stopStatus?.();
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      this.resolveCallerPid(req, id);
      return;
    }

    // PermissionRequest: hold the response open
    if (validEvent === "PermissionRequest") {
      streamDeck.logger.info(`PermissionRequest: holding response for session=${payload.session_id} tool=${payload.tool_name ?? "unknown"}`);
      this.sessionManager.handleEvent(validEvent, payload);
      const id = payload.session_id;
      const pending: PendingPermission = {
        req,
        res,
        toolName: payload.tool_name,
        toolInput: payload.tool_input,
        timer: setTimeout(() => {
          streamDeck.logger.info(`PermissionRequest: timed out for session=${id}, handing the prompt to the terminal`);
          this.sessionManager.handToTerminal(id, pending);
        }, this.permissionTimeoutMs),
      };
      // A request can end without the deck. On No in the terminal, Claude Code closes the connection.
      // On Yes, or when its own countdown runs out, it leaves the connection open and only the
      // transcript shows it.
      const release = (): void => this.sessionManager.releaseHeld(id, pending);
      const stopWatching = this.watchOutcome(id, pending, release);
      res.once("close", () => {
        stopWatching?.();
        release();
      });

      this.sessionManager.setPendingPermission(id, pending);
      this.resolveCallerPid(req, payload.session_id);
      return;
    }

    if (validEvent === "PreToolUse") {
      this.recentCalls.set(payload.session_id, [payload, ...(this.recentCalls.get(payload.session_id) ?? [])].slice(0, RECENT_CALLS));
    } else if (validEvent === "SessionEnd") {
      this.recentCalls.delete(payload.session_id);
    }

    // All other events: process and respond immediately
    this.sessionManager.handleEvent(validEvent, payload);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");

    // Resolve PID from the remote port (fire-and-forget, don't block response)
    this.resolveCallerPid(req, payload.session_id);
  }

  /**
   * A permission prompt relayed by scripts/permission-channel.mjs. The response is held until the deck
   * answers or the prompt is settled elsewhere. Only background agents' prompts are taken: the deck
   * already holds the others' PermissionRequest hooks.
   */
  private async handleRelay(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (body: object): void => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let asked: { pid?: unknown; tool_name?: unknown; input_preview?: unknown };
    try {
      asked = (await readJson(req)) as object;
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const prompt = this.sessionManager.relayPrompt(Number(asked.pid), String(asked.tool_name), String(asked.input_preview), (allow) =>
      reply({ behavior: allow ? "allow" : "deny" }));
    if (!prompt) return reply({});
    streamDeck.logger.info(`Relay: the deck can answer background agent ${prompt.agentId}'s prompt, tool=${prompt.toolName}`);
    const onClosed = prompt.onClosed;
    prompt.onClosed = () => {
      onClosed?.();
      reply({});
    };
    res.once("close", () => this.sessionManager.endRelay(prompt));
  }

  /**
   * Watch the transcript for the outcome of the call a prompt is about. PermissionRequest has no call
   * id, so take it from the call's PreToolUse. Returns a function that stops watching.
   */
  private watchOutcome(sessionId: string, prompt: Pick<PendingPermission, "toolName" | "toolInput">, onSettled: () => void): (() => void) | undefined {
    const call = this.recentCalls.get(sessionId)?.find((c) => isSameCall(prompt, c));
    const transcript = call && transcriptOf(call);
    return call?.tool_use_id && transcript ? watchCallOutcome(transcript, call.tool_use_id, onSettled) : undefined;
  }

  /**
   * Resolve the PID of the Claude Code process from the incoming connection's remote port.
   * Runs asynchronously after the response is sent.
   */
  private resolveCallerPid(req: IncomingMessage, sessionId: string): void {
    const remotePort = req.socket.remotePort;
    if (!remotePort || this.pidLookups.has(sessionId)) return;
    this.pidLookups.add(sessionId);
    this.callerPid(remotePort)
      .then((pid) => {
        if (pid === null) return;
        this.sessionManager.setSessionPid(sessionId, pid);
        streamDeck.logger.debug(`Resolved PID ${pid} for session=${sessionId}`);
      })
      .finally(() => this.pidLookups.delete(sessionId));
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large");
  }
}

function readJson(req: IncomingMessage): Promise<HookPayload> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString()));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}
