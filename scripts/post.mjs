#!/usr/bin/env node
// Post one text file to LinkedIn now.
//
//   node scripts/post.mjs post.txt --dry-run              # checks the text, prints the request, posts nothing
//   node scripts/post.mjs post.txt                        # posts it (public)
//   node scripts/post.mjs post.txt --visibility CONNECTIONS
//
// The file holds only the post text. Prints the post's link.

import { readFileSync } from "node:fs";
import { config, ensureToken, checkText, postBody, publishText, args, main } from "./lib.mjs";

main(async () => {
  const { flags, pos } = args(["dry-run"]);
  if (pos.length !== 1) throw new Error("usage: post.mjs <file.txt> [--dry-run] [--visibility PUBLIC|CONNECTIONS]");
  const visibility = flags.visibility || "PUBLIC";
  let cfg = config();
  const { text, chars, errors } = checkText(readFileSync(pos[0], "utf8"), cfg);
  if (errors.length) throw new Error(`not posted:\n  ${errors.join("\n  ")}`);

  if (flags["dry-run"]) {
    const body = postBody(cfg.LINKEDIN_PERSON_URN || "urn:li:person:<not connected yet>", text, visibility);
    console.log(JSON.stringify(body, null, 2));
    console.log(`DRY RUN: ${chars} characters, checks passed, nothing posted`);
    return;
  }

  ({ cfg } = await ensureToken(cfg));
  const { url } = await publishText(cfg, text, visibility);
  console.log(`posted: ${url}`);
});
