// Claude Code channel (research preview): a stdio MCP server that runs with a session, hands the
// session's permission prompts to the plugin, and returns the answer given on the deck.
// https://code.claude.com/docs/en/channels-reference#relay-permission-prompts
import { request } from "node:http";
import { createInterface } from "node:readline";

const PORT = Number(process.env.AGENTSD_PORT ?? 9200);

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

/** Ask the plugin about a prompt. Its reply comes once the prompt is settled, and has a behavior only if the deck answered. */
function relay({ request_id, tool_name, input_preview }) {
  const req = request({ host: "127.0.0.1", port: PORT, path: "/relay", method: "POST" }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => (body += chunk));
    res.on("error", () => {});
    res.on("end", () => {
      let behavior;
      try {
        behavior = JSON.parse(body).behavior;
      } catch {
        return;
      }
      if (behavior === "allow" || behavior === "deny") {
        send({ method: "notifications/claude/channel/permission", params: { request_id, behavior } });
      }
    });
  });
  // Without the plugin, the prompt stays in the terminal.
  req.on("error", () => {});
  req.end(JSON.stringify({ pid: process.ppid, tool_name, input_preview }));
}

function handle({ id, method, params }) {
  if (method === "notifications/claude/channel/permission_request") return relay(params);
  if (id === undefined || !method) return;
  if (method === "initialize") {
    // Claude Code does not register a channel that negotiates protocol revision 2026-07-28.
    send({ id, result: {
      protocolVersion: "2025-06-18",
      serverInfo: { name: "agentsd", version: "0.1.0" },
      capabilities: { experimental: { "claude/channel": {}, "claude/channel/permission": {} } },
    } });
  } else if (method === "ping") {
    send({ id, result: {} });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    handle(message);
  })
  .on("close", () => process.exit(0));
