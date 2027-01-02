import { readdirSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

/**
 * Watches Claude Code's status files for a session and reports when its terminal starts and stops showing
 * a permission prompt. The files are undocumented and do not say which prompt is open. Nothing is reported
 * if they cannot be read. Returns a function that stops watching.
 */
export function watchPermissionPrompt(configDir: string, sessionId: string, onChange: (open: boolean) => void): () => void {
  const dir = join(configDir, "sessions");
  const watchers: FSWatcher[] = [];
  let stopped = false;

  /** Whether a file says its terminal shows a permission prompt. Undefined when it is not this session's or cannot be read. */
  const isOpen = (path: string): boolean | undefined => {
    try {
      const file: { sessionId?: string; status?: string; waitingFor?: string } = JSON.parse(readFileSync(path, "utf8"));
      return file.sessionId === sessionId ? file.status === "waiting" && file.waitingFor === "permission prompt" : undefined;
    } catch {
      return undefined; // Gone, or half written: another change follows.
    }
  };

  const follow = (path: string): void => {
    let wasOpen = false;
    const check = (): void => {
      const open = stopped ? undefined : isOpen(path);
      if (open === undefined) return;
      // Repeat an open prompt: a second one can open without the status changing in between.
      if (open || wasOpen) onChange(open);
      wasOpen = open;
    };
    let watcher: FSWatcher;
    try {
      watcher = watch(path, check);
    } catch {
      return; // Its session has just ended.
    }
    watcher.on("error", () => watcher.close());
    watchers.push(watcher);
    check();
    // Node registers the watch when its event loop next polls. Two turns from now that has happened, so
    // reading again then leaves no gap for a change to fall into.
    setImmediate(() => setImmediate(check));
  };

  try {
    // Watch the file, not its folder: macOS drops some changes made just after a folder watch starts.
    for (const name of readdirSync(dir)) {
      if (/^\d+\.json$/.test(name)) follow(join(dir, name));
    }
  } catch {
    // No status files: the notification still shows the prompt.
  }
  return () => {
    stopped = true;
    for (const watcher of watchers) watcher.close();
  };
}
