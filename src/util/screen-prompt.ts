import { execFile } from "node:child_process";
import { readFile, rmdir, unlink } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 5_000;

const RULE = /^─{20,}\s*$/;
const BOX_EDGE = /^╌{20,}\s*$/;
const GUTTER = /^ │( |$)/;
const QUESTION = /^ Do you want to proceed\?\s*$/;
const OPTION = /^ (❯| ) \d+\. /;
const YES = /^ (❯| ) 1\. Yes\s*$/;

/**
 * True when the screen ends with Claude Code's prompt for a background agent's Bash command, the prompt
 * shows all of that command, and key 1 is a plain Yes. Spaces and line breaks are not compared, because
 * the prompt wraps long lines. Text from the agent cannot imitate the layout: it is always indented.
 */
export function screenAsksFor(screen: string, command: string): boolean {
  const lines = screen.trimEnd().split("\n");
  const header = lines.map((l) => RULE.test(l)).lastIndexOf(true) + 1;
  if (header === 0 || !/^ Bash command · from the .+ agent\b/.test(lines[header] ?? "")) return false;

  const prompt = lines.slice(header + 1);
  const top = prompt.findIndex((l) => BOX_EDGE.test(l));
  const height = prompt.slice(top + 1).findIndex((l) => BOX_EDGE.test(l));
  if (top < 0 || height < 1) return false;
  const box = prompt.slice(top + 1, top + 1 + height);
  // Only a command of several lines is drawn with a bar beside it.
  const indent = box.every((l) => GUTTER.test(l)) ? GUTTER : /^ /;
  if (!box.every((l) => indent.test(l))) return false;

  const rest = prompt.slice(top + height + 2);
  const question = rest.findIndex((l) => QUESTION.test(l));
  if (question < 0 || !YES.test(rest[question + 1] ?? "")) return false;
  const footer = rest.slice(question + 1).filter((l) => l.trim() && !OPTION.test(l));
  if (footer.length !== 1 || !footer[0].includes("esc to cancel")) return false;

  const bare = (s: string) => s.replace(/\s+/g, "");
  return bare(command) !== "" && bare(box.map((l) => l.replace(indent, "")).join("")) === bare(command);
}

export interface ScreenDeps {
  ps(pid: number): Promise<string>;
  /** Runs JavaScript for Automation. */
  jxa(script: string): Promise<string>;
  /** Reads the saved screen and deletes it. */
  take(path: string): Promise<string>;
}

const defaultDeps: ScreenDeps = {
  ps: async (pid) => (await execFileAsync("ps", ["-o", "tty=", "-p", String(pid)], { timeout: TIMEOUT_MS })).stdout,
  jxa: async (script) => (await execFileAsync("osascript", ["-l", "JavaScript", "-e", script], { timeout: TIMEOUT_MS })).stdout,
  take: async (path) => {
    try {
      return await readFile(path, "utf8");
    } finally {
      await unlink(path);
      await rmdir(dirname(path)).catch(() => {});
    }
  },
};

async function ttyOf(pid: number, deps: ScreenDeps): Promise<string | null> {
  const tty = (await deps.ps(pid)).trim();
  return /^ttys\d+$/.test(tty) ? `/dev/${tty}` : null;
}

const findTerminal = (tty: string) => `
  const ghostty = Application("Ghostty");
  const term = ghostty.terminals().find((t) => t.tty() === ${JSON.stringify(tty)});`;

// Ghostty only hands over the path of a saved screen on the clipboard. Anything but plain text there could
// not be put back whole, so it is left alone. Text copied while this runs is kept.
const saveScreenScript = (tty: string) => `
ObjC.import("AppKit");
function run() {${findTerminal(tty)}
  if (!term) return "";
  const PLAIN = ["public.utf8-plain-text", "public.utf16-plain-text", "public.utf16-external-plain-text", "NSStringPboardType", "com.apple.traditional-mac-plain-text", "CorePasteboardFlavorType 0x54455854"];
  const board = $.NSPasteboard.generalPasteboard;
  const types = ObjC.deepUnwrap(board.types) || [];
  if (types.some((t) => !PLAIN.includes(t))) return "";
  const text = board.stringForType($.NSPasteboardTypeString);
  const before = board.changeCount;
  ghostty.performAction("write_screen_file:copy", { on: term });
  for (let i = 0; i < 50 && board.changeCount === before; i++) delay(0.01);
  const after = board.changeCount;
  const path = ObjC.unwrap(board.stringForType($.NSPasteboardTypeString)) || "";
  if (after === before || !/^\\/.*\\/screen\\.txt$/.test(path)) return "";
  if (board.changeCount === after) {
    board.clearContents;
    if (!text.isNil()) board.setStringForType(text, $.NSPasteboardTypeString);
  }
  return path;
}`;

/** The text a process's Ghostty terminal is showing, or null when it cannot be read. */
export async function readScreen(pid: number, deps: ScreenDeps = defaultDeps): Promise<string | null> {
  try {
    const tty = await ttyOf(pid, deps);
    const path = tty && (await deps.jxa(saveScreenScript(tty))).trim();
    return path && basename(path) === "screen.txt" ? await deps.take(path) : null;
  } catch {
    return null;
  }
}

/** Press 1 in a process's Ghostty terminal, without bringing it to the front. */
export async function pressOne(pid: number, deps: ScreenDeps = defaultDeps): Promise<boolean> {
  try {
    const tty = await ttyOf(pid, deps);
    if (!tty) return false;
    const script = `function run() {${findTerminal(tty)}
  if (!term) return "none";
  ghostty.sendKey("digit1", { to: term });
  return "ok";
}`;
    return (await deps.jxa(script)).trim() === "ok";
  } catch {
    return false;
  }
}
