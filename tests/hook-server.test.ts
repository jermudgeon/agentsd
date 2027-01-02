import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HookServer, type HookServerOptions } from "../src/hook-server";
import { SessionManager } from "../src/session-manager";
import { State } from "../src/types";

const SESSION_A = "sess-aaaa-1111";

let manager: SessionManager;
let server: HookServer;
let baseUrl: string;

async function startServer(options: HookServerOptions = {}) {
  manager = new SessionManager();
  server = new HookServer(manager, 0, options);
  await server.start();
  const port = server.listeningPort!;
  baseUrl = `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await server?.stop();
  manager?.stop();
});

describe("HookServer routing", () => {
  beforeEach(() => startServer());

  it("405 on non-POST to a hook path", async () => {
    const res = await fetch(`${baseUrl}/hooks/SessionStart`, { method: "GET" });
    expect(res.status).toBe(405);
  });

  it("404 on POST to an unknown event", async () => {
    const res = await fetch(`${baseUrl}/hooks/NotAnEvent`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A }),
    });
    expect(res.status).toBe(404);
  });

  it("400 on POST with empty body", async () => {
    const res = await fetch(`${baseUrl}/hooks/SessionStart`, { method: "POST" });
    expect(res.status).toBe(400);
  });

  it("400 on POST with invalid JSON", async () => {
    const res = await fetch(`${baseUrl}/hooks/SessionStart`, {
      method: "POST",
      body: "not-json",
    });
    expect(res.status).toBe(400);
  });

  it("200 on POST with valid body; SessionManager receives the event", async () => {
    const res = await fetch(`${baseUrl}/hooks/SessionStart`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A, model: "claude-sonnet-4-6" }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("{}");
    expect(manager.sessionCount).toBe(1);
    expect(manager.activeSession?.state).toBe(State.IDLE);
    expect(manager.activeSession?.model).toBe("claude-sonnet-4-6");
  });

  it("routes PreToolUse to handleEvent and transitions to PROCESSING", async () => {
    await fetch(`${baseUrl}/hooks/SessionStart`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A }),
    });
    await fetch(`${baseUrl}/hooks/PreToolUse`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A, tool_name: "Bash" }),
    });
    expect(manager.activeSession?.state).toBe(State.PROCESSING);
    expect(manager.activeSession?.currentTool).toBe("Bash");
  });
});

describe("HookServer debug endpoint", () => {
  it("404 on GET /debug/sessions when debug disabled", async () => {
    await startServer({ debugEnabled: false });
    const res = await fetch(`${baseUrl}/debug/sessions`, { method: "GET" });
    // Debug path bypassed; falls through to the 405-on-non-POST gate.
    expect(res.status).toBe(405);
  });

  it("200 with JSON array on GET /debug/sessions when debug enabled", async () => {
    await startServer({ debugEnabled: true });
    await fetch(`${baseUrl}/hooks/SessionStart`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A, model: "claude-sonnet-4-6" }),
    });

    const res = await fetch(`${baseUrl}/debug/sessions`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body[0].id).toBe(SESSION_A);
    expect(body[0].state).toBe(State.IDLE);
    expect(body[0].hasPendingPermission).toBe(false);
  });
});

describe("HookServer PermissionRequest hold-open", () => {
  it("holds response open until resolved", async () => {
    await startServer({ permissionTimeoutMs: 5000 });

    const controller = new AbortController();
    const pending = fetch(`${baseUrl}/hooks/PermissionRequest`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A, tool_name: "Bash" }),
      signal: controller.signal,
    });

    // Give the server a moment to register the pending permission.
    await new Promise((r) => setTimeout(r, 50));
    const snap = manager.getSnapshot()[0];
    expect(snap.hasPendingPermission).toBe(true);
    expect(snap.pendingPermissionToolName).toBe("Bash");

    // Resolve via the SessionManager (what a Stream Deck button press would do).
    manager.resolvePermission(SESSION_A, true);

    const res = await pending;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hookSpecificOutput.decision.behavior).toBe("allow");
  });

  it("hands the prompt back to the terminal on timeout: empty answer, session still waiting", async () => {
    // Short timeout so the test runs fast; no fake timers (real HTTP server).
    await startServer({ permissionTimeoutMs: 100 });

    const res = await fetch(`${baseUrl}/hooks/PermissionRequest`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A, tool_name: "Bash" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    // The held request is cleared, but the session keeps waiting for the terminal answer.
    expect(manager.getSnapshot()[0].hasPendingPermission).toBe(false);
    expect(manager.activeSession?.state).toBe(State.AWAITING_PERMISSION);
    expect(manager.activeSession?.permissionInTerminal).toBe(true);
  });
});

describe("HookServer: a held request answered in the terminal", () => {
  const input = { command: "sleep 900" };

  it("is released at once when Claude Code closes the connection (answered No)", async () => {
    await startServer();
    const controller = new AbortController();
    const pending = fetch(`${baseUrl}/hooks/PermissionRequest`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A, tool_name: "Bash", tool_input: input }),
      signal: controller.signal,
    }).catch(() => null);
    await vi.waitFor(() => expect(manager.waitingSession?.id).toBe(SESSION_A));
    controller.abort();
    await pending;
    await vi.waitFor(() => expect(manager.attentionQueue).toEqual([]));
  });

  describe("when the transcript records what became of the call", () => {
    const id = "toolu_this";
    const started = (toolUseId: string) => ({ type: "call-started", toolUseId, name: "Bash", input });
    const result = (toolUseId: string) => ({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "denied" }] },
    });
    const asked = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input }] } };
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "agentsd-transcript-"));
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it.each([
      ["the call started: answered Yes", started, undefined],
      ["the call has a result: Claude Code blocked it when its own countdown ran out", result, undefined],
      ["the call has a result in a background agent's transcript", result, "abc123"],
    ])("is released when %s", async (_name, record, agentId) => {
      const main = join(dir, "s.jsonl");
      const file = agentId ? join(dir, "s", "subagents", `agent-${agentId}.jsonl`) : main;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(main, "");
      await writeFile(file, "");
      await startServer();
      const call = { session_id: SESSION_A, tool_name: "Bash", tool_input: input, transcript_path: main };
      const post = (event: string, body: object) => fetch(`${baseUrl}/hooks/${event}`, { method: "POST", body: JSON.stringify(body) });
      await post("PreToolUse", { ...call, tool_use_id: id, agent_id: agentId });
      const pending = post("PermissionRequest", call);
      await vi.waitFor(() => expect(manager.waitingSession?.id).toBe(SESSION_A));

      const others = [asked, started("toolu_other"), result("toolu_other")];
      await appendFile(file, others.map((r) => `${JSON.stringify(r)}\n`).join(""));
      await new Promise((r) => setTimeout(r, 200));
      expect(manager.waitingSession?.id).toBe(SESSION_A);

      const line = `${JSON.stringify(record(id))}\n`;
      await appendFile(file, line.slice(0, 20));
      await appendFile(file, line.slice(20));
      expect(await (await pending).json()).toEqual({});
      expect(manager.attentionQueue).toEqual([]);
    });
  });
});

describe("HookServer: permission prompts from agents", () => {
  const AGENT = "abc123";
  const id = "toolu_agent";
  const input = { command: "sleep 900" };
  const result = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } };
  let dir: string;
  let transcript: string;
  const post = (event: string, body: object = {}) =>
    fetch(`${baseUrl}/hooks/${event}`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A, transcript_path: join(dir, "s.jsonl"), ...body }),
    });
  const call = { tool_name: "Bash", tool_input: input, agent_id: AGENT };

  async function agentAsks(meta: string | null) {
    transcript = join(dir, "s", "subagents", `agent-${AGENT}.jsonl`);
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(transcript, "");
    if (meta !== null) await writeFile(join(dirname(transcript), `agent-${AGENT}.meta.json`), meta);
    await startServer();
    await post("PreToolUse", { ...call, tool_use_id: id });
    return post("PermissionRequest", call);
  }
  const notify = (notification_type = "permission_prompt") => post("Notification", { notification_type });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentsd-agent-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const background = JSON.stringify({ requestShape: "background" });

  it("leaves a background agent's prompt to the terminal at once, and the deck cannot answer it", async () => {
    const res = await agentAsks(background);
    expect(await res.json()).toEqual({});
    await notify();
    expect(manager.activeSession?.state).toBe(State.AWAITING_PERMISSION);
    expect(manager.activeSession?.permissionInTerminal).toBe(true);
    expect(manager.terminalSession?.id).toBe(SESSION_A);
    expect(manager.waitingSession).toBeUndefined();
    expect(manager.resolveOldest(true)).toBeNull();
  });

  it("does not show a background agent's prompt until Claude Code notifies about a permission prompt", async () => {
    await agentAsks(background);
    expect(manager.attentionQueue).toEqual([]);
    expect(manager.activeSession?.state).toBe(State.PROCESSING);
    await notify("idle_prompt");
    expect(manager.attentionQueue).toEqual([]);
    await notify();
    expect(manager.attentionQueue.map((s) => s.id)).toEqual([SESSION_A]);
  });

  describe("with Claude Code's status file", () => {
    // Transcripts sit in <config dir>/projects/<project>/, status files in <config dir>/sessions/.
    let config: string;
    const status = (body: object, sessionId = SESSION_A) =>
      writeFile(join(config, "sessions", "42.json"), JSON.stringify({ sessionId, ...body }));
    const waiting = { status: "waiting", waitingFor: "permission prompt" };
    const shown = () => vi.waitFor(() => expect(manager.terminalSession?.id).toBe(SESSION_A));
    const hidden = () => vi.waitFor(() => expect(manager.attentionQueue).toEqual([]));
    const settle = () => new Promise((r) => setTimeout(r, 200));

    beforeEach(async () => {
      config = dir;
      dir = join(config, "projects", "p");
      await mkdir(dir, { recursive: true });
      await mkdir(join(config, "sessions"));
      await status({ status: "busy" });
    });
    afterEach(() => rm(config, { recursive: true, force: true }));

    it("shows a background agent's prompt while the status says one is open, without a notification", async () => {
      await agentAsks(background);
      await settle();
      expect(manager.attentionQueue).toEqual([]);
      await status(waiting);
      await shown();
      await status({ status: "busy" });
      await hidden();
      expect(manager.activeSession?.state).toBe(State.PROCESSING);
      await status(waiting);
      await shown();
    });

    it("shows a prompt that was open before the watch began", async () => {
      await status(waiting);
      await agentAsks(background);
      await shown();
    });

    it("ignores another session's status, other waits and unreadable files", async () => {
      await agentAsks(background);
      await status(waiting, "sess-other");
      await settle();
      await status({ status: "waiting", waitingFor: "input needed" });
      await settle();
      await writeFile(join(config, "sessions", "42.json"), '{"sessionId":');
      await settle();
      expect(manager.attentionQueue).toEqual([]);
    });

    it("keeps a prompt shown by a notification when the status never said one was open", async () => {
      await agentAsks(background);
      await notify();
      await status({ status: "busy", again: true });
      await settle();
      expect(manager.terminalSession?.id).toBe(SESSION_A);
    });

    it("stops watching once the call has settled", async () => {
      await agentAsks(background);
      await status(waiting);
      await shown();
      await post("PostToolUse", call);
      expect(manager.attentionQueue).toEqual([]);
      await status({ ...waiting, again: true });
      await settle();
      expect(manager.attentionQueue).toEqual([]);
    });

    it("leaves a held request alone when the prompt closes", async () => {
      await agentAsks(background);
      await status(waiting);
      await shown();
      const held = post("PermissionRequest", { tool_name: "Write", tool_input: {} });
      await vi.waitFor(() => expect(manager.waitingSession?.id).toBe(SESSION_A));
      await status({ status: "busy" });
      await settle();
      expect(manager.waitingSession?.id).toBe(SESSION_A);
      manager.resolveOldest(true);
      await held;
      expect(manager.attentionQueue).toEqual([]);
    });
  });

  describe("relayed by Claude Code's permission channel", () => {
    let channel: ChildProcess;
    let sent: { id?: number; method?: string; params?: unknown; result?: { capabilities?: unknown } }[];
    const write = (message: object) => channel.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const ask = (request_id = "abcde", tool_name = "Bash", args: object = input) =>
      write({ method: "notifications/claude/channel/permission_request", params: { request_id, tool_name, description: "", input_preview: JSON.stringify(args) } });
    const verdicts = () => sent.filter((m) => m.method === "notifications/claude/channel/permission").map((m) => m.params);
    const answerable = () => vi.waitFor(() => expect(manager.waitingSession?.id).toBe(SESSION_A));
    const settle = () => new Promise((r) => setTimeout(r, 200));

    /** Starts the real channel, as a child of this process, which the session is set to belong to. */
    function startChannel() {
      manager.setSessionPid(SESSION_A, process.pid);
      sent = [];
      channel = spawn(process.execPath, [join(import.meta.dirname, "../scripts/permission-channel.mjs")], {
        env: { ...process.env, AGENTSD_PORT: String(server.listeningPort) },
        stdio: ["pipe", "pipe", "inherit"],
      });
      let rest = "";
      channel.stdout!.on("data", (chunk) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop()!;
        sent.push(...lines.map((l) => JSON.parse(l)));
      });
    }
    afterEach(() => void channel?.kill());

    it("declares itself a permission channel", async () => {
      await startServer();
      startChannel();
      write({ id: 1, method: "initialize", params: {} });
      await vi.waitFor(() => expect(sent[0]?.result?.capabilities).toEqual({ experimental: { "claude/channel": {}, "claude/channel/permission": {} } }));
    });

    it.each([[true, "allow"], [false, "deny"]])("the deck's answer %s is sent back as %s", async (allow, behavior) => {
      await agentAsks(background);
      startChannel();
      ask();
      await answerable();
      expect(manager.terminalSession).toBeUndefined();
      expect(manager.resolveOldestAlwaysAllow()).toBeNull();
      expect(manager.resolveOldest(allow)).toBe(SESSION_A);
      expect(manager.attentionQueue).toEqual([]);
      await vi.waitFor(() => expect(verdicts()).toEqual([{ request_id: "abcde", behavior }]));
    });

    it("answers a tool other than Bash, and recognises a command whose whitespace was folded", async () => {
      await agentAsks(background);
      const edit = { file_path: "/x", content: "a\n  b" };
      await post("PermissionRequest", { ...call, tool_name: "Write", tool_input: { ...edit, content: "other" } });
      await post("PermissionRequest", { ...call, tool_name: "Write", tool_input: edit });
      startChannel();
      ask("fghij", "Write", { ...edit, content: "a b" });
      await answerable();
      manager.resolveOldest(true);
      await vi.waitFor(() => expect(verdicts()).toEqual([{ request_id: "fghij", behavior: "allow" }]));
      expect(manager.activeSession?.terminalPrompts.map((p) => p.toolInput)).toEqual([input, { ...edit, content: "other" }]);
    });

    it("sends no verdict when the prompt is settled in the terminal", async () => {
      await agentAsks(background);
      startChannel();
      ask();
      await answerable();
      await post("PostToolUse", call);
      expect(manager.attentionQueue).toEqual([]);
      await settle();
      expect(verdicts()).toEqual([]);
    });

    it("leaves the prompt to the terminal once the channel is gone", async () => {
      await agentAsks(background);
      startChannel();
      ask();
      await answerable();
      channel.kill();
      await vi.waitFor(() => expect(manager.terminalSession?.id).toBe(SESSION_A));
      expect(manager.resolveOldest(true)).toBeNull();
    });

    it("does not take a prompt the deck already holds, or one from another process", async () => {
      await agentAsks(background);
      startChannel();
      const held = post("PermissionRequest", { tool_name: "Write", tool_input: {} });
      await answerable();
      ask("fghij", "Write", {});
      await settle();
      manager.resolveOldest(true);
      expect((await (await held).json()).hookSpecificOutput.decision.behavior).toBe("allow");
      manager.setSessionPid(SESSION_A, 1);
      ask();
      await settle();
      expect(manager.waitingSession).toBeUndefined();
      expect(verdicts()).toEqual([]);
    });

    it("400 on a relay request that is not JSON", async () => {
      await startServer();
      expect((await fetch(`${baseUrl}/relay`, { method: "POST", body: "x" })).status).toBe(400);
    });
  });

  it("shows a background agent's prompt after the main turn has stopped", async () => {
    await agentAsks(background);
    await post("Stop");
    await notify();
    expect(manager.terminalSession?.id).toBe(SESSION_A);
  });

  it("never shows a background agent's prompt that settled before the notification", async () => {
    await agentAsks(background);
    await post("PostToolUse", call);
    await notify();
    expect(manager.attentionQueue).toEqual([]);
  });

  it("takes a notification to be about the held request when there is one", async () => {
    await agentAsks(background);
    const held = post("PermissionRequest", { tool_name: "Write", tool_input: {} });
    await vi.waitFor(() => expect(manager.waitingSession?.id).toBe(SESSION_A));
    await notify();
    expect(manager.terminalSession).toBeUndefined();
    manager.resolveOldest(true);
    await held;
    expect(manager.attentionQueue).toEqual([]);
    await notify();
    expect(manager.terminalSession?.id).toBe(SESSION_A);
  });

  it("keeps showing a background agent's prompt through other work, until its own call settles", async () => {
    await agentAsks(background);
    await notify();
    await post("PostToolUse", { tool_name: "Read", tool_input: {} });
    await post("UserPromptSubmit");
    await post("Stop");
    expect(manager.activeSession?.permissionInTerminal).toBe(true);
    await vi.waitFor(async () => {
      await appendFile(transcript, `${JSON.stringify(result)}\n`);
      expect(manager.attentionQueue).toEqual([]);
    });
  });

  it.each([
    ["its call finishes", "PostToolUse", call],
    ["the agent stops", "SubagentStop", { agent_id: AGENT }],
  ])("stops showing a background agent's prompt when %s", async (_name, event, body) => {
    await agentAsks(background);
    await notify();
    await post(event, body);
    expect(manager.attentionQueue).toEqual([]);
    expect(manager.activeSession?.permissionInTerminal).toBe(false);
  });

  it("goes back to showing a background agent's prompt after the deck answers another one", async () => {
    await agentAsks(background);
    await notify();
    const held = post("PermissionRequest", { tool_name: "Write", tool_input: {} });
    await vi.waitFor(() => expect(manager.waitingSession?.id).toBe(SESSION_A));
    manager.resolveOldest(true);
    expect((await (await held).json()).hookSpecificOutput.decision.behavior).toBe("allow");
    expect(manager.activeSession?.state).toBe(State.AWAITING_PERMISSION);
    expect(manager.activeSession?.permissionInTerminal).toBe(true);
  });

  it.each([
    ["a foreground agent", JSON.stringify({ requestShape: "foreground" })],
    ["an agent of unknown kind", null],
    ["an agent with unreadable metadata", "{"],
  ])("holds the prompt of %s for the deck", async (_name, meta) => {
    const pending = agentAsks(meta);
    await vi.waitFor(() => expect(manager?.waitingSession?.id).toBe(SESSION_A));
    manager.resolveOldest(true);
    expect((await (await pending).json()).hookSpecificOutput.decision.behavior).toBe("allow");
  });
});

describe("HookServer lifecycle", () => {
  it("listeningPort returns the OS-assigned port when started with port 0", async () => {
    await startServer();
    expect(server.listeningPort).toBeGreaterThan(0);
  });

  it("stop() closes the server and lets a new one bind the same port", async () => {
    await startServer();
    const port = server.listeningPort!;
    await server.stop();
    manager.stop();

    // Re-bind specifically to the same port; should not throw.
    manager = new SessionManager();
    server = new HookServer(manager, port);
    await expect(server.start()).resolves.toBeUndefined();
  });

  it("a held request gets its no-decision answer when the manager and server stop", async () => {
    await startServer();
    const held = fetch(`${baseUrl}/hooks/PermissionRequest`, {
      method: "POST",
      body: JSON.stringify({ session_id: SESSION_A, tool_name: "Bash", tool_input: {} }),
    });
    await vi.waitFor(() => expect(manager.waitingSession?.id).toBe(SESSION_A));

    manager.stop();
    await server.stop();

    expect(await (await held).json()).toEqual({});
  });
});

describe("HookServer caller PID lookup", () => {
  const post = (event: string) =>
    fetch(`${baseUrl}/hooks/${event}`, { method: "POST", body: JSON.stringify({ session_id: SESSION_A }) });

  it("runs at most one lookup per session at a time, so a hung lookup cannot pile up", async () => {
    let finish: (pid: number | null) => void = () => {};
    const callerPid = vi.fn(() => new Promise<number | null>((resolve) => { finish = resolve; }));
    await startServer({ callerPid });

    for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"]) {
      expect((await post(event)).status).toBe(200);
    }
    expect(callerPid).toHaveBeenCalledTimes(1);

    finish(9001);
    await vi.waitFor(() => expect(manager.getSnapshot()[0].pid).toBe(9001));
    await post("PreToolUse");
    expect(callerPid).toHaveBeenCalledTimes(2);
  });
});
