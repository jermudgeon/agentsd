import { watch, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";

interface TranscriptRecord {
  type?: string;
  toolUseId?: string;
  message?: { content?: unknown };
}

/** True when a transcript record shows that the call started running or already has its result. */
function settles(record: TranscriptRecord, toolUseId: string): boolean {
  if (record.type === "call-started") return record.toolUseId === toolUseId;
  const content = record.message?.content;
  return Array.isArray(content) && content.some((b) => b?.type === "tool_result" && b.tool_use_id === toolUseId);
}

/**
 * Watches a Claude Code transcript and calls onSettled once a tool call no longer needs a permission
 * answer. No hook reports a prompt answered in the terminal, or one Claude Code blocks itself when
 * its own countdown runs out. The "call-started" record, written on a Yes, is undocumented and is
 * missing for background agents and most read-only commands; those settle with their result.
 * Returns a function that stops watching.
 */
export function watchCallOutcome(path: string, toolUseId: string, onSettled: () => void): () => void {
  let watcher: FSWatcher | null = null;
  let stopped = false;
  let offset = 0;
  let partial = Buffer.alloc(0);
  let reading: Promise<void> = Promise.resolve();

  const stop = (): void => {
    stopped = true;
    watcher?.close();
  };

  const readNew = async (): Promise<void> => {
    if (stopped) return;
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      if (size <= offset) return;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(size - offset), 0, size - offset, offset);
      offset += bytesRead;
      const data = Buffer.concat([partial, buffer.subarray(0, bytesRead)]);
      const end = data.lastIndexOf(0x0a) + 1;
      partial = data.subarray(end);
      for (const line of data.subarray(0, end).toString("utf8").split("\n")) {
        if (stopped || !line.includes(toolUseId)) continue;
        try {
          if (settles(JSON.parse(line), toolUseId)) onSettled();
        } catch {
          // Not a record we can read.
        }
      }
    } finally {
      await file.close();
    }
  };

  const queueRead = (): void => {
    reading = reading.then(readNew).catch(stop);
  };

  stat(path)
    .then(({ size }) => {
      if (stopped) return;
      offset = size;
      watcher = watch(path, queueRead);
      watcher.on("error", stop);
      queueRead();
    })
    .catch(stop);

  return stop;
}
