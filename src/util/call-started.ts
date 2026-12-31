import { watch, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";

/**
 * Watches a Claude Code transcript for the "call-started" record it writes when a tool call begins
 * to run, and passes each new one to onStart. No hook reports a prompt answered in the terminal.
 * The record is undocumented, and is missing for background agents and most read-only commands.
 * Returns a function that stops watching.
 */
export function watchCallStarted(path: string, onStart: (name: string, input: unknown) => void): () => void {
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
        if (stopped || !line.includes('"call-started"')) continue;
        try {
          const record = JSON.parse(line);
          if (record.type === "call-started") onStart(record.name, record.input);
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
