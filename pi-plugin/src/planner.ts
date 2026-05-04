import { complete } from "@mariozechner/pi-ai";
import type { ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import type { Plan } from "./protocol.js";

function stripFences(raw: string): string {
	return raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
}

function buildPrompt(goal: string): string {
	return `Generate a structured execution plan for the following goal.

Goal: ${goal}

Return ONLY a valid JSON object matching this schema — no markdown fences, no prose:
{
  "id": "<uuid>",
  "goal": "<the goal>",
  "tasks": [
    {
      "id": "task-1",
      "description": "...",
      "requires": ["coding"],
      "depends_on": [],
      "context": "...",
      "max_attempts": 3
    }
  ]
}`;
}

function validatePlan(parsed: unknown): parsed is Plan {
	if (typeof parsed !== "object" || parsed === null) return false;
	const p = parsed as Record<string, unknown>;
	return typeof p.id === "string" && typeof p.goal === "string" && Array.isArray(p.tasks);
}

async function callModel(goal: string, ctx: ExtensionCommandContext, prompt: string): Promise<string> {
	const model =
		ctx.model ?? ctx.modelRegistry.find("anthropic", "claude-sonnet-4-20250514");

	if (!model) {
		throw new Error("No model available for plan generation");
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) {
		throw new Error(auth.error);
	}

	const response = await complete(
		model,
		{
			systemPrompt:
				"You are a task planning assistant. You output ONLY valid JSON. No prose, no markdown fences, no explanation.",
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: prompt }],
					timestamp: Date.now(),
				},
			],
		},
		{ apiKey: auth.apiKey, headers: auth.headers, signal: ctx.signal, maxTokens: 4096 },
	);

	return response.content
		.filter((c) => c.type === "text")
		.map((c) => (c as any).text)
		.join("");
}

export async function generatePlan(goal: string, ctx: ExtensionCommandContext): Promise<Plan> {
	const firstText = stripFences(await callModel(goal, ctx, buildPrompt(goal)));

	let parsed: unknown;
	try {
		parsed = JSON.parse(firstText);
	} catch (firstErr) {
		const retryPrompt =
			buildPrompt(goal) +
			"\n\nIMPORTANT: Return ONLY the JSON object. No explanation. No fences. Start with { and end with }.";
		const retryText = stripFences(await callModel(goal, ctx, retryPrompt));
		try {
			parsed = JSON.parse(retryText);
		} catch {
			throw firstErr;
		}
	}

	if (!validatePlan(parsed)) {
		throw new Error(`Plan validation failed: missing required fields (id, goal, tasks)`);
	}

	if (!parsed.id) {
		parsed.id = crypto.randomUUID();
	}

	for (const task of parsed.tasks) {
		if (typeof task.max_attempts !== "number") {
			task.max_attempts = 3;
		}
	}

	return parsed;
}
