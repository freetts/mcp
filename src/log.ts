// The request log: one JSON line per event in STATE_DIR/log/<date>.jsonl, kept 30 days
// (index.ts prunes it). Hosted server only; nothing is written in local mode.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG } from "./config.js";

export const logLine = (o: Record<string, unknown>): void => {
  if (CONFIG.local) return;
  try { appendFileSync(join(CONFIG.stateDir, "log", `${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n"); } catch { /* never fail a call for a log */ }
};
