// Phase 5 fail path: cluster's PI_BINARY is /tmp/fail-pi.sh, which exits 1
// immediately. With max_attempts=2, cluster should retry once then emit
// plan.failed.

import WebSocket from "ws";

const URL = "ws://localhost:4000";
const ws = new WebSocket(URL);
const seen = [];
ws.on("message", (d) => seen.push(JSON.parse(d.toString())));
await new Promise((r) => ws.once("open", r));

const planId = "p5f-" + Math.random().toString(36).slice(2, 6);
const t1 = "t5f-" + Math.random().toString(36).slice(2, 6);

ws.send(
	JSON.stringify({
		type: "plan",
		plan: {
			id: planId,
			goal: "phase 5 fail",
			tasks: [
				{
					id: t1,
					description: "always fails",
					requires: ["coding"],
					depends_on: [],
					context: "",
					max_attempts: 2,
				},
			],
		},
	}),
);

const start = Date.now();
let result;
while (Date.now() - start < 10000) {
	result = seen.find((m) => m.type === "plan.failed" || m.type === "plan.complete");
	if (result) break;
	await new Promise((r) => setTimeout(r, 100));
}

if (!result) {
	console.error(`FAIL: no terminal message after 10s. seen=${JSON.stringify(seen)}`);
	process.exit(1);
}

if (result.type !== "plan.failed") {
	console.error(`FAIL: expected plan.failed, got ${result.type}`);
	process.exit(1);
}

console.log(`PASS: plan.failed received via PortWorker fail path: ${result.reason}`);
ws.close();
process.exit(0);
