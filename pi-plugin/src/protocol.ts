// Frozen contract — do not modify. Shared with Track B (Elixir cluster).

export type Task = {
	id: string;
	description: string;
	requires: string[]; // agent capabilities needed
	depends_on: string[]; // task ids that must complete first
	context: string; // files, constraints, background
	max_attempts: number; // default 3
};

export type Plan = {
	id: string;
	goal: string;
	tasks: Task[];
};

// Pi → Cluster messages
export type RegisterMsg = {
	type: "register";
	agent_id: string;
	capabilities: string[];
};

export type HeartbeatMsg = {
	type: "heartbeat";
	agent_id: string;
	load: number;
	ts: number;
};

export type AcceptMsg = {
	type: "accept";
	agent_id: string;
	task_id: string;
};

export type DeclineMsg = {
	type: "decline";
	agent_id: string;
	task_id: string;
};

export type CompleteMsg = {
	type: "complete";
	agent_id: string;
	task_id: string;
	report: string;
};

export type ErrorMsg = {
	type: "error";
	agent_id: string;
	task_id: string;
	reason: string;
};

export type PlanMsg = {
	type: "plan";
	plan: Plan;
};

export type PiToCluster =
	| RegisterMsg
	| HeartbeatMsg
	| AcceptMsg
	| DeclineMsg
	| CompleteMsg
	| ErrorMsg
	| PlanMsg;

// Cluster → Pi messages
export type TaskOfferMsg = {
	type: "task.offer";
	task: Task;
};

export type TaskGoMsg = {
	type: "task.go";
	task: Task;
};

export type TaskCancelMsg = {
	type: "task.cancel";
	task_id: string;
};

export type TaskProgressMsg = {
	type: "task.progress";
	task_id: string;
	message: string;
};

export type PlanCompleteMsg = {
	type: "plan.complete";
	summary: string;
};

export type PlanFailedMsg = {
	type: "plan.failed";
	task_id: string;
	reason: string;
};

export type ClusterToPi =
	| TaskOfferMsg
	| TaskGoMsg
	| TaskCancelMsg
	| TaskProgressMsg
	| PlanCompleteMsg
	| PlanFailedMsg;

// report.md written by worker Pi after each task
export const REPORT_TEMPLATE = (taskId: string) => `# Task Report: ${taskId}
## What I Did

## Files Modified
- path/to/file — reason

## Result
success

## Issues Encountered
`;
