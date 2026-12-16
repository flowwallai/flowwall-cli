import fs from "node:fs/promises";
import path from "node:path";

const STALE_LOCK_MS = 30_000;
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withFileLock<T>(
  lockFilePath: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? STALE_LOCK_MS;
  await fs.mkdir(path.dirname(lockFilePath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let handle: fs.FileHandle | null = null;
  let delay = 25;

  while (handle === null) {
    try {
      handle = await fs.open(lockFilePath, "wx", 0o600);
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        "utf8",
      );
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw err;
      }
      try {
        const stat = await fs.stat(lockFilePath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          await fs.unlink(lockFilePath).catch(() => undefined);
          continue;
        }
      } catch {
        // Lock disappeared between open and stat; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for file lock: ${lockFilePath}`);
      }
      await sleep(delay);
      delay = Math.min(250, Math.round(delay * 1.5));
    }
  }

  try {
    return await fn();
  } finally {
    await handle.close().catch(() => undefined);
    await fs.unlink(lockFilePath).catch(() => undefined);
  }
}
