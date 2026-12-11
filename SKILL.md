---
name: linkedin-autopost
description: Post or schedule LinkedIn posts (text, optionally with one image) to the user's LinkedIn profile through LinkedIn's official API. Use when the user wants a LinkedIn post published now or at a set time, wants a batch of posts scheduled from text files, wants to check the LinkedIn login, or asks why a scheduled post did not go out.
---

# LinkedIn autopost

Publishes text posts, each optionally with one image, to the user's personal LinkedIn profile with the "Share on
LinkedIn" API. One text file per post, plus an image with the same name (`001.txt`, `001.png`) if it has one; a schedule file lists when each goes out; `run-due.mjs` (run every couple of minutes by launchd or
cron) posts what is due.

`<skill>` is the folder of this file. Scripts run with `node <skill>/scripts/<script>.mjs`. Settings come from
`<skill>/.env`, or the file in `LINKEDIN_ENV_FILE`.

## Publishing is public: confirm first

A post is public at once. Before posting or arming a schedule, get an explicit yes on:

1. the exact text, shown word for word (for a batch: the schedule and the folder, and that they read the
   posts),
2. the time (now, or the schedule).

Approval of one post does not carry over to the next, unless the user approved the whole schedule. Never write
a post and publish it unseen.

## Setup check (once per session)

```bash
node <skill>/scripts/check-token.mjs
```

It prints the account and how long the login lasts. An error means it is not connected or the login ran out:
follow README.md "Setup", then `node <skill>/scripts/connect.mjs` (the user clicks Allow in the browser).
Never ask the user to paste the client secret or a token into the chat, and never print them.

## Post one now

```bash
node <skill>/scripts/post.mjs post.txt --dry-run   # must end with "DRY RUN: ... nothing posted"
node <skill>/scripts/post.mjs post.txt             # prints the link
```

## Schedule a batch

1. Schedule file, one line per post, tab-separated: `2027-01-04 08:00<TAB>posts/001.txt` (local time, or ISO
   with offset; paths relative to the schedule).
2. Dry run: `node <skill>/scripts/run-due.mjs --schedule schedule.tsv --dry-run`. It must say
   `all N files pass the checks` and shows how many posts have an image. Add `--now <ISO time>` to see what a
   given moment would do. To make images mandatory, set `LINKEDIN_REQUIRE_IMAGE=1` (or install with
   `--require-image`).
3. Arm it (macOS): `node <skill>/scripts/install-macos.mjs --schedule /abs/schedule.tsv --label <label>`.
   Linux: cron line in README.md.
4. Status: `state/state.json` next to the schedule records every post (`posted` with link, `missed`,
   `rejected`, `unknown`, `skipped`). The log is `~/Library/Logs/<label>.log`.

## Tell the user

- Scheduled posts do not appear in LinkedIn's scheduled list; they exist once published.
- The machine must be awake and online at the times. A post more than `--window` minutes late (default 120)
  is reported as missed instead of going out late.
- The login lasts 60 days. Without a refresh token they must run `connect.mjs` again before it ends; the
  `token-expiring` hook warns 10 days, 3 days and 24 hours ahead.
- To change a scheduled post, edit its file before its time. To drop one, remove its line from the schedule.

## Failure guide

| State or message | Meaning | Fix |
|---|---|---|
| `LINKEDIN_ACCESS_TOKEN not set` | not connected | `connect.mjs` |
| `HTTP 401` | login ran out or was revoked | `connect.mjs`; the post retries until its window ends |
| `HTTP 403` | the app lacks Share on LinkedIn, or the scope is missing | add the product, then `connect.mjs` |
| `rejected` with `HTTP 422` | LinkedIn refused the text, often a duplicate | change the text, add a new line to the schedule |
| `rejected` with a check message | the file failed the text checks | fix the file, add a new line to the schedule |
| `unknown` | the request may have gone through without an answer | look at the profile; never resend blindly |
| `missed` | the scheduler did not post within the window | check the log, the Mac's power and network |
