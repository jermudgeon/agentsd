import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchPermissionPrompt } from "../../src/util/session-status";

const ID = "sess-a";
let base: string;
let stops: (() => void)[];

function session(name: string, file = "42.json") {
  const config = join(base, name);
  mkdirSync(join(config, "sessions"), { recursive: true });
  const write = (status: string) =>
    writeFileSync(join(config, "sessions", file), JSON.stringify({ sessionId: ID, status, waitingFor: status === "waiting" ? "permission prompt" : undefined }));
  return { config, write };
}

function start(config: string) {
  const seen: boolean[] = [];
  stops.push(watchPermissionPrompt(config, ID, (open) => seen.push(open)));
  return seen;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "agentsd-status-"));
  stops = [];
});
afterEach(() => {
  for (const stop of stops) stop();
  rmSync(base, { recursive: true, force: true });
});

describe("watchPermissionPrompt", () => {
  it("sees a prompt that opens, and one that closes, just after the watch starts", async () => {
    const opening = Array.from({ length: 50 }, (_, i) => {
      const { config, write } = session(`open-${i}`);
      write("busy");
      const seen = start(config);
      write("waiting");
      return seen;
    });
    const closing = Array.from({ length: 50 }, (_, i) => {
      const { config, write } = session(`close-${i}`);
      write("waiting");
      const seen = start(config);
      write("busy");
      return seen;
    });
    await vi.waitFor(() => {
      expect(opening.filter((seen) => seen.at(-1) !== true)).toHaveLength(0);
      expect(closing.filter((seen) => seen.at(-1) !== false)).toHaveLength(0);
    });
  });

  it("is not told that a prompt closed by a file the same session left behind", () => {
    const { config, write } = session("resumed", "41.json");
    write("waiting");
    writeFileSync(join(config, "sessions", "42.json"), JSON.stringify({ sessionId: ID, status: "busy" }));
    expect(start(config)).toEqual([true]);
  });

  it("follows a file that was half written when the watch started", async () => {
    const { config, write } = session("partial");
    writeFileSync(join(config, "sessions", "42.json"), '{"sessionId":');
    const seen = start(config);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual([]);
    write("waiting");
    await vi.waitFor(() => expect(seen.at(-1)).toBe(true));
  });

  it("does nothing when there is no status file", () => {
    expect(start(join(base, "none"))).toEqual([]);
  });
});
