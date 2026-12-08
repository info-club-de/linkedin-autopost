#!/usr/bin/env node
// Shows who the token posts as and how long it lasts. Exit code 1 when it does not work.
//
//   node scripts/check-token.mjs

import { config, whoAmI, daysLeft, requireKeys, main } from "./lib.mjs";

main(async () => {
  const cfg = config();
  requireKeys(cfg, ["LINKEDIN_ACCESS_TOKEN"]);
  const me = await whoAmI(cfg);
  const days = Math.floor(daysLeft(cfg.LINKEDIN_TOKEN_EXPIRES_AT));
  console.log(`account:  ${me.name} (${me.urn})`);
  console.log(`token:    ${Number.isFinite(days) ? `valid ${days} more days (${cfg.LINKEDIN_TOKEN_EXPIRES_AT})` : "expiry unknown"}`);
  console.log(`refresh:  ${cfg.LINKEDIN_REFRESH_TOKEN ? `yes, until ${cfg.LINKEDIN_REFRESH_EXPIRES_AT || "unknown"}` : "no (connect again before the token runs out)"}`);
  if (cfg.LINKEDIN_PERSON_URN && cfg.LINKEDIN_PERSON_URN !== me.urn) {
    throw new Error(`LINKEDIN_PERSON_URN (${cfg.LINKEDIN_PERSON_URN}) is not the token's account (${me.urn}): run connect.mjs again`);
  }
});
