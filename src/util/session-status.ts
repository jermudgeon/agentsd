import { readdirSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";

/**
 * Watches Claude Code's status files for a session and reports when its terminal starts and stops showing
 * a permission prompt. The files are undocumented and do not say which prompt is open. Nothing is reported
 * if they cannot be read. Returns a function that stops watching.
 */
export function watchPermissionPrompt(configDir: string, sessionId: string, onChange: (open: boolean) => void): () => void {
  const dir = join(configDir, "sessions");
  let wasOpen = false;

  const check = (name: string): void => {
    if (!/^\d+\.json$/.test(name)) return;
    let file: { sessionId?: string; status?: string; waitingFor?: string };
    try {
      file = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      return; // Gone, or half written: another change follows.
    }
    if (file.sessionId !== sessionId) return;
    const open = file.status === "waiting" && file.waitingFor === "permission prompt";
    // Repeat an open prompt: a second one can open without the status changing in between.
    if (open || wasOpen) onChange(open);
    wasOpen = open;
  };

  try {
    const watcher = watch(dir, (_event, name) => name && check(name));
    watcher.on("error", () => watcher.close());
    for (const name of readdirSync(dir)) check(name);
    return () => watcher.close();
  } catch {
    return () => {};
  }
}
