// Phase 5 negative: submit a plan that the slow-pi stub will execute.
// Kill the slow-pi process; PortWorker should detect the port crash, mark
// the task as failed, retry (max_attempts=2), then emit plan.failed.

import WebSocket from "ws";
import { execSync } from "node:child_process";

const URL = "ws://localhost:4000";
const ws = new WebSocket(URL);
const seen = [];
ws.on("message", (d) => seen.push(JSON.parse(d.toString())));
await new Promise((r) => ws.once("open", r));

const planId = "p5c-" + Math.random().toString(36).slice(2, 6);
const t1 = "t5c-" + Math.random().toString(36).slice(2, 6);

ws.send(
	JSON.stringify({
		type: "plan",
		plan: {
			id: planId,
			goal: "phase 5 crash",
			tasks: [
				{
					id: t1,
					description: "headless task that will be killed",
					requires: ["coding"],
					depends_on: [],
					context: "",
					max_attempts: 2,
				},
			],
		},
	}),
);

function killStubs() {
	try {
		const pids = execSync(`pgrep -f slow-pi.sh || true`).toString().trim().split("\n").filter(Boolean);
		for (const pid of pids) {
			console.log(`  → killing slow-pi pid=${pid}`);
			try {
				execSync(`kill -9 ${pid}`);
			} catch {}
		}
		return pids.length;
	} catch {
		return 0;
	}
}

// Loop: every 500ms, kill any slow-pi child until we receive plan.failed.
const start = Date.now();
let killCount = 0;
while (Date.now() - start < 30000) {
	const failed = seen.find((m) => m.type === "plan.failed" && m.task_id === t1);
	if (failed) {
		console.log(`PASS: plan.failed received after ${killCount} kill(s): ${failed.reason}`);
		// Confirm no orphaned slow-pi process
		await new Promise((r) => setTimeout(r, 500));
		const orphans = execSync(`pgrep -f slow-pi.sh || true`).toString().trim();
		if (orphans) {
			console.error(`FAIL: orphaned slow-pi pids: ${orphans}`);
			process.exit(1);
		}
		console.log("PASS: no orphaned slow-pi processes");
		ws.close();
		process.exit(0);
	}
	const killed = killStubs();
	killCount += killed;
	await new Promise((r) => setTimeout(r, 500));
}

console.error(`FAIL: no plan.failed within 30s. seen=${JSON.stringify(seen)}`);
process.exit(1);
