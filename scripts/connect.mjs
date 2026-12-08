#!/usr/bin/env node
// Connect your LinkedIn account once: opens LinkedIn's consent page, catches the answer on localhost, swaps it
// for a token and saves token, expiry and your member id in the settings file. Prints none of them.
//
//   node scripts/connect.mjs              # opens the browser
//   node scripts/connect.mjs --no-open    # prints the link instead
//   node scripts/connect.mjs --refresh    # renews the token with the saved refresh token (no browser)
//
// Needs LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET in the settings file. The redirect URL
// (LINKEDIN_REDIRECT_URI, default http://localhost:8765/callback) must be listed in the app's Auth tab.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { OAUTH, config, writeEnv, tokenUpdates, exchangeToken, whoAmI, requireKeys, envFile, daysLeft, args, main } from "./lib.mjs";

const DEFAULT_REDIRECT = "http://localhost:8765/callback";
const DEFAULT_SCOPES = "openid profile w_member_social";
const WAIT_MS = 10 * 60_000;

main(async () => {
  const { flags } = args(["no-open", "refresh"]);
  const cfg = config();
  requireKeys(cfg, ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"]);

  if (flags.refresh) {
    requireKeys(cfg, ["LINKEDIN_REFRESH_TOKEN"]);
    const t = await exchangeToken(cfg, { grant_type: "refresh_token", refresh_token: cfg.LINKEDIN_REFRESH_TOKEN });
    writeEnv(tokenUpdates(t));
    report(config(), "renewed");
    return;
  }

  const redirect = new URL(cfg.LINKEDIN_REDIRECT_URI || DEFAULT_REDIRECT);
  if (!["localhost", "127.0.0.1"].includes(redirect.hostname)) throw new Error("LINKEDIN_REDIRECT_URI must point at localhost");
  const state = randomBytes(16).toString("hex");
  const auth = new URL(`${OAUTH}/authorization`);
  auth.search = new URLSearchParams({
    response_type: "code",
    client_id: cfg.LINKEDIN_CLIENT_ID,
    redirect_uri: redirect.href,
    state,
    scope: cfg.LINKEDIN_SCOPES || DEFAULT_SCOPES,
  }).toString();

  const code = await waitForCode(redirect, state, () => {
    console.log(`Open this link and allow access:\n${auth.href}\n`);
    if (!flags["no-open"] && process.platform === "darwin") spawn("open", [auth.href], { stdio: "ignore" });
  });

  const t = await exchangeToken(cfg, { grant_type: "authorization_code", code, redirect_uri: redirect.href });
  const me = await whoAmI({ LINKEDIN_ACCESS_TOKEN: t.access_token });
  writeEnv({ ...tokenUpdates(t), LINKEDIN_PERSON_URN: me.urn });
  report(config(), `connected as ${me.name}`);
});

function waitForCode(redirect, state, onListening) {
  return new Promise((resolveCode, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, redirect.origin);
      if (url.pathname !== redirect.pathname) { res.writeHead(404).end(); return; }
      const headers = { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" };
      // A request without this login's state is not LinkedIn's answer: refuse it and keep waiting.
      if (url.searchParams.get("state") !== state) { res.writeHead(400, headers).end("Not this login."); return; }
      const finish = (status, text, err, code) => {
        res.writeHead(status, headers).end(text);
        clearTimeout(timer);
        server.close();
        err ? reject(err) : resolveCode(code);
      };
      if (url.searchParams.get("error")) {
        const why = url.searchParams.get("error_description") || url.searchParams.get("error");
        return finish(400, `LinkedIn said: ${why}`, new Error(`LinkedIn refused: ${why}`));
      }
      const code = url.searchParams.get("code");
      if (!code) return finish(400, "No code in the answer.", new Error("no code in LinkedIn's answer"));
      finish(200, "Connected. You can close this tab.", null, code);
    });
    const timer = setTimeout(() => { server.close(); reject(new Error("no answer from LinkedIn within 10 minutes")); }, WAIT_MS);
    server.on("error", reject);
    server.listen(Number(redirect.port) || 80, "127.0.0.1", onListening);
  });
}

function report(cfg, what) {
  const days = Math.floor(daysLeft(cfg.LINKEDIN_TOKEN_EXPIRES_AT));
  const refresh = cfg.LINKEDIN_REFRESH_TOKEN
    ? `refresh token valid ${Math.floor(daysLeft(cfg.LINKEDIN_REFRESH_EXPIRES_AT))} more days`
    : "no refresh token (connect again before the token runs out)";
  console.log(`OK: ${what}. Token valid ${days} more days, ${refresh}. Saved in ${envFile()}.`);
}
