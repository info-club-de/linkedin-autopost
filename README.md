# linkedin-autopost

Post text posts, with or without an image, to your LinkedIn profile on a schedule, from your own machine, through LinkedIn's official API.
Built as an agent skill (Claude Code, Codex and any agent that reads `SKILL.md`), but every script also works
by hand.

- One text file per post, one line per post in a schedule file. That's the whole workflow.
- Official API only ("Share on LinkedIn"): no browser automation, no third-party scheduler, no dependencies
  beyond Node 20+.
- Never posts twice, never posts late: a post that misses its window is reported, not sent hours later.
- Hooks for every event (published, failed, missed, login running out), so you can log posts or get a message.
- macOS launchd helper included; on Linux use cron.

## Requirements

- A LinkedIn account, and a **LinkedIn Page** you administer. LinkedIn only lets you create a developer app
  that is linked to a Page. A small company page is enough; the posts still go to your personal profile.
- Node.js 20 or newer.

## Setup

1. **App.** Open the [LinkedIn developer portal](https://www.linkedin.com/developers/apps), click
   **Create app**, give it a name, pick your Page, upload a logo and accept the terms.
2. **Verify.** In the app's **Settings** tab click **Verify** next to the Page, open the link while logged in
   as an admin of that Page and approve it.
3. **Products.** In the **Products** tab add **Share on LinkedIn** and **Sign In with LinkedIn using OpenID
   Connect**. Both are self-serve and active right away.
4. **Redirect URL.** In the **Auth** tab add `http://localhost:8765/callback` under *Authorized redirect URLs*.
5. **Settings file.**
   ```bash
   cp .env.example .env && chmod 600 .env
   # put the Client ID and Client Secret from the Auth tab into .env
   ```
   To keep the settings in another file (for example a shared `.env` with other keys), set
   `LINKEDIN_ENV_FILE=/path/to/.env`. Only `LINKEDIN_*` lines are read or written; every other line is left
   alone.
6. **Connect.**
   ```bash
   node scripts/connect.mjs        # opens LinkedIn, you click Allow, the token is saved
   node scripts/check-token.mjs    # shows the account and how long the login lasts
   ```

## Usage

Post one file now:

```bash
node scripts/post.mjs my-post.txt --dry-run   # checks it and prints the request, posts nothing
node scripts/post.mjs my-post.txt             # posts it publicly and prints the link
```

Schedule many: write a schedule file, one post per line, time and file separated by a tab. Times are the
machine's local time (`YYYY-MM-DD HH:MM`) or ISO with offset; file paths are relative to the schedule.

```tsv
# when	file
2027-01-04 08:00	posts/001-first-post.txt
2027-01-05 16:30	posts/002-second-post.txt
```

```bash
# see what would happen, now or at any moment
node scripts/run-due.mjs --schedule examples/schedule.tsv --dry-run
node scripts/run-due.mjs --schedule examples/schedule.tsv --dry-run --now 2027-01-04T08:01:00+01:00

# macOS: check every 2 minutes from now on
node scripts/install-macos.mjs --schedule "$PWD/examples/schedule.tsv" --label com.you.linkedin-autopost
node scripts/install-macos.mjs --uninstall --label com.you.linkedin-autopost

# Linux: the same from cron
*/2 * * * * cd /path/to/linkedin-autopost && node scripts/run-due.mjs --schedule /path/to/schedule.tsv
```

How the scheduler decides:

- A post is due from its time until `--window` minutes later (default 120). After that it is marked *missed*
  and reported, never posted late.
- The first run records when it started. Everything already due by then is skipped quietly, so a new or lost
  state folder never reposts what went out before. Install the scheduler before the first post is due.
- At most one post per run, oldest first. Every post is recorded in `state/state.json` (next to the schedule,
  or `--state DIR`) as *pending* before the request goes out, and as *posted* with its link after.
- Only failures that surely created nothing are retried: no connection, 429, 503, and login problems found
  before sending. A request that may have reached LinkedIn without a clear answer (timeout, other 5xx, a run
  that died mid-request) is marked *unknown* and reported, so you check the profile instead of getting a
  double post.
- LinkedIn refusing the post, a file failing the text checks, or a text identical to one already posted is
  recorded as *rejected* and reported once.

## Images

Put an image next to a post with the same name: `001-first-post.txt` and `001-first-post.png` (png, jpg or
gif). It is uploaded first and shown under the text. 1080 x 1350 (4:5) fills the most room in the mobile feed.
If the upload fails, nothing is posted and later runs try again until the window ends.

`LINKEDIN_REQUIRE_IMAGE=1` in the settings file (or `--require-image` when installing) refuses every post that
has no image, and the dry run lists them, so a batch never goes out half without pictures.

## Hooks

Set `LINKEDIN_ON_EVENT` to a shell command (in the settings file, or with `--hook` when installing). It runs
after each event with these variables, and never receives the token or the client secret:

| Variable | Value |
|---|---|
| `LI_EVENT` | `published`, `failed`, `missed`, `token-expiring`, `token-refreshed` |
| `LI_FILE` | absolute path of the post file |
| `LI_AT` | scheduled time (ISO) |
| `LI_URL`, `LI_URN` | link and id of the published post |
| `LI_MESSAGE` | what went wrong, in words |
| `LI_IMAGE` | the image that went out with the post, if any |

`examples/on-event.sh` prints one line per event. Use it to log posts in a spreadsheet or Notion, or to send
yourself a message.

## The login

LinkedIn's token lasts 60 days. Some apps also get a refresh token; then the scheduler renews the login by
itself. Without one, the `token-expiring` hook fires three times: 10 days, 3 days and 24 hours before the
end. Run `node scripts/connect.mjs` again (one click on Allow); the next login gets its own three warnings.

## Text checks

Before posting, every file is checked: not empty, at most 3,000 characters, no invisible characters
(zero-width spaces, soft hyphens). `LINKEDIN_BANNED_CHARS` adds your own characters, for example the em dash (U+2014) if your posts may not
contain one. A file that fails is never sent.

## Install as an agent skill

```bash
git clone https://github.com/info-club-de/linkedin-autopost ~/.claude/skills/linkedin-autopost
```

For Codex or other agents, clone it into their skills folder (for example `~/.agents/skills/`).

## Security

- The settings file is read line by line: only `LINKEDIN_*` keys, nothing is executed. Tokens are written
  back atomically with mode 600, and never printed; error messages are redacted.
- The login callback listens on `127.0.0.1` only, checks a random `state` value and stops after one answer
  or 10 minutes.
- Hooks run without the token or the client secret in their environment. A hook is a command you configure
  yourself: treat `LINKEDIN_ON_EVENT` like any other line of your shell config. Keep secrets out of the hook
  string itself (let the hook read them from a file); the launchd plist is written with mode 600 anyway.
- `.env`, `state/` and logs are git-ignored. Anyone with your token can post as you: keep the file private
  and revoke the app's access under LinkedIn *Settings > Data privacy > Permitted services* if it leaks.

## Limits

- Text, or text with one image. No videos, documents, carousels or several images.
- Posts scheduled this way do not show in LinkedIn's own scheduled list; they exist once published.
- The machine has to be awake and online at the scheduled times.

## Tests

```bash
node --test test/
```

The tests replace `fetch` with a fake LinkedIn; nothing goes over the network.

## License

MIT
