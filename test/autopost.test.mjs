// node --test test/   (no network: fetch is replaced by test/mock-fetch.mjs)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, "..", "scripts");
const MOCK = join(HERE, "mock-fetch.mjs");
const lib = await import(join(SCRIPTS, "lib.mjs"));

function sandbox({ tokenDays = 50, refresh = false, extra = "", fresh = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "li-test-"));
  if (!fresh) {
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "state", "state.json"), JSON.stringify({ since: new Date(Date.now() - 86400000).toISOString(), posts: {}, failures: {} }));
  }
  const exp = new Date(Date.now() + tokenDays * 86400000).toISOString();
  writeFileSync(join(dir, ".env"), [
    "OTHER_KEY=keep-me",
    "LINKEDIN_CLIENT_ID=cid",
    "LINKEDIN_CLIENT_SECRET=csecret-0123456789",
    "LINKEDIN_ACCESS_TOKEN=OLDTOKEN-0123456789",
    `LINKEDIN_TOKEN_EXPIRES_AT=${exp}`,
    "LINKEDIN_PERSON_URN=urn:li:person:abc123",
    ...(refresh ? ["LINKEDIN_REFRESH_TOKEN=OLDREFRESH-0123456789", `LINKEDIN_REFRESH_EXPIRES_AT=${new Date(Date.now() + 300 * 86400000).toISOString()}`] : []),
    `LINKEDIN_ON_EVENT=echo "HOOK $LI_EVENT $LI_URL $LI_MESSAGE" >> ${join(dir, "hooks.log")}`,
    extra,
  ].join("\n") + "\n", { mode: 0o600 });
  return dir;
}

function run(dir, script, argv, scenario = "ok") {
  const r = spawnSync(process.execPath, ["--import", MOCK, join(SCRIPTS, script), ...argv], {
    env: { PATH: process.env.PATH, LINKEDIN_ENV_FILE: join(dir, ".env"), MOCK_SCENARIO: scenario, MOCK_LOG: join(dir, "requests.log"), MOCK_COUNTER: join(dir, "count") },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const posts = (dir) => read(join(dir, "requests.log")).split("\n").filter((l) => l.includes("/v2/ugcPosts")).length;
const state = (dir) => JSON.parse(read(join(dir, "state", "state.json")));

function schedule(dir, rows) {
  rows.forEach(([, file, text]) => writeFileSync(join(dir, file), text ?? `Post ${file}\n\nSecond line.`));
  writeFileSync(join(dir, "schedule.tsv"), rows.map(([when, file]) => `${when}\t${file}`).join("\n") + "\n");
  return join(dir, "schedule.tsv");
}
const local = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const ago = (min) => local(new Date(Date.now() - min * 60000));

test("writeEnv replaces LINKEDIN keys, keeps other lines, drops duplicates, mode 600", () => {
  const dir = mkdtempSync(join(tmpdir(), "li-env-"));
  const f = join(dir, ".env");
  writeFileSync(f, "A=1\nLINKEDIN_ACCESS_TOKEN=old\n# comment\nLINKEDIN_ACCESS_TOKEN=older\nB=2\n");
  lib.writeEnv({ LINKEDIN_ACCESS_TOKEN: "new", LINKEDIN_PERSON_URN: "urn:li:person:x" }, f);
  assert.equal(readFileSync(f, "utf8"), "A=1\nLINKEDIN_ACCESS_TOKEN=new\n# comment\nB=2\nLINKEDIN_PERSON_URN=urn:li:person:x\n");
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.throws(() => lib.writeEnv({ OTHER: "x" }, f), /only LINKEDIN_/);
  assert.throws(() => lib.writeEnv({ LINKEDIN_X: "a\nb" }, f), /line break/);
});

test("readEnvFile reads only LINKEDIN keys and strips quotes", () => {
  const dir = mkdtempSync(join(tmpdir(), "li-env-"));
  const f = join(dir, ".env");
  writeFileSync(f, 'SECRET=nope\nexport LINKEDIN_CLIENT_ID="abc"\nLINKEDIN_SCOPES=\'openid profile\'\n');
  assert.deepEqual(lib.readEnvFile(f), { LINKEDIN_CLIENT_ID: "abc", LINKEDIN_SCOPES: "openid profile" });
});

test("checkText: length, invisible characters, banned characters", () => {
  assert.deepEqual(lib.checkText("Hallo\n\nWelt\n").errors, []);
  assert.match(lib.checkText("x".repeat(3001)).errors[0], /3001 characters/);
  assert.match(lib.checkText("a​b").errors[0], /invisible/);
  assert.match(lib.checkText("one\ntwo — three", { LINKEDIN_BANNED_CHARS: "—" }).errors[0], /line 2/);
  assert.match(lib.checkText("   \n").errors[0], /empty/);
  assert.equal(lib.checkText("Brackets [Name] (ok) #tag @x").errors.length, 0);
});

test("parseSchedule: local times, ISO times, errors with line numbers", () => {
  const dir = mkdtempSync(join(tmpdir(), "li-sch-"));
  const f = join(dir, "s.tsv");
  writeFileSync(f, "# c\n2026-12-14 16:30\tp/1.txt\n2026-12-15T08:00:00+01:00\tp/2.txt\textra\n");
  const rows = lib.parseSchedule(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].at.getHours(), 16);
  assert.equal(rows[1].at.toISOString(), "2026-12-15T07:00:00.000Z");
  writeFileSync(f, "2026-02-30 08:00\tp.txt\n");
  assert.throws(() => lib.parseSchedule(f), /:1: cannot read the time/);
  writeFileSync(f, "2026-12-14 08:00\tp.txt\n2026-12-15 08:00\tp.txt\n");
  assert.throws(() => lib.parseSchedule(f), /scheduled twice/);
});

test("postBody is a public text share", () => {
  const b = lib.postBody("urn:li:person:1", "Hi");
  assert.equal(b.visibility["com.linkedin.ugc.MemberNetworkVisibility"], "PUBLIC");
  assert.equal(b.specificContent["com.linkedin.ugc.ShareContent"].shareMediaCategory, "NONE");
  assert.throws(() => lib.postBody("urn:li:person:1", "Hi", "ME"), /visibility/);
});

test("postBody with an image asset is an IMAGE share", () => {
  const c = lib.postBody("urn:li:person:1", "Hi", "PUBLIC", "urn:li:digitalmediaAsset:X").specificContent["com.linkedin.ugc.ShareContent"];
  assert.equal(c.shareMediaCategory, "IMAGE");
  assert.deepEqual(c.media, [{ status: "READY", media: "urn:li:digitalmediaAsset:X" }]);
});

test("imageFor finds the image with the post's name", () => {
  const dir = mkdtempSync(join(tmpdir(), "li-test-"));
  writeFileSync(join(dir, "a.txt"), "x");
  writeFileSync(join(dir, "b.txt"), "x");
  writeFileSync(join(dir, "b.jpg"), "x");
  assert.equal(lib.imageFor(join(dir, "a.txt")), null);
  assert.equal(lib.imageFor(join(dir, "b.txt")), join(dir, "b.jpg"));
});

const calls = (dir) => read(join(dir, "requests.log")).split("\n").filter(Boolean).map((l) => JSON.parse(l))
  .filter((c) => !c.path.includes("userinfo") && !c.path.includes("accessToken"));

test("run-due uploads the post's image first, then posts text and image together", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(2), "a.txt"]]);
  writeFileSync(join(dir, "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const r = run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /posted a\.txt with image/);
  const c = calls(dir);
  assert.deepEqual(c.map((x) => `${x.method} ${x.path}`), ["POST /v2/assets", "PUT /mediaUpload/TEST/feedshare-uploadedImage/0", "POST /v2/ugcPosts"]);
  assert.equal(c[1].body, "<7 bytes>");
  assert.equal(c[1].headers["Content-Type"], "image/png");
  assert.match(c[1].headers.Authorization, /^Bearer /);
  assert.equal(JSON.parse(c[0].body).registerUploadRequest.owner, "urn:li:person:abc123");
  const share = JSON.parse(c[2].body).specificContent["com.linkedin.ugc.ShareContent"];
  assert.equal(share.shareMediaCategory, "IMAGE");
  assert.equal(share.media[0].media, "urn:li:digitalmediaAsset:TEST");
  assert.equal(state(dir).posts["a.txt"].status, "posted");
});

test("run-due: a failed image upload posts nothing, is never 'unknown' and is tried again", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(2), "a.txt"]]);
  writeFileSync(join(dir, "a.png"), "png");
  run(dir, "run-due.mjs", ["--schedule", s], "upload-500");
  assert.equal(posts(dir), 0);
  assert.equal(state(dir).posts["a.txt"], undefined);
  assert.equal(state(dir).failures["a.txt"].count, 1);
  assert.match(read(join(dir, "hooks.log")), /HOOK failed .*image upload failed, nothing was posted/);
  run(dir, "run-due.mjs", ["--schedule", s], "ok");
  assert.equal(state(dir).posts["a.txt"].status, "posted");
  assert.equal(posts(dir), 1);
});

test("run-due: LINKEDIN_REQUIRE_IMAGE refuses a post without an image, without calling LinkedIn", () => {
  const dir = sandbox({ extra: "LINKEDIN_REQUIRE_IMAGE=1" });
  const s = schedule(dir, [[ago(1), "a.txt"], [local(new Date(Date.now() + 86400000)), "b.txt"]]);
  writeFileSync(join(dir, "b.png"), "png");
  const dry = run(dir, "run-due.mjs", ["--schedule", s, "--dry-run"]);
  assert.match(dry.out, /BLOCKED: no image next to the post/);
  assert.match(dry.out, /images: 1 of 2 posts have one \(required\)/);
  run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(calls(dir).length, 0);
  assert.equal(state(dir).posts["a.txt"].status, "rejected");
});

test("run-due posts a due post once, records it and calls the hook", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(3), "a.txt"], [local(new Date(Date.now() + 86400000)), "b.txt"]]);
  const r1 = run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /posted a\.txt: https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:share:1\//);
  const r2 = run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(r2.out, "");
  assert.equal(posts(dir), 1);
  assert.equal(state(dir).posts["a.txt"].status, "posted");
  assert.match(read(join(dir, "hooks.log")), /HOOK published https:\/\/www\.linkedin\.com/);
  const body = JSON.parse(JSON.parse(read(join(dir, "requests.log")).split("\n").find((l) => l.includes("ugcPosts"))).body);
  assert.equal(body.author, "urn:li:person:abc123");
  assert.equal(body.specificContent["com.linkedin.ugc.ShareContent"].shareCommentary.text, "Post a.txt\n\nSecond line.");
});

test("run-due: one post per run, oldest first", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(10), "a.txt"], [ago(5), "b.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(posts(dir), 1);
  assert.equal(state(dir).posts["a.txt"].status, "posted");
  assert.equal(state(dir).posts["b.txt"], undefined);
  run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(state(dir).posts["b.txt"].status, "posted");
});

test("run-due: a fresh state skips everything already due, quietly (a lost state never reposts)", () => {
  const dir = sandbox({ fresh: true });
  const s = schedule(dir, [[ago(300), "old.txt"], [ago(1), "now.txt"], [local(new Date(Date.now() + 86400000)), "later.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(state(dir).posts["old.txt"].status, "skipped");
  assert.equal(state(dir).posts["now.txt"].status, "skipped");
  assert.equal(state(dir).posts["later.txt"], undefined);
  assert.equal(posts(dir), 0);
  assert.equal(read(join(dir, "hooks.log")), "");
});

test("run-due: past its window while the scheduler was running = missed with hook", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(200), "late.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s, "--window", "120"]);
  assert.equal(state(dir).posts["late.txt"].status, "missed");
  assert.equal(posts(dir), 0);
  assert.match(read(join(dir, "hooks.log")), /HOOK missed/);
});

test("run-due: a pending post left by a dead run becomes unknown and is never resent", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  const st = state(dir);
  st.posts["a.txt"] = { status: "pending", at: new Date().toISOString() };
  writeFileSync(join(dir, "state", "state.json"), JSON.stringify(st));
  run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(posts(dir), 0);
  assert.equal(state(dir).posts["a.txt"].status, "unknown");
  assert.match(read(join(dir, "hooks.log")), /may or may not be live/);
});

test("run-due: 502 may have created the post, so it is unknown and not retried", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s], "502");
  run(dir, "run-due.mjs", ["--schedule", s], "502");
  assert.equal(posts(dir), 1);
  assert.equal(state(dir).posts["a.txt"].status, "unknown");
});

test("run-due: a text identical to a posted one is refused", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(10), "a.txt", "Same text"], [ago(5), "b.txt", "Same text"]]);
  run(dir, "run-due.mjs", ["--schedule", s]);
  run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(posts(dir), 1);
  assert.equal(state(dir).posts["b.txt"].status, "rejected");
  assert.match(state(dir).posts["b.txt"].error, /same text as a\.txt/);
});

test("run-due: a failed token refresh does not lose the post", () => {
  const dir = sandbox({ tokenDays: 0.5, refresh: true });
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s], "refresh-timeout");
  assert.equal(posts(dir), 0);
  assert.equal(state(dir).posts["a.txt"], undefined);
  assert.equal(state(dir).failures["a.txt"].count, 1);
});

test("run-due: a timeout is never resent (unknown outcome)", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s], "timeout");
  run(dir, "run-due.mjs", ["--schedule", s], "timeout");
  assert.equal(posts(dir), 1);
  assert.equal(state(dir).posts["a.txt"].status, "unknown");
  assert.match(read(join(dir, "hooks.log")), /may or may not be live/);
});

test("run-due: 422 is recorded as rejected and not retried", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s], "422");
  run(dir, "run-due.mjs", ["--schedule", s], "422");
  assert.equal(posts(dir), 1);
  assert.equal(state(dir).posts["a.txt"].status, "rejected");
});

test("run-due: 401 is retried on later runs and reported once", () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s], "401");
  run(dir, "run-due.mjs", ["--schedule", s], "401");
  assert.equal(posts(dir), 2);
  assert.equal(state(dir).failures["a.txt"].count, 2);
  assert.equal(read(join(dir, "hooks.log")).match(/HOOK failed/g).length, 1);
  run(dir, "run-due.mjs", ["--schedule", s], "ok");
  assert.equal(state(dir).posts["a.txt"].status, "posted");
});

test("run-due: 503 is retried in the same run", { timeout: 200_000 }, () => {
  const dir = sandbox();
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  const r = run(dir, "run-due.mjs", ["--schedule", s], "503-then-ok");
  assert.match(r.out, /retrying/);
  assert.equal(state(dir).posts["a.txt"].status, "posted");
  assert.equal(posts(dir), 2);
});

test("run-due: a file failing the checks is rejected without calling LinkedIn", () => {
  const dir = sandbox({ extra: "LINKEDIN_BANNED_CHARS=—" });
  const s = schedule(dir, [[ago(1), "a.txt", "Hook — dash"]]);
  run(dir, "run-due.mjs", ["--schedule", s]);
  assert.equal(posts(dir), 0);
  assert.equal(state(dir).posts["a.txt"].status, "rejected");
});

test("run-due: token near expiry is renewed with the refresh token; other .env lines survive", () => {
  const dir = sandbox({ tokenDays: 3, refresh: true });
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s]);
  const env = read(join(dir, ".env"));
  assert.match(env, /LINKEDIN_ACCESS_TOKEN=NEWTOKEN-0123456789/);
  assert.match(env, /OTHER_KEY=keep-me/);
  assert.match(read(join(dir, "hooks.log")), /HOOK token-refreshed/);
  assert.equal(state(dir).posts["a.txt"].status, "posted");
});

test("run-due: token without refresh warns at 10 days, 3 days and 24 hours, once each", () => {
  const dir = sandbox({ tokenDays: 50 });
  const s = schedule(dir, [[local(new Date(Date.now() + 86400000)), "a.txt"]]);
  const env = join(dir, ".env");
  const expireIn = (days) => writeFileSync(env, read(env).replace(/LINKEDIN_TOKEN_EXPIRES_AT=.*/, `LINKEDIN_TOKEN_EXPIRES_AT=${new Date(Date.now() + days * 86400000).toISOString()}`));
  const warnings = () => read(join(dir, "hooks.log")).split("\n").filter((l) => l.includes("HOOK token-expiring"));
  const step = (days) => { expireIn(days); run(dir, "run-due.mjs", ["--schedule", s]); run(dir, "run-due.mjs", ["--schedule", s]); };

  step(11);
  assert.equal(warnings().length, 0);
  step(9.999);
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0], /in 10 days/);
  step(5);
  assert.equal(warnings().length, 1);
  step(2.999);
  assert.equal(warnings().length, 2);
  assert.match(warnings()[1], /in 3 days/);
  step(0.999);
  assert.equal(warnings().length, 3);
  assert.match(warnings()[2], /in 24 hours/);
  step(0.2);
  assert.equal(warnings().length, 3);
  step(60); // reconnected: the next login gets its own three warnings
  step(9.5);
  assert.equal(warnings().length, 4);
});

test("run-due: a run that starts late sends one warning for the nearest step", () => {
  const dir = sandbox({ tokenDays: 2 });
  const s = schedule(dir, [[local(new Date(Date.now() + 86400000)), "a.txt"]]);
  run(dir, "run-due.mjs", ["--schedule", s]);
  run(dir, "run-due.mjs", ["--schedule", s]);
  const hooks = read(join(dir, "hooks.log")).match(/HOOK token-expiring.*/g);
  assert.equal(hooks.length, 1);
  assert.match(hooks[0], /in 2 days/);
});

test("hook never sees the token, logs never print it", () => {
  const dir = sandbox({ extra: "" });
  writeFileSync(join(dir, ".env"), read(join(dir, ".env")).replace(/LINKEDIN_ON_EVENT=.*/, `LINKEDIN_ON_EVENT=env > ${join(dir, "hookenv.txt")}`));
  const s = schedule(dir, [[ago(1), "a.txt"]]);
  const r = run(dir, "run-due.mjs", ["--schedule", s], "401");
  assert.doesNotMatch(r.out + read(join(dir, "hookenv.txt")), /OLDTOKEN|csecret/);
});

test("connect --refresh and check-token work without printing secrets", () => {
  const dir = sandbox({ refresh: true });
  const r = run(dir, "connect.mjs", ["--refresh"]);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /NEWTOKEN|NEWREFRESH|csecret/);
  const c = run(dir, "check-token.mjs", []);
  assert.match(c.out, /Test Person \(urn:li:person:abc123\)/);
});

test("post.mjs --dry-run posts nothing", () => {
  const dir = sandbox();
  writeFileSync(join(dir, "p.txt"), "Hallo\n");
  const r = run(dir, "post.mjs", ["--dry-run", join(dir, "p.txt")]);
  assert.match(r.out, /DRY RUN/);
  assert.equal(posts(dir), 0);
});
