// FreeTTS MCP server. One process, Streamable HTTP, stateless: every request
// builds a server bound to the caller (anonymous, or a FreeTTS API key from a
// header or from an access token we issued) and answers it.
import express, { type Request, type Response, type NextFunction } from "express";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { PRIVACY_HTML } from "./privacy.js";
import { join } from "node:path";
import { CONFIG, MCP_PATH, RESOURCE } from "./config.js";
import { loadStore } from "./store.js";
import { startAudioReaper, storedPath, storedZipPath, storedTextPath, TEXT_TYPES, type TextExt } from "./audio.js";
import { startJobReaper } from "./jobs.js";
import { startRecJobReaper } from "./recjobs.js";
import { logLine } from "./log.js";
import { mountOAuth, keyFromAccessToken, wwwAuthenticate } from "./oauth.js";
import { PROTECTED_TOOLS, platformSpent, type Caller } from "./tools.js";
import { createServer } from "./server.js";
import { overLimit, platformOf } from "./limits.js";
import { usage, ApiError } from "./freetts.js";
import pkg from "../package.json" with { type: "json" };

loadStore();
startAudioReaper();
startJobReaper();
startRecJobReaper();
mkdirSync(join(CONFIG.stateDir, "log"), { recursive: true });
// Request logs are kept 30 days (the privacy notice says so): older daily files are deleted.
const pruneLogs = () => { const cut = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10); try { for (const f of readdirSync(join(CONFIG.stateDir, "log"))) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cut) unlinkSync(join(CONFIG.stateDir, "log", f)); } catch { /* never fail on cleanup */ } };
pruneLogs(); setInterval(pruneLogs, 6 * 3_600_000).unref();

const app = express();
app.set("trust proxy", true);
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));
app.use((_q, res, next) => { res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, x-api-key"); res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS"); res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate"); next(); });
app.options("/{*path}", (_q, res) => res.sendStatus(204));

mountOAuth(app);

// The logo, for clients that show one next to the server (same host as the server, as the spec asks).
const ASSETS = fileURLToPath(new URL("../assets/", import.meta.url));
app.get("/icon-:size.png", (req: Request, res: Response) => { if (!["128", "256", "512"].includes(String(req.params.size))) return res.status(404).end(); res.setHeader("Cache-Control", "public, max-age=86400"); res.sendFile(`icon-${req.params.size}.png`, { root: ASSETS }, (err) => { if (err && !res.headersSent) res.status(404).end(); }); });

app.get("/privacy", (_q, res) => { res.setHeader("Cache-Control", "public, max-age=3600"); res.type("html").send(PRIVACY_HTML); });
app.get("/robots.txt", (_q, res) => res.type("text/plain").send(["User-agent: *", "Allow: /privacy", "Disallow: /", ""].join(String.fromCharCode(10))));
app.get(["/health", "/mcp/health"], (_q, res) => res.json({ ok: true, name: pkg.name, version: pkg.version, mcp: RESOURCE }));

// One pixel the in-chat player loads once per view, carrying what its host gave
// it (tool input yes/no, result _meta yes/no, globals, sizes). Logged, no content.
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
app.get("/diag.gif", (req: Request, res: Response) => {
  const q: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.query)) q[k.slice(0, 16)] = String(v).slice(0, 200);
  logLine({ ev: "widget", ...q, ip: (req.headers["cf-connecting-ip"] as string || req.ip || "").toString().slice(0, 48) });
  res.setHeader("Cache-Control", "no-store"); res.setHeader("Content-Type", "image/gif"); res.end(GIF);
});

// Free-tier audio, one hour
app.get("/audio/:file", (req: Request, res: Response) => {
  const name = String(req.params.file);
  // A ZIP of many clips (batch_text_to_speech), kept a day.
  if (name.endsWith(".zip")) {
    const z = storedZipPath(name.replace(/\.zip$/, ""));
    if (!z) return res.status(404).end();
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="freetts-clips-${name.slice(0, 8)}.zip"`);
    return res.sendFile(z, (err) => { if (err && !res.headersSent) res.status(404).json({ error: "This ZIP has expired (a ZIP of clips is kept one day). Each clip still works at its own link." }); });
  }
  const p = storedPath(name.replace(/\.mp3$/, ""));
  if (!p) return res.status(404).end();
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.setHeader("Content-Type", "audio/mpeg");
  res.sendFile(p, (err) => { if (err && !res.headersSent) res.status(404).json({ error: "This free-tier file has expired (files without a key are kept one hour)." }); });
});

// Transcripts and subtitles from transcribe_audio, one day.
app.get("/transcripts/:file", (req: Request, res: Response) => {
  const m = /^([0-9a-f-]{36})\.(txt|srt|vtt)$/.exec(String(req.params.file));
  const p = m ? storedTextPath(m[1], m[2]) : null;
  if (!m || !p) return res.status(404).end();
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.setHeader("Content-Type", TEXT_TYPES[m[2] as TextExt]);
  res.setHeader("X-Robots-Tag", "noindex");
  // The same name the tool result gives the file.
  res.setHeader("Content-Disposition", `attachment; filename="freetts-${m[2] === "txt" ? "transcript" : "subtitles"}-${m[1].slice(0, 8)}.${m[2]}"`);
  res.sendFile(p, (err) => { if (err && !res.headersSent) res.status(404).json({ error: "This file has expired (transcripts and subtitles are kept one day). Transcribe the recording again to get a new one." }); });
});

const clientIp = (req: Request) => (req.headers["cf-connecting-ip"] as string || "").trim() || (req.headers["x-real-ip"] as string || "").trim() || (req.ip || "0.0.0.0").replace(/^::ffff:/, "");

const keyPlans = new Map<string, { plan: string; at: number }>();
const planLookups = new Map<string, Promise<string | null | undefined>>();
/** The key's plan from the FreeTTS API: the plan, null when the key is not accepted, undefined when the API could not answer. One lookup per key at a time. */
function lookupPlan(key: string): Promise<string | null | undefined> {
  let p = planLookups.get(key);
  if (!p) {
    p = usage(key).then(
      (u) => { keyPlans.set(key, { plan: u.plan, at: Date.now() }); return u.plan; },
      (e) => { if (e instanceof ApiError && e.status === 401) { keyPlans.delete(key); return null; } return undefined; },
    ).finally(() => planLookups.delete(key));
    planLookups.set(key, p);
  }
  return p;
}
// A key's plan is looked up again once it is 30 seconds old, so an upgrade or a
// cancel counts at once. A paid plan answers straight away and is refreshed
// behind the request; a free one (or none known) is checked first, so the very
// next request after an upgrade has the new plan. If the API cannot answer, the
// last known plan is used. `hint` is the plan an access token was issued with.
const PLAN_FRESH_MS = 30_000;
async function planForKey(key: string, hint?: string): Promise<string | null> {
  const c = keyPlans.get(key);
  if (c && Date.now() - c.at < PLAN_FRESH_MS) return c.plan;
  const known = c?.plan ?? hint;
  if (known && known !== "free") { void lookupPlan(key); return known; }
  const got = await lookupPlan(key);
  return got === undefined ? known ?? null : got;
}

/** Who is calling: an API key (header or bearer), a token we issued, or nobody. */
async function resolveCaller(req: Request): Promise<{ caller: Caller; badToken: boolean }> {
  const ip = clientIp(req);
  const platform = platformOf(ip);
  const ua = String(req.headers["user-agent"] || "").slice(0, 120);
  const auth = String(req.headers.authorization || "");
  let key = String(req.headers["x-api-key"] || "").trim();
  let badToken = false;
  if (!key && auth.startsWith("Bearer ")) {
    const tok = auth.slice(7).trim();
    if (/^ft_live_/.test(tok)) key = tok;
    else if (tok) {
      const k = await keyFromAccessToken(tok);
      // The plan inside the token is from when it was issued, up to an hour ago: the key's current plan wins.
      if (k) return { caller: { kind: "key", apiKey: k.apiKey, plan: (await planForKey(k.apiKey, k.plan)) ?? k.plan, ip, userAgent: ua, platform }, badToken: false };
      badToken = true;
    }
  }
  if (key) {
    // Guessing keys: a handful of wrong ones per address, then nothing is checked for a while.
    if (!keyPlans.has(key) && overLimit("keycheck", ip, platform ? 3000 : 30, 600_000)) return { caller: { kind: "anon", ip, userAgent: ua, platform }, badToken: true };
    const plan = await planForKey(key);
    if (plan) return { caller: { kind: "key", apiKey: key, plan, ip, userAgent: ua, platform }, badToken: false };
    badToken = true;
  }
  return { caller: { kind: "anon", ip, userAgent: ua, platform }, badToken };
}

const callsProtected = (body: unknown): string | null => {
  for (const m of Array.isArray(body) ? body : [body]) {
    const msg = m as { method?: string; params?: { name?: string } };
    if (msg?.method === "tools/call" && msg.params?.name && PROTECTED_TOOLS.has(msg.params.name)) return msg.params.name;
  }
  return null;
};

async function handleMcp(req: Request, res: Response): Promise<void> {
  // This server always answers in plain JSON, so a client that only accepts JSON (or says nothing),
  // like OpenAI's plugin checker, is served instead of refused with 406.
  if (req.method === "POST") {
    const acc = String(req.headers.accept || "");
    if (!/text\/event-stream/.test(acc) || !/application\/json|\*\/\*/.test(acc)) req.headers.accept = "application/json, text/event-stream";
  }
  if (overLimit("mcp", clientIp(req), platformOf(clientIp(req)) ? 6000 : 180, 60_000)) { res.status(429).set("Retry-After", "60").json({ jsonrpc: "2.0", error: { code: -32000, message: "Too many requests from this address. Wait a minute." }, id: null }); return; }
  const { caller, badToken } = await resolveCaller(req);
  let protectedTool = req.method === "POST" ? callsProtected(req.body) : null;
  // On claude.ai and ChatGPT every guest shares the platform's allowance; once it is spent,
  // making audio asks the person to connect their own (free) account instead.
  if (!protectedTool && req.method === "POST" && platformSpent(caller)) {
    const wantsAudio = (Array.isArray(req.body) ? req.body : [req.body]).some((m: { method?: string; params?: { name?: string } }) => m?.method === "tools/call" && m.params?.name === "text_to_speech");
    if (wantsAudio) protectedTool = "text_to_speech";
  }
  // Sign-in only for the tools that need an account: a transport-level 401
  // makes Claude and other clients show their Connect flow, then retry.
  if ((protectedTool && caller.kind !== "key") || (badToken && req.method === "POST")) {
    res.status(401).set("WWW-Authenticate", wwwAuthenticate(protectedTool ? `Sign in to FreeTTS to use ${protectedTool}` : "The token was not accepted; connect again")).json({ error: "invalid_token", error_description: protectedTool ? `Sign in to FreeTTS to use ${protectedTool}` : "The token was not accepted" });
    logLine({ ev: "auth_required", tool: protectedTool, ip: caller.ip, ua: caller.userAgent });
    return;
  }
  const server = createServer(caller);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const t0 = Date.now();
  res.on("finish", () => {
    if (req.method !== "POST") return;
    for (const m of Array.isArray(req.body) ? req.body : [req.body]) {
      const msg = m as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (msg?.method === "tools/call") logLine({ ev: "call", tool: msg.params?.name, kind: caller.kind, plan: caller.plan || null, platform: caller.platform || undefined, chars: typeof msg.params?.arguments?.text === "string" ? (msg.params.arguments.text as string).length : undefined, status: res.statusCode, ms: Date.now() - t0, ip: caller.ip, ua: caller.userAgent });
      else if (msg?.method === "initialize") logLine({ ev: "initialize", client: (msg.params as { clientInfo?: { name?: string; version?: string } })?.clientInfo || null, kind: caller.kind, platform: caller.platform || undefined, ip: caller.ip, ua: caller.userAgent });
      // Every other request by name (resources/read and the like), so host behaviour around the player can be traced. No content is logged.
      else if (msg?.method) logLine({ ev: "rpc", method: msg.method, uri: typeof (msg.params as { uri?: unknown })?.uri === "string" ? (msg.params as { uri: string }).uri : undefined, kind: caller.kind, platform: caller.platform || undefined, status: res.statusCode, bytes: Number(res.getHeader("content-length")) || undefined, ip: caller.ip, ua: caller.userAgent });
    }
  });
  // A tool call the client closed before the answer (a host's time limit). "finish" never fires for
  // these, so they used to leave no line at all; nginx logs them as 499.
  res.on("close", () => {
    if (req.method !== "POST" || res.writableFinished) return;
    for (const m of Array.isArray(req.body) ? req.body : [req.body]) {
      const msg = m as { method?: string; params?: { name?: string } };
      if (msg?.method === "tools/call") logLine({ ev: "call_abandoned", tool: msg.params?.name, kind: caller.kind, plan: caller.plan || null, platform: caller.platform || undefined, ms: Date.now() - t0, ip: caller.ip, ua: caller.userAgent });
    }
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
  res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
}

// A person opening the address in a browser gets the documentation.
app.get("/", (_q, res) => res.redirect(302, `${CONFIG.siteUrl}/developers/mcp`));
app.all(MCP_PATH, (req, res) => {
  if (req.method === "GET") {
    // People get the documentation; clients asking for a standalone notification stream get 405, since this server is stateless and never pushes.
    if (req.accepts(["text/event-stream", "text/html"]) === "text/html") return res.redirect(302, `${CONFIG.siteUrl}/developers/mcp`);
    res.setHeader("Allow", "POST, OPTIONS"); return res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This server is stateless: send JSON-RPC by POST." }, id: null });
  }
  if (req.method === "DELETE") { res.setHeader("Allow", "POST, OPTIONS"); return res.status(405).end(); }
 handleMcp(req, res).catch((e) => { console.error("mcp", e); if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }); }); });

app.use((err: Error & { type?: string; status?: number }, _q: Request, res: Response, _n: NextFunction) => {
  // A body that is not JSON is the caller's mistake: JSON-RPC's parse error, not a server error.
  if (err.type === "entity.parse.failed") return void res.status(400).json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error: the body is not valid JSON." }, id: null });
  if (err.type === "entity.too.large") return void res.status(413).json({ jsonrpc: "2.0", error: { code: -32600, message: "Request too large." }, id: null });
  console.error(err); if (!res.headersSent) res.status(500).json({ error: "server_error" });
});

app.listen(CONFIG.port, CONFIG.host, () => console.log(`freetts mcp ${pkg.version} on ${CONFIG.host}:${CONFIG.port} -> ${RESOURCE}`));
