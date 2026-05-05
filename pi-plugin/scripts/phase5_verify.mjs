// Phase 5 verify: submit a plan without registering any WS agent.
// Watchdog should fall back to PortWorker → stub pi → exit 0 → plan.complete.

import WebSocket from "ws";

const URL = "ws://localhost:4000";
const ws = new WebSocket(URL);
const seen = [];
ws.on("message", (d) => seen.push(JSON.parse(d.toString())));
await new Promise((r) => ws.once("open", r));

const planId = "p5-" + Math.random().toString(36).slice(2, 6);
const t1 = "t5-" + Math.random().toString(36).slice(2, 6);

ws.send(
	JSON.stringify({
		type: "plan",
		plan: {
			id: planId,
			goal: "phase 5 headless",
			tasks: [
				{
					id: t1,
					description: "headless task",
					requires: ["coding"],
					depends_on: [],
					context: "",
					max_attempts: 3,
				},
			],
		},
	}),
);

const start = Date.now();
let done;
while (Date.now() - start < 15000) {
	done = seen.find((m) => m.type === "plan.complete" || m.type === "plan.failed");
	if (done) break;
	await new Promise((r) => setTimeout(r, 100));
}

if (!done) {
	console.error(`FAIL: no plan.complete or plan.failed after 15s. seen=${JSON.stringify(seen)}`);
	process.exit(1);
}

if (done.type === "plan.failed") {
	console.error(`FAIL: plan.failed received instead of plan.complete: ${done.reason}`);
	process.exit(1);
}

console.log(`PASS: plan.complete received via PortWorker headless path: ${done.summary}`);
ws.close();
process.exit(0);
