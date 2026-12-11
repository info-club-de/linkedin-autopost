#!/usr/bin/env node
// Posts whatever is due in a schedule file. Meant to run every couple of minutes (scripts/install-macos.mjs
// sets that up); a run with nothing due prints nothing and exits.
//
//   node scripts/run-due.mjs --schedule posts/schedule.tsv [--state DIR] [--window 120]
//   node scripts/run-due.mjs --schedule posts/schedule.tsv --dry-run [--now "2026-12-14T16:31:00+01:00"]
//
// Rules:
// - At most one post per run, oldest due first.
// - A post is due from its time until --window minutes later (default 120). Past that it is marked "missed"
//   and never posted late.
// - The first run records its start time. Everything already due by then is skipped quietly, so a lost or new
//   state folder can never repost what went out before.
// - Before the request goes out, the post is recorded as "pending". A run that finds a "pending" post (the
//   process died mid-request) marks it "unknown" and reports it instead of sending it again.
// - Only failures that surely created nothing are retried: no connection, 429, 503, and refusals before the
//   request (token problems). A request that may have reached LinkedIn (timeout, other 5xx) is marked "unknown".
// - A text identical to one already posted is refused.
// - An image with the post's name (post.txt -> post.png or .jpg) is uploaded and shown under the text.
//   LINKEDIN_REQUIRE_IMAGE=1 refuses a post that has none.
// - LINKEDIN_ON_EVENT, if set, runs on: published, failed, missed, token-expiring, token-refreshed.
// - token-expiring fires 10 days, 3 days and 24 hours before the login runs out, once each.

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { config, ensureToken, checkText, publishText, imageFor, parseSchedule, runHook, daysLeft, redact, log, args, main } from "./lib.mjs";

const MINUTE = 60_000;
const RETRY_WAITS = [30_000, 90_000]; // in-run retries when nothing was created
const WARN_DAYS = 10; // renew a refreshable login this many days before it runs out
const WARN_AT = [10, 3, 1]; // days before the login runs out: one token-expiring message at each
const STALE_LOCK = 30 * MINUTE;

main(async () => {
  const { flags } = args(["dry-run"]);
  if (!flags.schedule || flags.schedule === true) throw new Error("--schedule <file> is required");
  const dry = Boolean(flags["dry-run"]);
  if (flags.now && !dry) throw new Error("--now only works with --dry-run");
  const windowMs = Number(flags.window ?? 120) * MINUTE;
  if (!(windowMs > 0)) throw new Error("--window must be a number of minutes");
  const now = flags.now ? new Date(flags.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`cannot read --now ${flags.now}`);

  const rows = parseSchedule(flags.schedule);
  const stateDir = resolve(flags.state || join(dirname(resolve(flags.schedule)), "state"));
  const statePath = join(stateDir, "state.json");

  if (dry) return dryRun(rows, loadState(statePath, new Date()), now, windowMs); // a fresh state starts now, not at --now

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const release = lock(join(stateDir, "run.lock"));
  if (!release) return; // another run is busy
  try {
    const store = { path: statePath, state: loadState(statePath, now) };
    if (!existsSync(statePath)) save(store);
    let cfg = config();
    await settlePending(cfg, rows, store);
    await markPast(cfg, rows, store, now, windowMs);
    cfg = await tokenCare(cfg, store, now);
    const next = rows.find((r) => r.at <= now && now - r.at <= windowMs && !store.state.posts[r.key]);
    if (next) await postOne(cfg, next, store);
  } finally {
    release();
  }
});

function loadState(path, now) {
  if (!existsSync(path)) return { since: now.toISOString(), posts: {}, failures: {}, tokenWarnedBelow: null };
  const { tokenWarnedOn, ...state } = JSON.parse(readFileSync(path, "utf8")); // tokenWarnedOn: old daily warning
  return { posts: {}, failures: {}, tokenWarnedBelow: null, ...state };
}

function save(store) {
  const tmp = `${store.path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(store.state, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, store.path);
}

function lock(path) {
  for (let i = 0; i < 2; i++) {
    try {
      closeSync(openSync(path, "wx"));
      return () => { try { unlinkSync(path); } catch { /* already gone */ } };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() - statSync(path).mtimeMs < STALE_LOCK) return null;
      unlinkSync(path); // left behind by a crashed run
    }
  }
  return null;
}

const hash = (text) => createHash("sha256").update(text).digest("hex");

// A "pending" entry means a run died between sending and recording: it may be live, so never resend it.
async function settlePending(cfg, rows, store) {
  for (const [key, p] of Object.entries(store.state.posts)) {
    if (p.status !== "pending") continue;
    store.state.posts[key] = { ...p, status: "unknown", error: "the run stopped while the request was out" };
    save(store);
    log(`unknown outcome for ${key}: the run stopped while the request was out`);
    const r = rows.find((x) => x.key === key);
    await runHook(cfg, "failed", { file: r?.file, at: r?.at, message: "may or may not be live, check the profile (not retried)" });
  }
}

async function markPast(cfg, rows, store, now, windowMs) {
  const { state } = store;
  const since = Date.parse(state.since);
  for (const r of rows) {
    if (state.posts[r.key] || r.at > now) continue;
    if (r.at.getTime() <= since) { // already due when this scheduler first ran
      state.posts[r.key] = { status: "skipped", at: r.at.toISOString() };
      save(store);
      continue;
    }
    if (now - r.at <= windowMs) continue;
    const last = state.failures[r.key]?.last;
    state.posts[r.key] = { status: "missed", at: r.at.toISOString(), ...(last ? { error: last } : {}) };
    delete state.failures[r.key];
    save(store);
    log(`missed ${r.key} (due ${r.when})${last ? `: ${last}` : ""}`);
    await runHook(cfg, "missed", { file: r.file, at: r.at, message: last ? `last error: ${last}` : "the scheduler did not run in time" });
  }
}

async function tokenCare(cfg, store, now) {
  if (!cfg.LINKEDIN_ACCESS_TOKEN) return cfg;
  const left = daysLeft(cfg.LINKEDIN_TOKEN_EXPIRES_AT, now.getTime());
  const canRefresh = cfg.LINKEDIN_REFRESH_TOKEN && daysLeft(cfg.LINKEDIN_REFRESH_EXPIRES_AT, now.getTime()) > 0;
  if (left < WARN_DAYS && canRefresh) {
    try {
      const r = await ensureToken(cfg, { renewDays: WARN_DAYS });
      if (r.refreshed) {
        log(`token renewed, valid ${Math.floor(r.left)} days`);
        await runHook(r.cfg, "token-refreshed", { message: `valid ${Math.floor(r.left)} more days` });
      }
      return r.cfg;
    } catch (e) {
      log(`token renewal failed: ${redact(e.message, cfg)}`);
    }
  }
  await warnBeforeExpiry(cfg, store, canRefresh ? daysLeft(cfg.LINKEDIN_REFRESH_EXPIRES_AT, now.getTime()) : left);
  return cfg;
}

// One message when the login passes each step in WARN_AT. A run that starts late sends one message for the
// nearest step, not one per missed step. A new login (more than WARN_AT[0] days left) starts the steps over.
async function warnBeforeExpiry(cfg, store, left) {
  const { state } = store;
  const passed = WARN_AT.filter((d) => left < d);
  if (!passed.length) {
    if (state.tokenWarnedBelow != null) { state.tokenWarnedBelow = null; save(store); }
    return;
  }
  const step = Math.min(...passed);
  if (state.tokenWarnedBelow != null && state.tokenWarnedBelow <= step) return;
  state.tokenWarnedBelow = step;
  save(store);
  const when = left >= 1.5 ? `${Math.round(left)} days` : `${Math.max(1, Math.round(left * 24))} hours`;
  log(`token runs out in ${when}`);
  await runHook(cfg, "token-expiring", { message: `the LinkedIn login runs out in ${when}: run connect.mjs again` });
}

async function finish(cfg, r, store, status, message, event = "failed") {
  store.state.posts[r.key] = { status, at: r.at.toISOString(), error: message };
  delete store.state.failures[r.key];
  save(store);
  log(`${status} ${r.key}: ${message}`);
  await runHook(cfg, event, { file: r.file, at: r.at, message });
}

async function postOne(cfg, r, store) {
  const { state } = store;
  let text, image;
  try {
    const checked = checkText(readFileSync(r.file, "utf8"), cfg);
    if (checked.errors.length) throw new Error(checked.errors.join("; "));
    text = checked.text;
    image = imageFor(r.file);
    if (!image && requireImage(cfg)) throw new Error("no image next to the post (LINKEDIN_REQUIRE_IMAGE is on)");
  } catch (e) {
    return finish(cfg, r, store, "rejected", `not posted, the file failed the checks: ${e.message}`);
  }
  const digest = hash(text);
  const twin = Object.entries(state.posts).find(([, p]) => p.hash === digest && p.status === "posted");
  if (twin) return finish(cfg, r, store, "rejected", `same text as ${twin[0]}, already posted`);

  try {
    ({ cfg } = await ensureToken(cfg));
  } catch (e) {
    return noteFailure(cfg, r, store, redact(e.message, cfg)); // nothing was sent
  }

  for (let attempt = 0; ; attempt++) {
    state.posts[r.key] = { status: "pending", at: r.at.toISOString(), hash: digest, startedAt: new Date().toISOString() };
    save(store); // if this throws, nothing was sent
    let result;
    try {
      result = await publishText(cfg, text, "PUBLIC", image);
    } catch (e) {
      const msg = redact(e.message, cfg);
      if (e.unknownOutcome) {
        return finish(cfg, r, store, "unknown", `may or may not be live, check the profile (not retried): ${msg}`);
      }
      delete state.posts[r.key]; // LinkedIn surely created nothing
      save(store);
      const rejected = e.status >= 400 && e.status < 500 && ![401, 429].includes(e.status);
      if (rejected) return finish(cfg, r, store, "rejected", `LinkedIn refused it (not retried): ${msg}`);
      if (e.retryable && attempt < RETRY_WAITS.length) {
        log(`attempt ${attempt + 1} for ${r.key} failed, retrying: ${msg}`);
        await new Promise((ok) => setTimeout(ok, RETRY_WAITS[attempt]));
        continue;
      }
      return noteFailure(cfg, r, store, msg);
    }
    state.posts[r.key] = { status: "posted", at: r.at.toISOString(), hash: digest, postedAt: new Date().toISOString(), urn: result.urn, url: result.url };
    delete state.failures[r.key];
    try {
      save(store);
    } catch (e) {
      // "pending" stays on disk, so the next run reports it instead of posting again
      log(`posted ${r.key} (${result.url}) but could not record it: ${e.message}`);
    }
    log(`posted ${r.key}${image ? " with image" : ""}: ${result.url}`);
    return runHook(cfg, "published", { file: r.file, at: r.at, urn: result.urn, url: result.url, image: image || "" });
  }
}

// Not sent; retried by later runs until the window ends. Reported once.
async function noteFailure(cfg, r, store, msg) {
  const f = store.state.failures[r.key] || { count: 0, notified: false };
  f.count += 1;
  f.last = msg;
  const first = !f.notified;
  f.notified = true;
  store.state.failures[r.key] = f;
  save(store);
  log(`failed ${r.key} (${f.count}x, retried until its window ends): ${msg}`);
  if (first) await runHook(cfg, "failed", { file: r.file, at: r.at, message: `${msg} (retrying until the window ends)` });
}

function requireImage(cfg) {
  return ["1", "true", "yes"].includes(String(cfg.LINKEDIN_REQUIRE_IMAGE || "").toLowerCase());
}

// the text checks plus the image rule, for the dry run
function problemsOf(file, cfg) {
  const { chars, errors } = checkText(readFileSync(file, "utf8"), cfg);
  const image = imageFor(file);
  if (!image && requireImage(cfg)) errors.push("no image next to the post (LINKEDIN_REQUIRE_IMAGE is on)");
  return { chars, errors, image };
}

function dryRun(rows, state, now, windowMs) {
  const cfg = config();
  const since = Date.parse(state.since);
  console.log(`now ${now.toISOString()}, window ${windowMs / MINUTE} min, ${rows.length} scheduled, ${Object.keys(state.posts).length} recorded`);
  for (const r of rows) {
    if (state.posts[r.key] || r.at > now) continue;
    if (r.at.getTime() <= since) console.log(`would skip (due before the scheduler started): ${r.key} (${r.when})`);
    else if (now - r.at > windowMs) console.log(`would mark missed: ${r.key} (${r.when})`);
  }
  const due = rows.find((r) => r.at <= now && r.at.getTime() > since && now - r.at <= windowMs && !state.posts[r.key]);
  if (due && !existsSync(due.file)) console.log(`would post now: ${due.key} (${due.when}), BLOCKED: file missing`);
  else if (due) {
    const { chars, errors, image } = problemsOf(due.file, cfg);
    console.log(`would post now: ${due.key} (${due.when}), ${chars} characters, ${image ? "with image" : "no image"}${errors.length ? `, BLOCKED: ${errors.join("; ")}` : ", checks passed"}`);
  }
  const upcoming = rows.filter((r) => r.at > now && !state.posts[r.key]).slice(0, 3);
  for (const r of upcoming) console.log(`next: ${r.when}  ${r.key}${existsSync(r.file) && imageFor(r.file) ? "  + image" : ""}`);
  // posts already handled are left out: they are never checked or posted again
  const bad = rows.flatMap((r) => {
    if (state.posts[r.key]) return [];
    if (!existsSync(r.file)) return [`${r.key}: file missing`];
    return problemsOf(r.file, cfg).errors.map((e) => `${r.key}: ${e}`);
  });
  const withImage = rows.filter((r) => existsSync(r.file) && imageFor(r.file)).length;
  console.log(bad.length ? `PROBLEMS:\n  ${bad.join("\n  ")}` : `all ${rows.length} files pass the checks`);
  console.log(`images: ${withImage} of ${rows.length} posts have one${requireImage(cfg) ? " (required)" : ""}`);
  const left = daysLeft(cfg.LINKEDIN_TOKEN_EXPIRES_AT, now.getTime());
  const tokenNote = Number.isFinite(left) ? `valid ${Math.floor(left)} more days` : "expiry unknown";
  console.log(`token: ${cfg.LINKEDIN_ACCESS_TOKEN ? tokenNote : "not connected yet"}`);
  console.log("DRY RUN: nothing posted, nothing recorded");
}
