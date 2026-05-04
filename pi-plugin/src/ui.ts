import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { Plan } from "./protocol.js";

export type TaskStatus = "pending" | "running" | "completed" | "failed" | "retrying";

export function showPlanStart(plan: Plan, ctx: ExtensionContext): void {
	ctx.ui.notify(`Orchestrating: ${plan.goal} (${plan.tasks.length} tasks)`);
	ctx.ui.setStatus("orchestrator", "running");
}

export function showTaskStarted(taskId: string, description: string, ctx: ExtensionContext): void {
	const truncated = description.length > 60 ? description.slice(0, 60) : description;
	ctx.ui.setWorkingMessage(`Running task ${taskId}: ${truncated}`);
}

export function showTaskProgress(taskId: string, message: string, ctx: ExtensionContext): void {
	const truncated = message.length > 80 ? message.slice(0, 80) : message;
	ctx.ui.setStatus("orchestrator", truncated);
}

export function showTaskCompleted(taskId: string, ctx: ExtensionContext): void {
	ctx.ui.notify(`✓ Task ${taskId} completed`);
	ctx.ui.setWorkingMessage();
}

export function showTaskFailed(taskId: string, reason: string, ctx: ExtensionContext): void {
	ctx.ui.notify(`✗ Task ${taskId} failed: ${reason}`, "error");
}

export function showTaskRetrying(taskId: string, attempt: number, maxAttempts: number, ctx: ExtensionContext): void {
	ctx.ui.notify(`↺ Task ${taskId} retrying (attempt ${attempt}/${maxAttempts})`, "warning");
}

export function showPlanComplete(summary: string, ctx: ExtensionContext): void {
	ctx.ui.notify(`Plan complete: ${summary}`);
	ctx.ui.setStatus("orchestrator", undefined);
	ctx.ui.setWorkingMessage();
}

export function showPlanFailed(taskId: string, reason: string, ctx: ExtensionContext): void {
	ctx.ui.notify(`Plan failed at task ${taskId}: ${reason}`, "error");
	ctx.ui.setStatus("orchestrator", "failed");
	ctx.ui.setWorkingMessage();
}

export function showError(message: string, ctx: ExtensionContext): void {
	ctx.ui.notify(message, "error");
}
