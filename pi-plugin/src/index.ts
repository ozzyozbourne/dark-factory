import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { defineTool } from "@mariozechner/pi-coding-agent";
import { StringEnum } from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { loadConfig } from "./config.js";
import { generatePlan } from "./planner.js";
import { executeLocal } from "./local.js";
import { connectCluster, type ClusterConnection } from "./cluster.js";
import * as ui from "./ui.js";
import type { Plan, ClusterToPi } from "./protocol.js";

// Module-level state
let clusterConn: ClusterConnection | null = null;
let lastCtx: ExtensionContext | null = null;

function handleClusterMessage(msg: ClusterToPi): void {
	if (lastCtx === null) return;
	const ctx = lastCtx;

	switch (msg.type) {
		case "task.progress":
			ui.showTaskProgress(msg.task_id, msg.message, ctx);
			break;
		case "plan.complete":
			ui.showPlanComplete(msg.summary, ctx);
			break;
		case "plan.failed":
			ui.showPlanFailed(msg.task_id, msg.reason, ctx);
			break;
		default:
			// ignore task.offer, task.go, task.cancel
			break;
	}
}

async function runPlan(
	plan: Plan,
	config: ReturnType<typeof loadConfig>,
	ctx: ExtensionContext,
): Promise<void> {
	if (config.mode === "local") {
		ui.showPlanStart(plan, ctx);
		try {
			await executeLocal(plan, config, (taskId, status, msg) => {
				switch (status) {
					case "started":
						ui.showTaskStarted(taskId, msg ?? "", ctx);
						break;
					case "retrying": {
						// msg is e.g. "attempt 2/3"
						const parts = (msg ?? "").match(/attempt (\d+)\/(\d+)/);
						const attempt = parts ? parseInt(parts[1], 10) : 1;
						const max = parts ? parseInt(parts[2], 10) : config.max_attempts;
						ui.showTaskRetrying(taskId, attempt, max, ctx);
						break;
					}
					case "completed":
						ui.showTaskCompleted(taskId, ctx);
						break;
					case "failed":
						ui.showTaskFailed(taskId, msg ?? "unknown error", ctx);
						break;
				}
			});
			ui.showPlanComplete("All tasks completed", ctx);
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			ui.showPlanFailed("unknown", reason, ctx);
		}
	} else {
		// distributed mode
		if (clusterConn === null) {
			ui.showError("Not connected to cluster. Check config and restart.", ctx);
			return;
		}
		ui.showPlanStart(plan, ctx);
		clusterConn.send({ type: "plan", plan });
		ctx.ui.setStatus("orchestrator", "plan submitted — waiting for cluster");
	}
}

export default function orchestrateExtension(pi: ExtensionAPI): void {
	// -------------------------------------------------------------------------
	// Lifecycle: session_start
	// -------------------------------------------------------------------------
	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;

		let config: ReturnType<typeof loadConfig>;
		try {
			config = loadConfig();
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			ctx.ui.notify(`Orchestrator config error: ${reason}`, "error");
			return;
		}

		if (config.mode === "distributed") {
			try {
				clusterConn = await connectCluster(config, handleClusterMessage);
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Orchestrator cluster connection failed: ${reason}`, "error");
			}
		}
	});

	// -------------------------------------------------------------------------
	// Lifecycle: session_shutdown
	// -------------------------------------------------------------------------
	pi.on("session_shutdown", async () => {
		clusterConn?.disconnect();
		clusterConn = null;
	});

	// -------------------------------------------------------------------------
	// Command: /orchestrate
	// -------------------------------------------------------------------------
	pi.registerCommand("orchestrate", {
		description: "Break a goal into tasks and execute them locally or on the cluster",
		handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
			lastCtx = ctx;

			// Resolve config
			let config: ReturnType<typeof loadConfig>;
			try {
				config = loadConfig();
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Orchestrator config error: ${reason}`, "error");
				return;
			}

			// Resolve goal text
			let goal = args.trim();
			if (goal === "") {
				const input = await ctx.ui.input(
					"Enter orchestration goal",
					"Describe what you want to accomplish...",
				);
				if (input === undefined || input.trim() === "") {
					ctx.ui.notify("No goal provided — orchestration cancelled.", "warning");
					return;
				}
				goal = input.trim();
			}

			// Generate plan
			ctx.ui.setStatus("orchestrator", "Generating plan...");
			let plan: Plan;
			try {
				plan = await generatePlan(goal, ctx);
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Plan generation failed: ${reason}`, "error");
				ctx.ui.setStatus("orchestrator", undefined);
				return;
			}

			ctx.ui.setStatus("orchestrator", `Plan ready: ${plan.tasks.length} tasks`);
			ctx.ui.notify(
				"Tasks:\n" +
					plan.tasks.map((t, i) => `  ${i + 1}. ${t.id}: ${t.description}`).join("\n"),
			);

			// Confirm execution
			const confirmed = await ctx.ui.confirm(
				"Execute plan?",
				`Run ${plan.tasks.length} task(s) for goal: "${goal}"`,
			);
			if (!confirmed) {
				ctx.ui.setStatus("orchestrator", undefined);
				return;
			}

			await runPlan(plan, config, ctx);
		},
	});

	// -------------------------------------------------------------------------
	// Tool: submit_plan
	// -------------------------------------------------------------------------
	pi.registerTool(
		defineTool({
			name: "submit_plan",
			label: "Submit Plan",
			description: "Submit an orchestration plan for execution",
			parameters: Type.Object({
				goal: Type.String({ description: "Goal to accomplish" }),
				mode: Type.Optional(StringEnum(["local", "distributed"] as const)),
			}),
			execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
				lastCtx = ctx;

				let config: ReturnType<typeof loadConfig>;
				try {
					config = loadConfig();
				} catch (err) {
					const reason = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text" as const, text: `Config error: ${reason}` }],
						details: undefined,
					};
				}

				// Allow the tool call to override mode
				if (params.mode !== undefined) {
					config = { ...config, mode: params.mode };
				}

				let plan: Plan;
				try {
					// generatePlan expects ExtensionCommandContext; ctx here is ExtensionContext.
					// Cast — the planner only uses ctx.model, ctx.modelRegistry, ctx.signal.
					plan = await generatePlan(params.goal, ctx as unknown as ExtensionCommandContext);
				} catch (err) {
					const reason = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text" as const, text: `Plan generation failed: ${reason}` }],
						details: undefined,
					};
				}

				try {
					await runPlan(plan, config, ctx);
					return {
						content: [
							{
								type: "text" as const,
								text: `Plan submitted: ${plan.id} — ${plan.tasks.length} task(s) for goal: "${params.goal}"`,
							},
						],
						details: undefined,
					};
				} catch (err) {
					const reason = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text" as const, text: `Plan execution failed: ${reason}` }],
						details: undefined,
					};
				}
			},
		}),
	);

	// -------------------------------------------------------------------------
	// Tool: cancel_task
	// -------------------------------------------------------------------------
	pi.registerTool(
		defineTool({
			name: "cancel_task",
			label: "Cancel Task",
			description: "Cancel a running task",
			parameters: Type.Object({
				task_id: Type.String({ description: "ID of the task to cancel" }),
			}),
			execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
				lastCtx = ctx;

				const taskId = params.task_id;

				if (clusterConn !== null) {
					clusterConn.send({
						type: "decline",
						agent_id: clusterConn.agentId,
						task_id: taskId,
					});
				}

				const message = `Task ${taskId} cancellation requested.`;
				ctx.ui.notify(message, "warning");

				return {
					content: [{ type: "text" as const, text: message }],
					details: undefined,
				};
			},
		}),
	);
}
