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
//   and never posted late. Posts that were already past their window when the scheduler first ran are skipped
//   silently.
// - Every post is recorded in <state>/state.json before anything else happens, so nothing is posted twice.
// - Connection problems and LinkedIn overload (429, 502 to 504) are retried; a request that may have reached
//   LinkedIn without an answer is never resent: it is marked "unknown" and reported.
// - LINKEDIN_ON_EVENT, if set, runs on: published, failed, missed, token-expiring, token-refreshed.

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config, ensureToken, checkText, publishText, parseSchedule, runHook, daysLeft, redact, log, args, main } from "./lib.mjs";

const MINUTE = 60_000;
const RETRY_WAITS = [30_000, 90_000]; // in-run retries for retryable errors
const WARN_DAYS = 10; // warn this many days before a token without refresh runs out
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

  if (dry) return dryRun(rows, loadState(statePath, now), now, windowMs);

  mkdirSync(stateDir, { recursive: true });
  const release = lock(join(stateDir, "run.lock"));
  if (!release) return; // another run is busy
  try {
    const state = loadState(statePath, now);
    if (!existsSync(statePath)) saveState(statePath, state);
    let cfg = config();
    await markMissed(cfg, rows, state, statePath, now, windowMs);
    cfg = await tokenCare(cfg, state, statePath, now);
    const next = rows.find((r) => r.at <= now && now - r.at <= windowMs && !state.posts[r.key]);
    if (next) await postOne(cfg, next, state, statePath);
  } finally {
    release();
  }
});

function loadState(path, now) {
  if (!existsSync(path)) return { since: now.toISOString(), posts: {}, failures: {}, tokenWarnedOn: null };
  const s = JSON.parse(readFileSync(path, "utf8"));
  return { posts: {}, failures: {}, ...s };
}

function saveState(path, state) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, path);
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

async function markMissed(cfg, rows, state, statePath, now, windowMs) {
  const since = Date.parse(state.since);
  for (const r of rows) {
    if (state.posts[r.key] || r.at > now || now - r.at <= windowMs) continue;
    const before = r.at.getTime() + windowMs < since; // already past its window when the scheduler started
    const last = state.failures[r.key]?.last;
    state.posts[r.key] = { status: before ? "skipped" : "missed", at: r.at.toISOString(), ...(last ? { error: last } : {}) };
    delete state.failures[r.key];
    saveState(statePath, state);
    if (before) continue;
    log(`missed ${r.key} (due ${r.when})${last ? `: ${last}` : ""}`);
    await runHook(cfg, "missed", { file: r.file, at: r.at, message: last ? `last error: ${last}` : "the scheduler did not run in time" });
  }
}

async function tokenCare(cfg, state, statePath, now) {
  if (!cfg.LINKEDIN_ACCESS_TOKEN) return cfg;
  const today = now.toISOString().slice(0, 10);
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
  const refreshLeft = daysLeft(cfg.LINKEDIN_REFRESH_EXPIRES_AT, now.getTime());
  const warn = (left < WARN_DAYS && !canRefresh) || (canRefresh && refreshLeft < WARN_DAYS);
  if (warn && state.tokenWarnedOn !== today) {
    state.tokenWarnedOn = today;
    saveState(statePath, state);
    const days = Math.max(0, Math.floor(canRefresh ? refreshLeft : left));
    log(`token runs out in ${days} days`);
    await runHook(cfg, "token-expiring", { message: `the LinkedIn login runs out in ${days} days: run connect.mjs again` });
  }
  return cfg;
}

async function postOne(cfg, r, state, statePath) {
  const info = { file: r.file, at: r.at };
  let text;
  try {
    const checked = checkText(readFileSync(r.file, "utf8"), cfg);
    if (checked.errors.length) throw new Error(checked.errors.join("; "));
    text = checked.text;
  } catch (e) {
    state.posts[r.key] = { status: "rejected", at: r.at.toISOString(), error: e.message };
    saveState(statePath, state);
    log(`rejected ${r.key}: ${e.message}`);
    return runHook(cfg, "failed", { ...info, message: `not posted, the file failed the checks: ${e.message}` });
  }

  for (let attempt = 0; ; attempt++) {
    try {
      ({ cfg } = await ensureToken(cfg));
      const { urn, url } = await publishText(cfg, text);
      state.posts[r.key] = { status: "posted", at: r.at.toISOString(), postedAt: new Date().toISOString(), urn, url };
      delete state.failures[r.key];
      saveState(statePath, state);
      log(`posted ${r.key}: ${url}`);
      return runHook(cfg, "published", { ...info, urn, url });
    } catch (e) {
      const msg = redact(e.message, cfg);
      if (e.unknownOutcome) {
        state.posts[r.key] = { status: "unknown", at: r.at.toISOString(), error: msg };
        saveState(statePath, state);
        log(`unknown outcome for ${r.key}: ${msg}`);
        return runHook(cfg, "failed", { ...info, message: `may or may not be live, check the profile (not retried): ${msg}` });
      }
      const rejected = e.status >= 400 && e.status < 500 && ![401, 429].includes(e.status);
      if (rejected) {
        state.posts[r.key] = { status: "rejected", at: r.at.toISOString(), error: msg };
        saveState(statePath, state);
        log(`rejected ${r.key}: ${msg}`);
        return runHook(cfg, "failed", { ...info, message: `LinkedIn refused it (not retried): ${msg}` });
      }
      if (e.retryable && attempt < RETRY_WAITS.length) {
        log(`attempt ${attempt + 1} for ${r.key} failed, retrying: ${msg}`);
        await new Promise((ok) => setTimeout(ok, RETRY_WAITS[attempt]));
        continue;
      }
      const f = state.failures[r.key] || { count: 0, notified: false };
      f.count += 1;
      f.last = msg;
      log(`failed ${r.key} (${f.count}x, retried until its window ends): ${msg}`);
      if (!f.notified) {
        f.notified = true;
        state.failures[r.key] = f;
        saveState(statePath, state);
        return runHook(cfg, "failed", { ...info, message: `${msg} (retrying until the window ends)` });
      }
      state.failures[r.key] = f;
      return saveState(statePath, state);
    }
  }
}

function dryRun(rows, state, now, windowMs) {
  const cfg = config();
  console.log(`now ${now.toISOString()}, window ${windowMs / MINUTE} min, ${rows.length} scheduled, ${Object.keys(state.posts).length} recorded`);
  for (const r of rows) {
    if (state.posts[r.key] || r.at > now || now - r.at <= windowMs) continue;
    console.log(`would mark missed: ${r.key} (${r.when})`);
  }
  const due = rows.find((r) => r.at <= now && now - r.at <= windowMs && !state.posts[r.key]);
  if (due && !existsSync(due.file)) console.log(`would post now: ${due.key} (${due.when}), BLOCKED: file missing`);
  else if (due) {
    const { chars, errors } = checkText(readFileSync(due.file, "utf8"), cfg);
    console.log(`would post now: ${due.key} (${due.when}), ${chars} characters${errors.length ? `, BLOCKED: ${errors.join("; ")}` : ", checks passed"}`);
  }
  const upcoming = rows.filter((r) => r.at > now && !state.posts[r.key]).slice(0, 3);
  for (const r of upcoming) console.log(`next: ${r.when}  ${r.key}`);
  const bad = rows.flatMap((r) => {
    if (!existsSync(r.file)) return [`${r.key}: file missing`];
    const { errors } = checkText(readFileSync(r.file, "utf8"), cfg);
    return errors.map((e) => `${r.key}: ${e}`);
  });
  console.log(bad.length ? `PROBLEMS:\n  ${bad.join("\n  ")}` : `all ${rows.length} files pass the checks`);
  const left = daysLeft(cfg.LINKEDIN_TOKEN_EXPIRES_AT, now.getTime());
  const tokenNote = Number.isFinite(left) ? `valid ${Math.floor(left)} more days` : "expiry unknown";
  console.log(`token: ${cfg.LINKEDIN_ACCESS_TOKEN ? tokenNote : "not connected yet"}`);
  console.log("DRY RUN: nothing posted, nothing recorded");
}
