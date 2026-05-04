import fs from "fs";
import os from "os";
import path from "path";

export type Config = {
  mode: "local" | "distributed";
  cluster_url?: string;
  capabilities: string[];
  max_attempts: number;
  task_timeout_ms: number;
  concurrency: number;
};

const DEFAULTS: Config = {
  mode: "local",
  capabilities: ["coding", "debugging", "testing"],
  max_attempts: 3,
  task_timeout_ms: 300000,
  concurrency: 4,
};

function validate(cfg: Config): void {
  if (cfg.mode === "distributed" && !cfg.cluster_url) {
    throw new Error(
      'Config error: mode is "distributed" but cluster_url is missing or empty.'
    );
  }

  if (cfg.cluster_url !== undefined && cfg.cluster_url !== "") {
    if (!cfg.cluster_url.startsWith("ws://") && !cfg.cluster_url.startsWith("wss://")) {
      throw new Error(
        `Config error: cluster_url must start with "ws://" or "wss://", got: "${cfg.cluster_url}"`
      );
    }
  }

  if (cfg.max_attempts < 1) {
    throw new Error(
      `Config error: max_attempts must be >= 1, got: ${cfg.max_attempts}`
    );
  }

  if (cfg.task_timeout_ms < 1000) {
    throw new Error(
      `Config error: task_timeout_ms must be >= 1000, got: ${cfg.task_timeout_ms}`
    );
  }
}

function readConfigFile(filePath: string): Partial<Config> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(raw) as Partial<Config>;
  } catch {
    return null;
  }
}

export function loadConfig(): Config {
  const candidates = [
    path.join(process.cwd(), ".pi", "orchestrator.json"),
    path.join(os.homedir(), ".pi", "agent", "orchestrator.json"),
  ];

  let partial: Partial<Config> | null = null;
  for (const candidate of candidates) {
    partial = readConfigFile(candidate);
    if (partial !== null) break;
  }

  const cfg: Config = { ...DEFAULTS, ...(partial ?? {}) };

  validate(cfg);

  return cfg;
}
