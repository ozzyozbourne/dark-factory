// Phase 3.3 setup: submit a 2-task plan, complete task 1, leave task 2
// queued (no agent will accept the second offer). Then exit. The cluster's
// DETS file should contain task1 in `completed` and task2 unfinished.

import WebSocket from "ws";

const URL = "ws://localhost:4000";

function uid(p) {
	return `${p}-${Math.random().toString(36).slice(2, 8)}`;
}

const planId = "p33-" + Math.random().toString(36).slice(2, 6);
const t1 = uid("t33a");
const t2 = uid("t33b");
const agentId = uid("agent33");

const ws = new WebSocket(URL);
const seen = [];
ws.on("message", (d) => seen.push(JSON.parse(d.toString())));

await new Promise((r) => ws.once("open", r));

ws.send(JSON.stringify({ type: "register", agent_id: agentId, capabilities: ["coding"] }));
await new Promise((r) => setTimeout(r, 100));

ws.send(
	JSON.stringify({
		type: "plan",
		plan: {
			id: planId,
			goal: "phase 3.3",
			tasks: [
				{ id: t1, description: "t1", requires: ["coding"], depends_on: [], context: "", max_attempts: 3 },
				{ id: t2, description: "t2", requires: ["coding"], depends_on: [], context: "", max_attempts: 3 },
			],
		},
	}),
);

// wait for offer for t1, accept, complete; ignore t2 offer (leave in flight)
async function waitFor(pred, timeoutMs = 3000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const m = seen.find(pred);
		if (m) return m;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error("timeout");
}

await waitFor((m) => m.type === "task.offer" && m.task.id === t1);
ws.send(JSON.stringify({ type: "accept", agent_id: agentId, task_id: t1 }));
await waitFor((m) => m.type === "task.go" && m.task.id === t1);
ws.send(JSON.stringify({ type: "complete", agent_id: agentId, task_id: t1, report: "done" }));

// Also accept t2 so it lands in assignments (not just queue), then close.
await waitFor((m) => m.type === "task.offer" && m.task.id === t2);
ws.send(JSON.stringify({ type: "accept", agent_id: agentId, task_id: t2 }));
await waitFor((m) => m.type === "task.go" && m.task.id === t2);
console.log(JSON.stringify({ planId, t1, t2, agentId }));

ws.close();
process.exit(0);
