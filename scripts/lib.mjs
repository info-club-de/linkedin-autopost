// Shared helpers: settings file, LinkedIn API calls, token handling, text checks, schedule, hooks.
// No dependencies beyond Node 20+.

import { readFileSync, writeFileSync, renameSync, existsSync, chmodSync, realpathSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve, join, isAbsolute, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const API = "https://api.linkedin.com";
export const OAUTH = "https://www.linkedin.com/oauth/v2";
export const MAX_CHARS = 3000; // LinkedIn's limit for the text of a post
const DAY = 86_400_000;
const KEY = /^LINKEDIN_[A-Z0-9_]+$/;
const SECRET_KEYS = ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_REFRESH_TOKEN", "LINKEDIN_CLIENT_SECRET"];

// ---------- settings file (.env) ----------

export function envFile() {
  return resolve(process.env.LINKEDIN_ENV_FILE || join(ROOT, ".env"));
}

function unquote(v) {
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) return v.slice(1, -1);
  return v;
}

// Reads only LINKEDIN_* lines, so the file can be a shared .env with other keys. Nothing is executed.
export function readEnvFile(file = envFile()) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && KEY.test(m[1])) out[m[1]] = unquote(m[2].trim());
  }
  return out;
}

// The file wins over the environment, so a token renewed on disk is used even when an old one was exported.
const seenSecrets = new Set(); // every secret value this process has read, so old ones stay redacted too

export function config() {
  const fromEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => KEY.test(k)));
  const cfg = { ...fromEnv, ...readEnvFile() };
  for (const k of SECRET_KEYS) if (cfg[k]) seenSecrets.add(cfg[k]);
  return cfg;
}

// Replaces or appends LINKEDIN_* keys and leaves every other line untouched. Atomic, mode 600.
export function writeEnv(updates, file = envFile()) {
  for (const [k, v] of Object.entries(updates)) {
    if (!KEY.test(k)) throw new Error(`refusing to write ${k}: only LINKEDIN_* keys`);
    if (/[\r\n]/.test(String(v))) throw new Error(`refusing to write ${k}: value contains a line break`);
  }
  const target = existsSync(file) ? realpathSync(file) : file;
  const lines = existsSync(target) ? readFileSync(target, "utf8").split(/\r?\n/) : [];
  if (lines.length && lines.at(-1) === "") lines.pop();
  const done = new Set();
  const out = [];
  for (const line of lines) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=/);
    if (!m || !(m[1] in updates)) { out.push(line); continue; }
    if (!done.has(m[1])) out.push(`${m[1]}=${updates[m[1]]}`); // later duplicates are dropped
    done.add(m[1]);
  }
  for (const [k, v] of Object.entries(updates)) if (!done.has(k)) out.push(`${k}=${v}`);
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, out.join("\n") + "\n", { mode: 0o600, flag: "wx" }); // wx: never through a planted file
  for (const k of SECRET_KEYS) if (updates[k]) seenSecrets.add(String(updates[k]));
  renameSync(tmp, target);
  chmodSync(target, 0o600);
}

export function redact(text, cfg = {}) {
  let s = String(text);
  const values = new Set(seenSecrets);
  for (const k of SECRET_KEYS) if (cfg[k]) values.add(cfg[k]);
  for (const v of values) if (v.length >= 6) s = s.split(v).join("[redacted]");
  return s;
}

// ---------- HTTP ----------

export class ApiError extends Error {
  constructor(message, { status = 0, retryable = false, unknownOutcome = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable; // safe to send again: the request surely created nothing
    this.unknownOutcome = unknownOutcome; // a write may have gone through; never resend blindly
  }
}

const NEVER_CONNECTED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]);

export async function request(method, url, { token, json, form, raw, headers = {}, restli = true, timeoutMs = 60_000 } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (token && restli) h["X-Restli-Protocol-Version"] = "2.0.0";
  let body = raw; // bytes sent as they are (image upload)
  if (json !== undefined) { h["Content-Type"] = "application/json"; body = JSON.stringify(json); }
  if (form !== undefined) { h["Content-Type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(form).toString(); }
  const path = new URL(url).pathname;
  let res;
  try {
    res = await fetch(url, { method, headers: h, body, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const code = e?.cause?.code || e?.code || e?.name;
    if (NEVER_CONNECTED.has(code)) throw new ApiError(`${method} ${path}: no connection (${code})`, { retryable: true });
    throw new ApiError(`${method} ${path}: ${code || e.message} (the request may have reached LinkedIn)`, { unknownOutcome: method !== "GET" });
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = data?.error_description || data?.message || text || res.statusText;
    // 429 and 503 mean "not processed". Any other 5xx on a write may still have created something.
    const write = method !== "GET";
    throw new ApiError(`${method} ${path}: HTTP ${res.status}: ${String(detail).slice(0, 300)}`, {
      status: res.status,
      retryable: [429, 503].includes(res.status) || (!write && res.status >= 500),
      unknownOutcome: write && res.status >= 500 && res.status !== 503,
    });
  }
  return { res, data };
}

// ---------- OAuth and token ----------

export function requireKeys(cfg, keys) {
  const missing = keys.filter((k) => !cfg[k]);
  if (missing.length) throw new Error(`${missing.join(", ")} not set in ${envFile()} (see README "Setup")`);
}

export function tokenUpdates(t, now = Date.now()) {
  const u = { LINKEDIN_ACCESS_TOKEN: t.access_token };
  if (t.expires_in) u.LINKEDIN_TOKEN_EXPIRES_AT = new Date(now + t.expires_in * 1000).toISOString();
  if (t.refresh_token) {
    u.LINKEDIN_REFRESH_TOKEN = t.refresh_token;
    if (t.refresh_token_expires_in) u.LINKEDIN_REFRESH_EXPIRES_AT = new Date(now + t.refresh_token_expires_in * 1000).toISOString();
  }
  return u;
}

export async function exchangeToken(cfg, params) {
  requireKeys(cfg, ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"]);
  const { data } = await request("POST", `${OAUTH}/accessToken`, {
    form: { ...params, client_id: cfg.LINKEDIN_CLIENT_ID, client_secret: cfg.LINKEDIN_CLIENT_SECRET },
  });
  if (!data?.access_token) throw new Error("LinkedIn returned no access token");
  return data;
}

export function daysLeft(iso, now = Date.now()) {
  if (!iso) return Infinity;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Infinity : (t - now) / DAY;
}

// Renews the token through the refresh token when it runs out within `renewDays` and one is there.
// Returns the (possibly new) settings and how many days the token has left.
export async function ensureToken(cfg, { renewDays = 10 } = {}) {
  requireKeys(cfg, ["LINKEDIN_ACCESS_TOKEN"]);
  let left = daysLeft(cfg.LINKEDIN_TOKEN_EXPIRES_AT);
  let refreshed = false;
  const canRefresh = cfg.LINKEDIN_REFRESH_TOKEN && daysLeft(cfg.LINKEDIN_REFRESH_EXPIRES_AT) > 0;
  if (left < renewDays && canRefresh) {
    const t = await exchangeToken(cfg, { grant_type: "refresh_token", refresh_token: cfg.LINKEDIN_REFRESH_TOKEN });
    writeEnv(tokenUpdates(t));
    cfg = config();
    left = daysLeft(cfg.LINKEDIN_TOKEN_EXPIRES_AT);
    refreshed = true;
  }
  if (left <= 0) throw new Error("the LinkedIn token has expired: run scripts/connect.mjs again");
  return { cfg, left, refreshed, canRefresh: Boolean(canRefresh) };
}

export async function whoAmI(cfg) {
  const { data } = await request("GET", `${API}/v2/userinfo`, { token: cfg.LINKEDIN_ACCESS_TOKEN });
  if (!data?.sub) throw new Error("userinfo returned no member id (the token needs the openid and profile scopes)");
  return { urn: `urn:li:person:${data.sub}`, name: data.name || [data.given_name, data.family_name].filter(Boolean).join(" ") };
}

// ---------- posting ----------

const INVISIBLE = /[​-‍⁠﻿­]/;

export function checkText(raw, cfg = {}) {
  const text = raw.replace(/\r\n?/g, "\n").replace(/^﻿/, "").replace(/\s+$/, "");
  const errors = [];
  const chars = [...text].length;
  if (!text.trim()) errors.push("the text is empty");
  if (chars > MAX_CHARS) errors.push(`${chars} characters, LinkedIn allows ${MAX_CHARS}`);
  const banned = [...(cfg.LINKEDIN_BANNED_CHARS || "")];
  text.split("\n").forEach((line, i) => {
    if (INVISIBLE.test(line)) errors.push(`line ${i + 1}: invisible character (zero-width space, soft hyphen or similar)`);
    for (const ch of banned) if (line.includes(ch)) errors.push(`line ${i + 1}: contains "${ch}" (LINKEDIN_BANNED_CHARS)`);
  });
  return { text, chars, errors };
}

// imageAsset: the urn:li:digitalmediaAsset from uploadImage(), or null for a text post
export function postBody(authorUrn, text, visibility = "PUBLIC", imageAsset = null) {
  if (!["PUBLIC", "CONNECTIONS"].includes(visibility)) throw new Error(`visibility must be PUBLIC or CONNECTIONS, not ${visibility}`);
  const content = { shareCommentary: { text }, shareMediaCategory: imageAsset ? "IMAGE" : "NONE" };
  if (imageAsset) content.media = [{ status: "READY", media: imageAsset }];
  return {
    author: authorUrn,
    lifecycleState: "PUBLISHED",
    specificContent: { "com.linkedin.ugc.ShareContent": content },
    visibility: { "com.linkedin.ugc.MemberNetworkVisibility": visibility },
  };
}

// ---------- images ----------

export const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif" };

// The image that belongs to a post: same name, image extension (post.txt -> post.png). null if there is none.
export function imageFor(postFile) {
  const base = postFile.replace(/\.[^./]+$/, "");
  for (const ext of Object.keys(IMAGE_TYPES)) if (existsSync(base + ext)) return base + ext;
  return null;
}

// Registers an upload, sends the bytes and returns the asset URN for postBody(). Nothing is published here,
// so every failure is safe to retry: it is never an "unknown outcome" for the post.
export async function uploadImage(cfg, file) {
  requireKeys(cfg, ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_PERSON_URN"]);
  const type = IMAGE_TYPES[extname(file).toLowerCase()];
  if (!type) throw new Error(`${file}: not a png, jpg or gif`);
  const bytes = readFileSync(file);
  if (!bytes.length) throw new Error(`${file} is empty`);
  try {
    const { data } = await request("POST", `${API}/v2/assets?action=registerUpload`, {
      token: cfg.LINKEDIN_ACCESS_TOKEN,
      json: {
        registerUploadRequest: {
          recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
          owner: cfg.LINKEDIN_PERSON_URN,
          serviceRelationships: [{ relationshipType: "OWNER", identifier: "urn:li:userGeneratedContent" }],
        },
      },
    });
    const upload = data?.value?.uploadMechanism?.["com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"];
    const asset = data?.value?.asset;
    if (!upload?.uploadUrl || !asset) throw new ApiError("registerUpload returned no upload URL or asset");
    await request(cfg.LINKEDIN_UPLOAD_METHOD || "PUT", upload.uploadUrl, {
      token: cfg.LINKEDIN_ACCESS_TOKEN,
      restli: false,
      raw: bytes,
      headers: { ...(upload.headers || {}), "Content-Type": type },
      timeoutMs: 120_000,
    });
    return asset;
  } catch (e) {
    // status 0 (except 401): never "rejected" for good, never "unknown"; later runs try again until the window ends
    throw new ApiError(`image upload failed, nothing was posted: ${e.message}`, { status: e.status === 401 ? 401 : 0 });
  }
}

export function postUrl(urn) {
  return `https://www.linkedin.com/feed/update/${urn}/`;
}

// imageFile: optional path to a png, jpg or gif; it is uploaded first and shown under the text
export async function publishText(cfg, text, visibility = "PUBLIC", imageFile = null) {
  requireKeys(cfg, ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_PERSON_URN"]);
  const asset = imageFile ? await uploadImage(cfg, imageFile) : null;
  const { res, data } = await request("POST", `${API}/v2/ugcPosts`, {
    token: cfg.LINKEDIN_ACCESS_TOKEN,
    json: postBody(cfg.LINKEDIN_PERSON_URN, text, visibility, asset),
  });
  const urn = res.headers.get("x-restli-id") || data?.id;
  if (!urn) throw new ApiError("LinkedIn accepted the post but returned no id; check the profile", { unknownOutcome: true });
  return { urn, url: postUrl(urn) };
}

// ---------- schedule ----------

// One post per line: "<when><TAB><file>". <when> is "YYYY-MM-DD HH:MM" in the machine's local time, or an ISO
// time with offset. <file> is relative to the schedule file. Extra columns are ignored; # starts a comment.
export function parseSchedule(file) {
  const base = dirname(resolve(file));
  const rows = [];
  const seen = new Set();
  readFileSync(file, "utf8").split(/\r?\n/).forEach((line, i) => {
    if (!line.trim() || line.trimStart().startsWith("#")) return;
    const [when, rel] = line.split("\t").map((s) => s?.trim());
    if (!when || !rel) throw new Error(`${file}:${i + 1}: expected "<YYYY-MM-DD HH:MM><TAB><file>"`);
    const at = parseWhen(when);
    if (!at) throw new Error(`${file}:${i + 1}: cannot read the time "${when}"`);
    const abs = isAbsolute(rel) ? rel : resolve(base, rel);
    if (seen.has(abs)) throw new Error(`${file}:${i + 1}: ${rel} is scheduled twice`);
    seen.add(abs);
    rows.push({ at, when, file: abs, key: rel, line: i + 1 });
  });
  return rows.sort((a, b) => a.at - b.at);
}

function parseWhen(s) {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (m) {
    const [y, mo, d, h, mi] = m.slice(1).map(Number);
    const dt = new Date(y, mo - 1, d, h, mi);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d && dt.getHours() === h ? dt : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(s)) {
    const dt = new Date(s);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  return null;
}

// ---------- hooks ----------

// Runs LINKEDIN_ON_EVENT (a shell command line) with LI_* variables. Never gets the token or secret.
// A failing hook is logged and does not stop the run.
export function runHook(cfg, event, info = {}) {
  const cmd = cfg.LINKEDIN_ON_EVENT;
  if (!cmd) return Promise.resolve();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_KEYS.includes(k)));
  Object.assign(env, {
    LI_EVENT: event,
    LI_FILE: info.file || "",
    LI_AT: info.at ? info.at.toISOString() : "",
    LI_URN: info.urn || "",
    LI_URL: info.url || "",
    LI_MESSAGE: info.message || "",
    LI_IMAGE: info.image || "",
  });
  return new Promise((done) => {
    const child = spawn("/bin/sh", ["-c", cmd], { env, stdio: "inherit" });
    const timer = setTimeout(() => child.kill("SIGTERM"), 120_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code) log(`hook "${event}" exited with ${code}`);
      done();
    });
    child.on("error", (e) => { clearTimeout(timer); log(`hook "${event}" failed: ${e.message}`); done(); });
  });
}

// ---------- misc ----------

export function log(msg) {
  console.log(`${new Date().toISOString()} ${msg}`);
}

// `booleans` lists the flags that never take a value (so "--dry-run file.txt" keeps file.txt positional).
export function args(booleans = [], argv = process.argv.slice(2)) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const [k, v] = a.slice(2).split(/=(.*)/s);
    if (v !== undefined) flags[k] = v;
    else if (!booleans.includes(k) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
    else flags[k] = true;
  }
  return { flags, pos };
}

export async function main(fn) {
  try {
    await fn();
  } catch (e) {
    console.error(`error: ${redact(e.message)}`);
    process.exit(1);
  }
}
