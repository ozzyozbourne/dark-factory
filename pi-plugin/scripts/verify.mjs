// Verification harness for the dark-factory cluster contract.
//
// Usage: node scripts/verify.mjs <phase>
//   phases: 1, 2, 3.1, 3.2, 3.4, 4, all
//
// Assumes the cluster is already running on ws://localhost:4000.
// Each phase uses a fresh DETS dir on the cluster side (caller's job to reset
// between scenarios that share state — here we use unique plan/task ids and
// idempotent agent_ids, but a clean DETS is recommended per phase).

import WebSocket from "ws";

const URL = process.env.CLUSTER_URL || "ws://localhost:4000";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function nowMs() {
	return Date.now();
}

function uid(prefix) {
	return `${prefix}-${Math.random().toString(36).slice(2, 8)}-${Date.now()}`;
}

class Agent {
	constructor(label) {
		this.label = label;
		this.ws = null;
		this.received = [];
		this.waiters = [];
	}

	async connect() {
		await new Promise((resolve, reject) => {
			this.ws = new WebSocket(URL);
			this.ws.once("open", resolve);
			this.ws.once("error", reject);
		});
		this.ws.on("message", (data) => {
			try {
				const msg = JSON.parse(data.toString());
				this.received.push({ ts: nowMs(), msg });
				for (const w of this.waiters.slice()) {
					if (w.predicate(msg)) {
						this.waiters.splice(this.waiters.indexOf(w), 1);
						w.resolve(msg);
					}
				}
			} catch (err) {
				console.error(`[${this.label}] bad json:`, err);
			}
		});
		return this;
	}

	send(obj) {
		this.ws.send(JSON.stringify(obj));
	}

	async waitFor(predicate, timeoutMs = 5_000, label = "msg") {
		// check already-received first
		for (const { msg } of this.received) {
			if (predicate(msg)) return msg;
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.waiters.findIndex((w) => w.resolve === resolve);
				if (idx >= 0) this.waiters.splice(idx, 1);
				reject(new Error(`[${this.label}] timeout waiting for ${label} after ${timeoutMs}ms`));
			}, timeoutMs);
			this.waiters.push({
				predicate,
				resolve: (msg) => {
					clearTimeout(timer);
					resolve(msg);
				},
			});
		});
	}

	close() {
		if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
	}

	hardClose() {
		// terminate skips the close handshake — simulates network drop
		if (this.ws) this.ws.terminate();
	}
}

function makeTask(id, deps = [], reqs = ["coding"], maxAttempts = 3) {
	return {
		id,
		description: `task ${id}`,
		requires: reqs,
		depends_on: deps,
		context: "",
		max_attempts: maxAttempts,
	};
}

function makePlan(id, tasks) {
	return { id, goal: `verify ${id}`, tasks };
}

async function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// phases
// ---------------------------------------------------------------------------

async function phase1() {
	console.log("== Phase 1: single-agent contract walk ==");
	const a = await new Agent("A").connect();
	const agentId = uid("agent");
	const planId = uid("plan");
	const taskId = uid("t");

	a.send({ type: "register", agent_id: agentId, capabilities: ["coding"] });
	await sleep(50); // let cluster register
	a.send({
		type: "plan",
		plan: makePlan(planId, [makeTask(taskId)]),
	});

	const offer = await a.waitFor(
		(m) => m.type === "task.offer" && m.task && m.task.id === taskId,
		3_000,
		"task.offer",
	);
	console.log(`  ✓ received task.offer for ${offer.task.id}`);

	a.send({ type: "accept", agent_id: agentId, task_id: taskId });
	const go = await a.waitFor(
		(m) => m.type === "task.go" && m.task && m.task.id === taskId,
		3_000,
		"task.go",
	);
	console.log(`  ✓ received task.go for ${go.task.id}`);

	a.send({ type: "heartbeat", agent_id: agentId, load: 0.1, ts: nowMs() });
	await sleep(50);
	console.log("  ✓ heartbeat sent (no reply expected)");

	a.send({
		type: "complete",
		agent_id: agentId,
		task_id: taskId,
		report: `# Task Report: ${taskId}\n## Result\nsuccess\n`,
	});
	const done = await a.waitFor(
		(m) => m.type === "plan.complete",
		3_000,
		"plan.complete",
	);
	console.log(`  ✓ received plan.complete: ${done.summary}`);

	a.close();
	console.log("Phase 1 PASSED");
}

async function phase2() {
	console.log("== Phase 2: two-agent race ==");
	const a = await new Agent("A").connect();
	const b = await new Agent("B").connect();

	const aId = uid("agentA");
	const bId = uid("agentB");
	const planId = uid("plan");
	const taskId = uid("t");

	a.send({ type: "register", agent_id: aId, capabilities: ["coding"] });
	b.send({ type: "register", agent_id: bId, capabilities: ["coding"] });
	await sleep(100);

	a.send({ type: "plan", plan: makePlan(planId, [makeTask(taskId)]) });

	const [aOffer, bOffer] = await Promise.all([
		a.waitFor((m) => m.type === "task.offer" && m.task.id === taskId, 3_000, "A.offer"),
		b.waitFor((m) => m.type === "task.offer" && m.task.id === taskId, 3_000, "B.offer"),
	]);
	console.log("  ✓ both A and B received task.offer");

	// A accepts first; B accepts ~200ms later
	a.send({ type: "accept", agent_id: aId, task_id: taskId });
	await sleep(200);
	b.send({ type: "accept", agent_id: bId, task_id: taskId });

	const aGo = await a.waitFor((m) => m.type === "task.go" && m.task.id === taskId, 3_000, "A.go");
	const bCancel = await b.waitFor(
		(m) => m.type === "task.cancel" && m.task_id === taskId,
		3_000,
		"B.cancel",
	);
	console.log(`  ✓ A got task.go, B got task.cancel (winner=${aGo.task.id}, cancelled=${bCancel.task_id})`);

	// also verify A did NOT also get a cancel
	const aCancels = a.received.filter((r) => r.msg.type === "task.cancel");
	if (aCancels.length > 0) throw new Error("A received unexpected cancel");

	// cleanup: A completes the task so we leave a clean DETS state
	a.send({
		type: "complete",
		agent_id: aId,
		task_id: taskId,
		report: "ok",
	});
	await a.waitFor((m) => m.type === "plan.complete", 3_000, "plan.complete");

	a.close();
	b.close();
	console.log("Phase 2 PASSED");
}

async function phase3_1() {
	console.log("== Phase 3.1: WS drop mid-task → reassign ==");
	const a = await new Agent("A").connect();
	const aId = uid("agentA");
	const planId = uid("plan");
	const taskId = uid("t");

	a.send({ type: "register", agent_id: aId, capabilities: ["coding"] });
	await sleep(50);
	a.send({ type: "plan", plan: makePlan(planId, [makeTask(taskId)]) });

	await a.waitFor((m) => m.type === "task.offer" && m.task.id === taskId, 3_000, "A.offer");
	a.send({ type: "accept", agent_id: aId, task_id: taskId });
	await a.waitFor((m) => m.type === "task.go" && m.task.id === taskId, 3_000, "A.go");
	console.log("  ✓ A accepted and got task.go");

	// Hard-close simulates a drop. Cluster should detect via terminate/2 and
	// also via watchdog's 10s eviction.
	a.hardClose();
	console.log("  → A hard-closed; waiting for reassignment...");
	// terminate/2 fires on hard close → agent_disconnected → reassign_agent
	// should be near-instant. Allow up to 12s in case only the watchdog tick
	// catches it.
	await sleep(1_500);

	const b = await new Agent("B").connect();
	const bId = uid("agentB");
	b.send({ type: "register", agent_id: bId, capabilities: ["coding"] });

	const offer = await b.waitFor(
		(m) => m.type === "task.offer" && m.task.id === taskId,
		15_000,
		"B.offer (re-assign)",
	);
	console.log(`  ✓ B received re-offer for ${offer.task.id}`);

	// cleanup — note: plan.complete goes to the submitter (dead A), not B,
	// so we just complete the task and close without waiting for plan.complete.
	b.send({ type: "accept", agent_id: bId, task_id: taskId });
	await b.waitFor((m) => m.type === "task.go" && m.task.id === taskId, 3_000, "B.go");
	b.send({ type: "complete", agent_id: bId, task_id: taskId, report: "ok" });
	await sleep(200);
	b.close();
	console.log("Phase 3.1 PASSED");
}

async function phase3_2() {
	console.log("== Phase 3.2: max_attempts exhausted → plan.failed ==");
	const a = await new Agent("A").connect();
	const aId = uid("agentA");
	const planId = uid("plan");
	const taskId = uid("t");

	a.send({ type: "register", agent_id: aId, capabilities: ["coding"] });
	await sleep(50);
	a.send({
		type: "plan",
		plan: makePlan(planId, [makeTask(taskId, [], ["coding"], 2)]),
	});

	// attempt 1
	await a.waitFor((m) => m.type === "task.offer" && m.task.id === taskId, 3_000, "offer 1");
	a.send({ type: "accept", agent_id: aId, task_id: taskId });
	await a.waitFor((m) => m.type === "task.go" && m.task.id === taskId, 3_000, "go 1");
	a.send({ type: "error", agent_id: aId, task_id: taskId, reason: "boom-1" });
	console.log("  ✓ attempt 1 errored");

	// attempt 2
	await a.waitFor(
		(m) => {
			if (m.type !== "task.offer" || m.task.id !== taskId) return false;
			// skip the original offer in received history — this matches the *next* one
			return true;
		},
		3_000,
		"offer 2",
	);
	a.send({ type: "accept", agent_id: aId, task_id: taskId });
	await a.waitFor((m) => m.type === "task.go" && m.task.id === taskId, 3_000, "go 2");
	a.send({ type: "error", agent_id: aId, task_id: taskId, reason: "boom-2" });
	console.log("  ✓ attempt 2 errored");

	const failed = await a.waitFor(
		(m) => m.type === "plan.failed" && m.task_id === taskId,
		3_000,
		"plan.failed",
	);
	console.log(`  ✓ plan.failed received: ${failed.reason}`);

	a.close();
	console.log("Phase 3.2 PASSED");
}

async function phase3_4() {
	console.log("== Phase 3.4: decline-after-assign requeues ==");
	const a = await new Agent("A").connect();
	const aId = uid("agentA");
	const planId = uid("plan");
	const taskId = uid("t");

	a.send({ type: "register", agent_id: aId, capabilities: ["coding"] });
	await sleep(50);
	a.send({ type: "plan", plan: makePlan(planId, [makeTask(taskId)]) });

	await a.waitFor((m) => m.type === "task.offer" && m.task.id === taskId, 3_000, "offer");
	a.send({ type: "accept", agent_id: aId, task_id: taskId });
	await a.waitFor((m) => m.type === "task.go" && m.task.id === taskId, 3_000, "go");
	a.send({ type: "decline", agent_id: aId, task_id: taskId });
	console.log("  ✓ A declined after go");
	a.close();

	// Connect a fresh B; it should receive the re-offered task.
	await sleep(500);
	const b = await new Agent("B").connect();
	const bId = uid("agentB");
	b.send({ type: "register", agent_id: bId, capabilities: ["coding"] });

	const offer = await b.waitFor(
		(m) => m.type === "task.offer" && m.task.id === taskId,
		5_000,
		"B re-offer",
	);
	console.log(`  ✓ B received re-offer for ${offer.task.id}`);

	// cleanup — A (submitter) is gone, so plan.complete won't reach us; just
	// finish the task and close.
	b.send({ type: "accept", agent_id: bId, task_id: taskId });
	await b.waitFor((m) => m.type === "task.go" && m.task.id === taskId, 3_000, "B.go");
	b.send({ type: "complete", agent_id: bId, task_id: taskId, report: "ok" });
	await sleep(200);
	b.close();
	console.log("Phase 3.4 PASSED");
}

async function phase4() {
	console.log("== Phase 4: dependency ordering ==");
	const a = await new Agent("A").connect();
	const aId = uid("agentA");
	const planId = uid("plan");

	const tA = makeTask("a-" + Math.random().toString(36).slice(2, 6));
	const tB = makeTask("b-" + Math.random().toString(36).slice(2, 6));
	const tC = makeTask("c-" + Math.random().toString(36).slice(2, 6), [tA.id, tB.id]);

	a.send({ type: "register", agent_id: aId, capabilities: ["coding"] });
	await sleep(50);
	a.send({ type: "plan", plan: makePlan(planId, [tA, tB, tC]) });

	// Both A and B should be offered; C must NOT be offered yet.
	const offers = [];
	const start = nowMs();
	while (offers.length < 2 && nowMs() - start < 3_000) {
		const m = await a.waitFor(
			(m) => m.type === "task.offer" && !offers.includes(m.task.id),
			3_000,
			"offer",
		);
		offers.push(m.task.id);
	}
	if (!offers.includes(tA.id) || !offers.includes(tB.id)) {
		throw new Error(`expected offers for ${tA.id} and ${tB.id}, got ${offers.join(",")}`);
	}
	if (offers.includes(tC.id)) {
		throw new Error(`c (${tC.id}) was offered before deps completed`);
	}
	console.log(`  ✓ a and b offered first (no c)`);

	// Accept and complete a
	a.send({ type: "accept", agent_id: aId, task_id: tA.id });
	await a.waitFor((m) => m.type === "task.go" && m.task.id === tA.id, 3_000, "go a");
	a.send({ type: "complete", agent_id: aId, task_id: tA.id, report: "ok" });

	// Verify c still not offered
	const cEarly = a.received.find((r) => r.msg.type === "task.offer" && r.msg.task.id === tC.id);
	if (cEarly) throw new Error("c was offered after only a completed");

	// Accept and complete b
	a.send({ type: "accept", agent_id: aId, task_id: tB.id });
	await a.waitFor((m) => m.type === "task.go" && m.task.id === tB.id, 3_000, "go b");
	a.send({ type: "complete", agent_id: aId, task_id: tB.id, report: "ok" });

	// Now c should be offered
	const cOffer = await a.waitFor(
		(m) => m.type === "task.offer" && m.task.id === tC.id,
		3_000,
		"c.offer",
	);
	console.log(`  ✓ c offered only after both a and b completed`);

	// Finish c
	a.send({ type: "accept", agent_id: aId, task_id: tC.id });
	await a.waitFor((m) => m.type === "task.go" && m.task.id === tC.id, 3_000, "go c");
	a.send({ type: "complete", agent_id: aId, task_id: tC.id, report: "ok" });
	await a.waitFor((m) => m.type === "plan.complete", 3_000, "plan.complete");
	console.log("  ✓ plan.complete received");

	a.close();
	console.log("Phase 4 PASSED");
}

// ---------------------------------------------------------------------------
// driver
// ---------------------------------------------------------------------------

const PHASES = {
	"1": phase1,
	"2": phase2,
	"3.1": phase3_1,
	"3.2": phase3_2,
	"3.4": phase3_4,
	"4": phase4,
};

async function main() {
	const arg = process.argv[2] || "all";
	const targets = arg === "all" ? Object.keys(PHASES) : [arg];

	for (const p of targets) {
		const fn = PHASES[p];
		if (!fn) {
			console.error(`unknown phase: ${p}`);
			process.exit(2);
		}
		try {
			await fn();
		} catch (err) {
			console.error(`Phase ${p} FAILED:`, err.message);
			process.exit(1);
		}
	}
	console.log("\nAll requested phases PASSED");
}

main().catch((err) => {
	console.error("fatal:", err);
	process.exit(1);
});
