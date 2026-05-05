// Phase 3.3 verify: after restart, a fresh agent should immediately be
// offered the leftover task `t33b-l2bb97` that was in the queue per DETS.

import WebSocket from "ws";

const URL = "ws://localhost:4000";
const ws = new WebSocket(URL);
const seen = [];
ws.on("message", (d) => seen.push(JSON.parse(d.toString())));
await new Promise((r) => ws.once("open", r));

const agentId = "agent33-verify-" + Math.random().toString(36).slice(2, 6);
ws.send(JSON.stringify({ type: "register", agent_id: agentId, capabilities: ["coding"] }));

const start = Date.now();
let offer;
while (Date.now() - start < 4000) {
	offer = seen.find((m) => m.type === "task.offer");
	if (offer) break;
	await new Promise((r) => setTimeout(r, 100));
}

if (!offer) {
	console.error("FAIL: no offer received after restart — state was not restored");
	process.exit(1);
}

console.log(`PASS: received offer for ${offer.task.id} after cluster restart`);
ws.close();
process.exit(0);
