import { execFile } from "node:child_process";

const TIMEOUT_MS = 5_000;

/**
 * lsof's arguments for the process at the other end of a local TCP connection. `-b` skips the
 * stat, lstat and readlink calls that block on a stalled network mount, and `-w` hides the
 * warnings `-b` prints; `-n` and `-P` skip DNS and service-name lookups.
 */
export function lsofArgs(remotePort: number): string[] {
  return ["-b", "-w", "-n", "-P", "-i", `TCP:${remotePort}`, "-t", "-sTCP:ESTABLISHED"];
}

/** Run a command, killing it with SIGKILL if it has not finished within timeoutMs. */
export function runBounded(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

export interface CallerPidDeps {
  lsof(args: string[]): Promise<string>;
}

const defaultDeps: CallerPidDeps = {
  lsof: (args) => runBounded("lsof", args, TIMEOUT_MS),
};

/** The PID of the process at the other end of a local TCP connection, or null when none is found. */
export async function callerPid(
  remotePort: number,
  selfPid: number = process.pid,
  deps: CallerPidDeps = defaultDeps,
): Promise<number | null> {
  try {
    for (const line of (await deps.lsof(lsofArgs(remotePort))).trim().split("\n")) {
      const pid = parseInt(line.trim(), 10);
      if (!isNaN(pid) && pid !== selfPid) return pid;
    }
  } catch {
    // lsof exits 1 when it finds nothing, and fails on timeout: either way there is no PID.
  }
  return null;
}
