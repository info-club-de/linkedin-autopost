#!/usr/bin/env node
// Installs a launchd agent (macOS) that runs run-due.mjs every few minutes, or removes it.
//
//   node scripts/install-macos.mjs --schedule /abs/posts/schedule.tsv \
//        [--state /abs/state] [--label com.example.linkedin-autopost] [--every 120] [--window 120] \
//        [--env-file /abs/.env] [--hook "/abs/on-event.sh"] [--banned "<characters>"] [--require-image]
//   node scripts/install-macos.mjs --uninstall [--label com.example.linkedin-autopost]
//
// The Mac has to be awake at the scheduled times. Log: ~/Library/Logs/<label>.log

import { writeFileSync, mkdirSync, existsSync, unlinkSync, renameSync, closeSync, openSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ROOT, parseSchedule, args, main } from "./lib.mjs";

const DEFAULT_LABEL = "com.example.linkedin-autopost";

main(async () => {
  if (process.platform !== "darwin") throw new Error("launchd is macOS only; on Linux run run-due.mjs from cron or a systemd timer");
  const { flags } = args(["uninstall", "require-image"]);
  const label = flags.label || DEFAULT_LABEL;
  if (!/^[A-Za-z0-9.-]+$/.test(label)) throw new Error("--label may only contain letters, digits, dots and dashes");
  const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const domain = `gui/${userInfo().uid}`;

  const bootout = () => { try { execFileSync("launchctl", ["bootout", `${domain}/${label}`], { stdio: "ignore" }); } catch { /* not loaded */ } };
  if (flags.uninstall) {
    bootout();
    if (existsSync(plist)) unlinkSync(plist);
    console.log(`removed ${label}`);
    return;
  }

  if (!flags.schedule || flags.schedule === true) throw new Error("--schedule <file> is required");
  const schedule = resolve(flags.schedule);
  const rows = parseSchedule(schedule); // fails early on a broken schedule
  const every = Number(flags.every ?? 120);
  if (!(every >= 60)) throw new Error("--every must be at least 60 seconds");

  const run = [process.execPath, join(ROOT, "scripts", "run-due.mjs"), "--schedule", schedule];
  if (flags.state) run.push("--state", resolve(flags.state));
  if (flags.window) run.push("--window", String(Number(flags.window)));

  const home = homedir();
  const path = [...new Set([dirname(process.execPath), join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
  const env = { PATH: path };
  if (flags["env-file"]) env.LINKEDIN_ENV_FILE = resolve(flags["env-file"]);
  if (flags.hook) env.LINKEDIN_ON_EVENT = flags.hook;
  if (flags.banned) env.LINKEDIN_BANNED_CHARS = flags.banned;
  if (flags["require-image"]) env.LINKEDIN_REQUIRE_IMAGE = "1";
  const logFile = join(home, "Library", "Logs", `${label}.log`);

  // Build and check the new plist first, so a broken one never replaces a working agent.
  mkdirSync(dirname(plist), { recursive: true });
  const tmp = `${plist}.new`;
  writeFileSync(tmp, plistXml({ label, run, env, every, logFile }), { mode: 0o600 }); // the hook may hold a secret
  try {
    execFileSync("plutil", ["-lint", tmp], { stdio: "ignore" });
  } catch {
    unlinkSync(tmp);
    throw new Error("the generated plist did not pass plutil -lint; nothing changed");
  }
  mkdirSync(dirname(logFile), { recursive: true });
  if (!existsSync(logFile)) closeSync(openSync(logFile, "a", 0o600));
  bootout();
  renameSync(tmp, plist);
  execFileSync("launchctl", ["bootstrap", domain, plist]);
  const next = rows.find((r) => r.at > new Date());
  console.log(`installed ${label}: checks every ${every} s, ${rows.length} posts in the schedule${next ? `, next ${next.when} ${next.key}` : ""}`);
  console.log(`log: ${logFile}`);
});

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function plistXml({ label, run, env, every, logFile }) {
  const str = (s) => `<string>${esc(s)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label)}
  <key>ProgramArguments</key>
  <array>
    ${run.map(str).join("\n    ")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    ${Object.entries(env).map(([k, v]) => `<key>${esc(k)}</key>${str(v)}`).join("\n    ")}
  </dict>
  <key>StartInterval</key><integer>${every}</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key>${str("Background")}
  <key>StandardOutPath</key>${str(logFile)}
  <key>StandardErrorPath</key>${str(logFile)}
</dict>
</plist>
`;
}
