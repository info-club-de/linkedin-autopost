#!/usr/bin/env node
// Post one text file to LinkedIn now.
//
//   node scripts/post.mjs post.txt --dry-run              # checks the text, prints the request, posts nothing
//   node scripts/post.mjs post.txt                        # posts it (public)
//   node scripts/post.mjs post.txt --visibility CONNECTIONS
//
// The file holds only the post text. An image with the same name (post.png, post.jpg) is attached; --image
// picks another one, --no-image posts text only. Prints the post's link.

import { readFileSync, existsSync } from "node:fs";
import { config, ensureToken, checkText, postBody, publishText, imageFor, args, main } from "./lib.mjs";

main(async () => {
  const { flags, pos } = args(["dry-run", "no-image"]);
  if (pos.length !== 1) throw new Error("usage: post.mjs <file.txt> [--dry-run] [--visibility PUBLIC|CONNECTIONS] [--image file | --no-image]");
  const visibility = flags.visibility || "PUBLIC";
  let cfg = config();
  const { text, chars, errors } = checkText(readFileSync(pos[0], "utf8"), cfg);
  if (errors.length) throw new Error(`not posted:\n  ${errors.join("\n  ")}`);
  const image = flags["no-image"] ? null : typeof flags.image === "string" ? flags.image : imageFor(pos[0]);
  if (image && !existsSync(image)) throw new Error(`not posted: image ${image} not found`);

  if (flags["dry-run"]) {
    const body = postBody(cfg.LINKEDIN_PERSON_URN || "urn:li:person:<not connected yet>", text, visibility, image ? "urn:li:digitalmediaAsset:<after upload>" : null);
    console.log(JSON.stringify(body, null, 2));
    console.log(`DRY RUN: ${chars} characters, ${image ? `image ${image}` : "no image"}, checks passed, nothing posted`);
    return;
  }

  ({ cfg } = await ensureToken(cfg));
  const { url } = await publishText(cfg, text, visibility, image);
  console.log(`posted: ${url}`);
});
