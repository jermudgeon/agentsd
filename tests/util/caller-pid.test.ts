import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { callerPid, lsofArgs, runBounded } from "../../src/util/caller-pid";

describe("lsofArgs", () => {
  it("never makes the kernel calls that block on a stalled network mount", () => {
    const args = lsofArgs(55978);
    expect(args).toEqual(expect.arrayContaining(["-b", "-w", "-n", "-P"]));
    expect(args).toEqual(expect.arrayContaining(["-i", "TCP:55978", "-t", "-sTCP:ESTABLISHED"]));
  });
});

describe("callerPid", () => {
  it("returns the first pid that is not the plugin's own", async () => {
    const lsof = vi.fn(async () => "4242\n9001\n");
    expect(await callerPid(55978, 4242, { lsof })).toBe(9001);
    expect(lsof).toHaveBeenCalledWith(lsofArgs(55978));
  });

  it.each(["", "\n", "4242\n"])("returns null when lsof names no other process (%j)", async (out) => {
    expect(await callerPid(1, 4242, { lsof: async () => out })).toBeNull();
  });

  it("returns null when lsof fails or times out", async () => {
    expect(await callerPid(1, 4242, { lsof: async () => { throw new Error("timeout"); } })).toBeNull();
  });
});

describe("runBounded", () => {
  it("kills a child that outlives the timeout, and leaves no process behind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentsd-bounded-"));
    try {
      const pidFile = join(dir, "pid");
      const started = Date.now();
      await expect(runBounded("sh", ["-c", 'echo $$ > "$0"; exec sleep 30', pidFile], 1_000)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(5_000);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns stdout when the child finishes in time", async () => {
    expect((await runBounded("echo", ["ok"], 5_000)).trim()).toBe("ok");
  });
});
