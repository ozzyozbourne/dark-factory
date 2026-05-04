import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Plan, Task } from "./protocol.js";
import type { Config } from "./config.js";

type ProgressCallback = (
  taskId: string,
  status: "started" | "completed" | "failed" | "retrying",
  message?: string
) => void;

export async function executeLocal(
  plan: Plan,
  config: Config,
  onProgress?: ProgressCallback
): Promise<void> {
  const maxAttempts = config.max_attempts ?? 3;
  const concurrency = config.concurrency ?? 4;
  const timeoutMs = config.task_timeout_ms ?? 300_000;

  const attempts = new Map<string, number>();
  const completed = new Set<string>();
  const failed = new Set<string>();
  const running = new Set<string>();

  for (const task of plan.tasks) {
    attempts.set(task.id, 0);
  }

  const taskMap = new Map<string, Task>(plan.tasks.map((t) => [t.id, t]));

  function isReady(task: Task): boolean {
    if (running.has(task.id) || completed.has(task.id) || failed.has(task.id)) {
      return false;
    }
    return task.depends_on.every((dep) => completed.has(dep));
  }

  function getReady(): Task[] {
    return plan.tasks.filter((t) => isReady(t));
  }

  const permanentlyFailed: { taskId: string; reason: string }[] = [];

  async function runTask(task: Task): Promise<void> {
    const attempt = (attempts.get(task.id) ?? 0) + 1;
    attempts.set(task.id, attempt);
    running.add(task.id);

    const taskMax = task.max_attempts ?? maxAttempts;

    onProgress?.(task.id, attempt === 1 ? "started" : "retrying", `attempt ${attempt}/${taskMax}`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-task-${task.id}-`));

    try {
      await spawnTask(task, tmpDir, timeoutMs);

      let report: string | undefined;
      const reportPath = path.join(tmpDir, "report.md");
      if (fs.existsSync(reportPath)) {
        report = fs.readFileSync(reportPath, "utf-8");
      }

      running.delete(task.id);
      completed.add(task.id);
      onProgress?.(task.id, "completed", report);
    } catch (err) {
      running.delete(task.id);
      const reason = err instanceof Error ? err.message : String(err);

      if (attempt < taskMax) {
        onProgress?.(task.id, "failed", `attempt ${attempt} failed: ${reason}; retrying`);
        // re-queue by not marking as failed — it will be picked up again
        // reset attempts entry is already incremented; just leave running=false
      } else {
        onProgress?.(task.id, "failed", `all ${taskMax} attempts failed: ${reason}`);
        failed.add(task.id);
        permanentlyFailed.push({ taskId: task.id, reason });
      }
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  // Scheduler loop
  const inFlight = new Map<string, Promise<void>>();

  function scheduleReady(): void {
    if (permanentlyFailed.length > 0) return;
    const ready = getReady();
    for (const task of ready) {
      if (inFlight.size >= concurrency) break;
      running.add(task.id);
      const p = runTask(task).finally(() => {
        inFlight.delete(task.id);
      });
      inFlight.set(task.id, p);
    }
  }

  // Keep scheduling until nothing is left to do
  while (true) {
    scheduleReady();

    if (inFlight.size === 0) break;

    // Wait for any one task to finish, then reschedule
    await Promise.race(inFlight.values());
  }

  if (permanentlyFailed.length > 0) {
    const summary = permanentlyFailed
      .map(({ taskId, reason }) => `  ${taskId}: ${reason}`)
      .join("\n");
    throw new Error(`Plan "${plan.id}" failed — permanently failed tasks:\n${summary}`);
  }
}

export async function runSingleTask(
  task: Task,
  config: Config,
  onProgress?: ProgressCallback,
): Promise<string> {
  const maxAttempts = task.max_attempts ?? config.max_attempts ?? 3;
  const timeoutMs = config.task_timeout_ms ?? 300_000;

  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    onProgress?.(task.id, attempt === 1 ? "started" : "retrying", `attempt ${attempt}/${maxAttempts}`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-task-${task.id}-`));
    try {
      await spawnTask(task, tmpDir, timeoutMs);

      const reportPath = path.join(tmpDir, "report.md");
      const report = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, "utf-8") : "";
      onProgress?.(task.id, "completed", report);
      return report;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxAttempts) {
        onProgress?.(task.id, "retrying", `attempt ${attempt} failed: ${lastError.message}`);
      } else {
        onProgress?.(task.id, "failed", `all ${maxAttempts} attempts failed: ${lastError.message}`);
      }
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  throw lastError ?? new Error(`Task ${task.id} failed after ${maxAttempts} attempts`);
}

function spawnTask(task: Task, cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const { command, args } = getPiInvocation(["--mode", "rpc", "--no-session"]);

    const child = spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    function settle(err?: Error): void {
      if (settled) return;
      settled = true;
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      detachReader();
      if (err) reject(err);
      else resolve();
    }

    const timeoutHandle = setTimeout(() => {
      child.kill("SIGTERM");
      const forceKill = setTimeout(() => {
        child.kill("SIGKILL");
      }, 2_000);
      killTimer = forceKill;
      settle(new Error(`task ${task.id} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const prompt =
      `${task.description}\n\n` +
      (task.context ? `Context:\n${task.context}\n\n` : "") +
      `When done, write a report to report.md summarising what you did.`;

    const promptMsg = JSON.stringify({ id: "r1", type: "prompt", message: prompt }) + "\n";

    child.stdin.write(promptMsg, (writeErr) => {
      if (writeErr && !settled) {
        clearTimeout(timeoutHandle);
        settle(new Error(`stdin write failed for task ${task.id}: ${writeErr.message}`));
      }
    });

    const detachReader = attachJsonlReader(child.stdout!, (line) => {
      let event: { type?: string; event?: string } | null = null;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!event) return;
      const evType = event.type ?? event.event;
      if (evType === "agent_end") {
        clearTimeout(timeoutHandle);
        settle();
      }
    });

    child.on("error", (err) => {
      clearTimeout(timeoutHandle);
      settle(new Error(`failed to spawn Pi for task ${task.id}: ${err.message}`));
    });

    child.on("close", (code) => {
      clearTimeout(timeoutHandle);
      if (!settled) {
        if (code === 0 || code === null) {
          settle();
        } else {
          settle(new Error(`Pi process exited with code ${code} for task ${task.id}`));
        }
      }
    });
  });
}

function attachJsonlReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void
): () => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    while (true) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      let line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) onLine(line);
    }
  };

  const onEnd = () => {
    buffer += decoder.end();
    if (buffer.trim()) {
      onLine(buffer.trim());
      buffer = "";
    }
  };

  stream.on("data", onData);
  stream.on("end", onEnd);
  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
}

function getPiInvocation(extraArgs: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...extraArgs] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) {
    return { command: process.execPath, args: extraArgs };
  }
  return { command: "pi", args: extraArgs };
}
