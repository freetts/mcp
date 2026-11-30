// Long recordings answer before the host gives up (1.5.0, 2026-11-30).
//
// script_to_tracks and dialogue_to_speech can take minutes on a long script.
// ChatGPT closes a tool call after about 125 s (measured on 2026-11-29: three
// closes at 125 s in one session) and sends it again, and every resend started
// the whole recording over beside the first one. Now each recording is a job:
// a call waits up to waitBudget() for it and answers with the files, or with a
// short "still recording" note. The same call made again (same key, same tool,
// same arguments) joins the job that is running instead of starting a second
// one, and gets the files once they are ready.
//
// Jobs live in memory only. After a restart a repeat starts over, and the API's
// own repeat guard hands back the parts already recorded, at no charge.
import { createHash } from "node:crypto";

export interface Progress { done: number; total: number }
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
export interface RecJob<T> {
  key: string; tool: string; started: number; progress: Progress; calls: number;
  promise: Promise<Outcome<T>>; done?: Outcome<T>; finishedAt?: number; delivered?: boolean;
}

const jobs = new Map<string, RecJob<unknown>>();

/** A finished recording answers a repeat of the same call for this long. */
export const KEEP_MS = Number(process.env.REC_KEEP_MS || 60 * 60_000);

/** How long one call waits before it answers "still recording", per host. ChatGPT gives up
 *  at about 125 s, so 95 s leaves room. Claude's longest wait on record is 37 s, so 45 s.
 *  Other clients often use the MCP SDK's 60 s default, so 50 s. */
const WAIT = {
  chatgpt: Number(process.env.REC_WAIT_CHATGPT_MS || 95_000),
  claude: Number(process.env.REC_WAIT_CLAUDE_MS || 45_000),
  other: Number(process.env.REC_WAIT_MS || 50_000),
};
export function waitBudget(c: { platform?: string | null; userAgent?: string }): number {
  const ua = c.userAgent || "";
  if (c.platform === "chatgpt" || /openai-mcp/i.test(ua)) return WAIT.chatgpt;
  if (c.platform === "claude" || /claude/i.test(ua)) return WAIT.claude;
  return WAIT.other;
}

/** Line ends and trailing spaces do not make a different script. */
export const normScript = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();

const stable = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => [k, stable((v as Record<string, unknown>)[k])]));
  }
  return v;
};
/** One recording: the key, the tool and the arguments. The key is hashed in, never kept. */
export const recKey = (apiKey: string, tool: string, args: Record<string, unknown>) =>
  createHash("sha256").update(JSON.stringify(["ftmcp-rec", apiKey, tool, stable(args)])).digest("hex");

/** The job for this recording: the one already running (or finished, not yet collected or kept),
 *  or a new one started now. A failure that was already reported is not joined: the call tries again. */
export function runOrJoin<T>(key: string, tool: string, work: (p: Progress) => Promise<T>): { job: RecJob<T>; joined: boolean } {
  const live = jobs.get(key) as RecJob<T> | undefined;
  if (live && (!live.done || live.done.ok || !live.delivered)) { live.calls++; return { job: live, joined: true }; }
  const job: RecJob<T> = { key, tool, started: Date.now(), progress: { done: 0, total: 0 }, calls: 1, promise: undefined as unknown as Promise<Outcome<T>> };
  job.promise = Promise.resolve().then(() => work(job.progress))
    .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
    .then((d) => { job.done = d; job.finishedAt = Date.now(); return d; });
  jobs.set(key, job as RecJob<unknown>);
  return { job, joined: false };
}

/** The outcome if it arrives within ms, else null (the job keeps running). */
export async function waitFor<T>(job: RecJob<T>, ms: number): Promise<Outcome<T> | null> {
  if (job.done) return job.done;
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((res) => { t = setTimeout(() => res(null), Math.max(0, ms)); });
  try { return await Promise.race([job.promise, timeout]); } finally { clearTimeout(t); }
}

/** The outcome went back to a caller. A failure is then dropped, so the next call starts again. */
export function delivered(job: RecJob<unknown>): void {
  job.delivered = true;
  if (job.done && !job.done.ok && jobs.get(job.key) === job) jobs.delete(job.key);
}

/** "12 of 20 parts done, about 40 seconds left" style facts for the "still recording" note. */
export function progressLine(job: RecJob<unknown>): string {
  const { done, total } = job.progress;
  const ran = Math.round((Date.now() - job.started) / 1000);
  const parts = total > 0 ? `${done} of ${total} parts done` : `started ${ran} seconds ago`;
  if (total > 0 && done > 0 && done < total) {
    const left = Math.round(((Date.now() - job.started) / done) * (total - done) / 1000);
    return `${parts}, about ${left < 90 ? `${Math.max(5, Math.round(left / 5) * 5)} seconds` : `${Math.round(left / 60)} minutes`} left`;
  }
  return parts;
}

export const runningJobs = () => [...jobs.values()].filter((j) => !j.done).length;

/** Finished jobs go after KEEP_MS; a job still running after two hours is dropped from memory. */
export function startRecJobReaper(): void {
  setInterval(() => {
    const now = Date.now();
    for (const [k, j] of jobs) {
      if ((j.finishedAt && now - j.finishedAt > KEEP_MS) || (!j.done && now - j.started > 2 * 3600_000)) jobs.delete(k);
    }
  }, 5 * 60_000).unref();
}

/** For tests: forget every job. */
export function _resetRecJobs(): void { jobs.clear(); }
