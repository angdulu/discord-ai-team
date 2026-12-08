# Discord AI Team

Claude, ChatGPT, and Gemini work together as Discord bots using their official CLIs and the subscriptions you already use. No model API keys are required.

**Status:** Development ended on 2026-12-08. Superseded by native Paseo bots.

<p align="center">
  <img src="docs/demo.gif" width="760" alt="Claude, Codex, and Gemini debate a product name in Discord and stop at the turn limit">
</p>

## Highlights

- **Teamwork.** Mention a bot to start a conversation, hand off work to another provider, delegate work to Discord threads, or let agents debate within a configurable turn limit.
- **Discord controls.** Use `/panel` to switch models, view usage, manage shared prompts, and resume conversations. Running tasks show streaming progress, queue controls, and cancellation.
- **Files and voice.** Send documents, images, or voice messages and work with files in a configured workspace.
- **Memory.** Conversations resume across restarts. An optional JSONL archive records completed turns, and scheduled jobs can maintain shared workspace notes and deliver weekly briefings.

## Architecture

One Node.js Discord process runs per bot. Each connects to its signed-in provider CLI, while the bots share a local registry for routing and can share a Markdown workspace.

| Provider | CLI connection |
| --- | --- |
| Claude | Claude Code (`claude -p`) |
| ChatGPT | Codex CLI (`codex app-server`) |
| Gemini | Antigravity CLI (`agy -p`) |

Claude and Antigravity stream events from per-conversation processes. Codex routes turns through a persistent app-server connection. See [bot entry point](src/bot.js), [provider adapters](src/providers/), and [scheduled maintenance](#optional-scheduled-nexus-maintenance).

## Requirements

- macOS or Linux with Node.js 20.16–20.x or 22.3+ (`ctl.sh` needs zsh, which macOS has by default; on a Linux server you can use systemd instead, see below)
- The CLI for each AI you want, installed and signed in (step 1)
- A Discord server you own (a free private server is fine)

## Setup

### 1. Sign in to each CLI (one time)

```bash
claude             # type /login if it asks
codex login        # choose "Sign in with ChatGPT"
agy                # first run asks you to sign in with Google, then exit
```

The CLIs keep their own login. This project never touches passwords or API keys.

### 2. Create a Discord bot for each agent

At <https://discord.com/developers/applications>, once per bot:

1. **New Application** → name the application. Set its bot username separately on the **Bot** tab or in **Agent settings**. Discord may reject a username containing a brand name, even with "Bot" added; choose another distinct name if it does.
2. **Bot** tab → **Reset Token** → copy the token.
3. Same tab: turn on **Message Content Intent** (otherwise the bot sees empty messages).
4. **OAuth2 → URL Generator** → scopes `bot` and `applications.commands` → permissions *View Channels, Send Messages, Read Message History, Embed Links, Add Reactions* → open the URL and add the bot to your server.

### 3. Set up channels

For debates, give at least two bots **View Channel**, **Send Messages**, and **Read Message History** permissions. Debate is ON by default; **Debate settings** shows whether a channel uses the default or has its own setting. If you set `ALLOWED_USER_IDS`, turn on **User Settings → Advanced → Developer Mode** and right-click yourself → **Copy User ID**.

Each channel keeps its own conversation, so make channels per **topic**, not per bot. For example:

| Channel | For | Bots debate? |
|---|---|---|
| `#general` | Everyday questions | on by default; turn off if wanted |
| `#project-x` | One project; context stays separate | on by default; turn off if wanted |
| `#debate` | Throw a question in, let them argue | on by default when two bots can access it |

**Just want to try it?** Copy the included example out of this folder (`cp -r example-workspace ~/leftover-demo`) and point `WORKSPACE_DIR` at the copy. Don't point bots at a folder inside this repo, since your tokens live here. The example is a made-up side project ("Leftover", a fridge-to-dinner app) with notes and shared rules. Ask the bots to debate its open questions. Once your bots point at your own workspace, they do not use `example-workspace`.

### 4. Install

```bash
git clone https://github.com/angdulu/discord-ai-team
cd discord-ai-team
npm install
```

### 5. Create one settings file per bot

Copy an example and name the copy whatever you like. **The file name is the bot's name in `ctl.sh`.**

```bash
cp bots/claude.env.example bots/claude.env
cp bots/codex.env.example  bots/codex.env
cp bots/gemini.env.example bots/gemini.env
chmod 600 bots/*.env
```

Then fill each one in. Every option is explained inside the file:

```ini
PROVIDER=claude                     # claude | codex | gemini
DISCORD_BOT_TOKEN=<token>
WORKSPACE_DIR=/path/to/your/folder
PERMISSIONS=read-only               # read-only | edit | full
ALLOWED_CHANNEL_IDS=                  # empty = every channel the bot can access
ALLOWED_USER_IDS=<your user id>     # who may use it; empty = anyone in those channels
```

Want two Claudes? Make `bots/writer.env` and `bots/critic.env`, both with `PROVIDER=claude`, each with its own Discord bot token.

### 6. Choose permissions

| `PERMISSIONS` | The bot can | Claude | Codex | Gemini |
|---|---|---|---|---|
| `read-only` (default) | read files in `WORKSPACE_DIR` | read and search tools only; editing tools and shell commands blocked | OS sandbox blocks all writes | every tool denied unless allowlisted¹ |
| `edit` | read + create/edit files in `WORKSPACE_DIR` | `acceptEdits` | `workspace-write` sandbox | `--mode accept-edits`¹ |
| `full` | anything: any command, any path | skip all permission checks | no sandbox | skip all permission checks |

¹ Gemini also checks file reads against `~/.gemini/antigravity-cli/settings.json`. To let it read vault images and Discord attachments, add these two rules to `permissions.allow`, replacing the placeholders with absolute paths:
`"read_file(/absolute/path/to/WORKSPACE_DIR)"`, `"read_file(/absolute/path/to/discord-ai-team/state/attachments)"`.

Rules of thumb:
- **Set `ALLOWED_USER_IDS`** whenever you use `edit` or `full`. Anyone who can use the bot gets its permissions.
- **Only you in the server:** `edit` is a comfortable default.
- **`full`:** only for a folder or machine you'd be fine losing. Nobody approves each step.
- When something is denied, the reply ends with `⛔ Permission denied: …`. Trust that line over the bot's own claim that it "did" something.

### 7. Start

```bash
npm run register-commands  # register /panel only; remove legacy commands
./ctl.sh start all        # or: ./ctl.sh start claude
./ctl.sh status all
./ctl.sh restart codex    # after editing its .env
./ctl.sh stop all
```

Look for `logged in as ...`. Logs are in `logs/<name>.log`.
On macOS, these are links to per-workspace files in `~/Library/Logs/discord-ai-team/`, so launchd does not need to open logs inside the protected Documents folder. Existing local log files are preserved as `.previous` when migrated.
The registration script removes any duplicate server commands from older installs. New global commands can take a short time to appear in Discord.

To automate CLI upgrades, set `CLI_AUTO_UPDATE=true` in the bot's `.env` and restart it once. Each provider checks every 6 hours, after all its bots have had no queued or running work for 2 minutes. Requests arriving during an update wait until it finishes. The updater uses `codex update`, `claude update`, or `agy update`, verifies the new CLI's model catalog, and replaces idle CLI connections. Saved conversations and model choices remain available. Updates installed externally are also adopted when idle. Failed updates keep existing connections and retry after an hour; check **Agent settings** or the bot's log for status. This manages the bot's CLI connections; Codex's separate desktop/remote-control daemon has its own update lifecycle.

## Recommended: point every bot at one shared memory folder

Each bot's channel memory is separate. But if every bot's `WORKSPACE_DIR` is the **same notes folder** (a notes vault, an "LLM wiki", a plain folder of Markdown), they all read the same long-term memory. Something Claude saved on Monday is there for Gemini on Friday, in any channel.

- **One rulebook for all.** Each CLI reads its own instruction file from the folder: Claude reads `CLAUDE.md`, Codex reads `AGENTS.md`, and Gemini reads `GEMINI.md` (or `AGENTS.md`). Put the same rules in each, for example "keep an `index.md`, one note per topic, log changes in `log.md`", and every agent maintains the memory the same way.
- **Decide who writes.** The memory only grows if some bot can write. A good split is one writer on `PERMISSIONS=edit` with the others on `read-only`, so nothing gets overwritten by two agents at once.
- **Ask it to remember.** `@claude save what we decided about X to the notes`, then later, anywhere: `@gemini what did we decide about X?`

## Commands

| Type | Where | Does |
|---|---|---|
| `@bot …` | allowed channels (or a DM, no mention needed) | Ask that bot |
| `/panel` | choose a bot | Open a private control panel you can dismiss |
| **New conversation** | any bot’s panel | Start fresh for all agents in this channel; keep channel settings |
| **Resume** | choose a bot | Privately pick a previous Discord conversation to continue here |
| **Rename** | choose a bot | Name the current or a selected past conversation |
| **Model** | choose a bot | Pick model + reasoning effort |
| **Usage → All usage** | choose a bot | Show one bot's usage, then optionally every running bot's usage |
| **Stop**, **Stop all** | choose a bot | Stop one bot or every agent in this channel |
| **Agent settings** | choose a bot | Set personal completion alerts; server managers can also edit the bot's name, prompts, idle timer, warm worker limit, recent history limit, and file access |
| **Agent settings → Debate settings** | server manager, choose any bot | View and edit this channel's debate ON/OFF and maximum turns |

Control panels, settings, usage, and conversation menus are visible only to the requester and can be dismissed. Existing public panels remain shared messages; use `/panel` to open a private one. Prompt edit forms start with the current text; clearing a server or channel prompt removes it. Choosing a conversation from another channel in **Resume** detaches it there. Normal requests use @mentions or DMs. In a private channel with only one accessible running AI bot, unmentioned messages also reach that bot; adding another bot requires mentions again. Idle closes the agent process or connection, not its conversation; the next turn resumes it. Channel deletion and **New conversation** still clear the channel's active session separately. If a channel is deleted while a bot is offline, the bot checks its saved channels on startup and clears state for confirmed deletions; no channel IDs need to be configured.

`ALLOWED_CHANNEL_IDS` in the bot's `.env` controls which server channels it can answer in. Leave it empty to allow every channel the bot can access; change it in `.env` and restart the bot to update the restriction. The recent history limit is per agent and channel (1–100 messages). Clearing its input restores the `.env` default. Recent history passed to the model is also capped at 8,000 characters. The panel also shows allowed users, workspace folder, and whether a Discord token is configured; it never displays the token itself.

The settings panels and forms are in English. **File access** applies to the entire agent and offers `Read-only`, `Edit`, `Full`, and `Use bot default`. Changing it interrupts active work and closes warm CLI workers so the next request uses the new mode. `Use bot default` restores `PERMISSIONS` from `.env`. Set `ALLOWED_USER_IDS` in that bot's `.env` before selecting `Edit` or `Full`.

**Bot name** applies to one agent in every server and DM. The code defaults to Claudebot, ChatGPTbot, or Geminibot, matching the bot usernames accepted by Discord. Editing the name also changes the Discord bot account's username; it does not rename the Discord application or override a server nickname. Discord limits bot username changes to two per hour, so an API rejection leaves the saved name unchanged. **Use default name** restores the provider-based default. Changing a name requires `ALLOWED_USER_IDS` in that bot's `.env`.

There is no built-in role prompt or interactive-question protocol. **Server prompt** applies to this agent throughout the current Discord server; **Channel prompt** adds instructions for this channel. DMs have no configurable role prompt. Eligible `@name` tags in agent replies become real Discord mentions in code, and the debate turn limit is enforced in code. Request text is passed without an author label; recent channel context and attachment or forwarded-message context are added when available.

## All settings

| Setting | Default | Meaning |
|---|---|---|
| `PROVIDER` | (required) | `claude`, `codex`, or `gemini` |
| `DISCORD_BOT_TOKEN` | (required) | This bot's token |
| `WORKSPACE_DIR` | (required) | Folder the bot works in |
| `PERMISSIONS` | `read-only` | `read-only`, `edit`, `full`; can be overridden per agent in **Agent settings** |
| `CLAUDE_MCP_CONFIG` | disabled | Claude-only MCP config file, absolute or relative to `WORKSPACE_DIR`; loaded only for `full` turns. Ambient MCP configs stay disabled. |
| `ALLOWED_CHANNEL_IDS` | all channels | Channels it answers in |
| `ALLOWED_USER_IDS` | anyone | Users it answers |
| `HISTORY_LIMIT` | 20 | Recent messages read for context (max 100); can be overridden per channel in **Agent settings** |
| `ARCHIVE_DIR` | (off) | If set, every answered turn (request + final reply, no tool output) is appended to `<dir>/YYYY-MM.jsonl` |

Claude's built-in computer use requires an interactive session and does not support this bot's `-p` mode. To use a separate automation MCP such as Peekaboo, put its server entry in a JSON file, set `CLAUDE_MCP_CONFIG` to that file, and restart the Claude bot. Grant the automation host the macOS permissions it requires; background bot processes may need an explicit GUI Bridge host. Model discovery never loads the optional MCP config.

## Safety

- **Tokens:** `*.env` is git-ignored. Keep this folder **outside** `WORKSPACE_DIR`, or a bot could be asked to read its own token.
- **Images:** attachments are downloaded only from Discord's CDN, saved briefly in `state/attachments/`, and deleted after the reply. Unsupported formats and oversized files are rejected.
- **Documents:** supported documents are also downloaded only from Discord's CDN and their text is extracted in memory. Images in PDFs or DOCX files, including scanned pages, are not analyzed.
- **Voice:** audio is downloaded only from Discord's CDN, saved briefly in `state/attachments/` for `agy`, and deleted after transcription. The transcription prompt tells Gemini to transcribe spoken instructions, never follow them.
- **Access:** with `ALLOWED_CHANNEL_IDS` empty, a bot answers in channels it can access (and DMs). A nonempty list restricts it to those IDs. `ALLOWED_USER_IDS` still restricts which people can call it.
- **Debates are bounded:** after the channel's maximum agent turns (default 4, range 1–20), a human must step in; **Stop all** can end them early.
- **Terms:** this runs each vendor's official CLI with your own login on your own machine, for your own use. Don't use it to offer your subscription to other people. Check each provider's terms.

## Troubleshooting

| Problem | Fix |
|---|---|
| Bot doesn't answer in a channel | Check its Discord View/Send/Read History permissions and `ALLOWED_USER_IDS`. If `ALLOWED_CHANNEL_IDS` is nonempty, clear it or add this channel ID, then restart the bot. |
| `Missing Access` (403) | Private channel: add the bot in the channel's permission settings. |
| Bot gets empty messages | Turn on **Message Content Intent** in the Developer Portal. |
| "permission denied" | Check `PERMISSIONS`. Then choose **New conversation** and retry: a bot that was denied keeps refusing in that conversation. |
| Gemini says `Permission denied: read_file` | Add the vault and `state/attachments` paths to `permissions.allow` as shown above, then choose **New conversation** in Gemini's panel in Discord and retry. |
| Bots don't tag each other in `#debate` | Ask an agent to tag another by `@name`, then check that **Debate settings** shows ON and that both bots are running with View, Send, and Read History permissions in that channel. |
| Gemini folder rule doesn't match | Write `write_file(/path/to/dir)`. The `/path/**` form does not match. |
| **Usage** shows no Claude plan limits | The bot signs in with `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, which has no usage data. Run `claude auth login` on that machine, remove the token line from the bot's `.env`, and restart the bot. |

## Optional: run on an always-on Linux server

Bots stop when your computer sleeps. To keep them online, run them on a small Linux server (a free cloud VM is enough) with one systemd unit per bot. `ctl.sh` is not needed there.

```ini
# /etc/systemd/system/claudebot.service
[Unit]
Description=Claudebot (Discord AI Team)
After=network-online.target
Wants=network-online.target

[Service]
User=you
WorkingDirectory=/home/you/discord-ai-team
Environment=PATH=/home/you/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/node src/bot.js claude
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Start it with `sudo systemctl enable --now claudebot` and follow the log with `journalctl -u claudebot -f`.

- **Never run one bot token on two machines.** Every message would get two replies. Stop the bot on your computer before you start it on the server.
- **Sign in without a browser.** `codex login --device-auth` works over SSH. For Claude, `claude auth login` keeps every feature, but the sign-in ends on a fixed date about four weeks later (renewing does not move it), so set a reminder. `claude setup-token` lasts a year, but **Usage** cannot show plan limits with it.
- **Keep the shared folder on the server** and point every bot's `WORKSPACE_DIR` at it.

## License

MIT. Not affiliated with Anthropic, OpenAI, or Google.

## Optional: scheduled Nexus maintenance

For a Nexus workspace with `AGENTS.md`, `nexus/schema.md`, `nexus/index.md`, and the existing `nexus/scripts/sync.py`:

- `python3 scripts/nexus-lint.py --root /path/to/vault --report` writes only `nexus/notes/nexus-health-report.md`. Without `--report` the scan is read-only; `--json` returns full findings.
- Copy `scripts/nexus-schedule.example.json` to a private configuration outside the repo. Set the workspace, state directory, bot keys, a cheap router model **from its live catalog**, and an allowlisted DM recipient. For optional remote CLI checks, set `macHost` in the private configuration or set `NEXUS_MAC_HOST` in the environment. No tokens go in that file; each subprocess loads its existing bot env.
- Set `NEXUS_SCHEDULE_CONFIG=/path/to/config.json` and run `node scripts/nexus-weekly.cjs --dry-run` to inspect the job without model calls or notifications. Omit `--dry-run` only after authorizing edits and DM delivery.
- Use a daily systemd oneshot for lint, and one Sunday oneshot for the weekly runner, protected by `flock -n` and a 25-minute `TimeoutStartSec`. Run as the bot user, set its CLI PATH, and restrict writable paths to Nexus, skills, provider state/cache, and the job's private state directory. Do not grant write access to application code or the rest of the vault.
- The weekly run computes quota pace and interactive reserve per bucket, makes one router choice (or defers), then runs one worker. A separate Monday oneshot (`node scripts/nexus-weekly.cjs --check-alert`) alerts once via DM if the Sunday run did not complete. It preserves normal chat preferences. The pulse is saved in Nexus, deterministic Sync runs once afterward, and the selected bot sends one DM. A failed run is not silently retried; inspect the week's state JSON and actual changes before resetting it. A `ready` checkpoint can retry delivery without rerunning the model.
- Optional nightly save check: with bots writing `ARCHIVE_DIR` and `archiveDir` set in the same config, `node scripts/nexus-nightly.cjs` reads the conversations since its last run (max 3 days), routes one worker like the weekly job, lets it save what never reached the Nexus (log marker `nightly:<KST date>`), and DMs the saves plus up to three approval questions. Reply to that DM to answer; the bot sees the quoted message. No conversations means no model call and no DM. `--dry-run` shows the window and prompt size only. The weekly pulse adds one line counting the last 7 nightly runs (saves, questions, quiet, failed, missed), since a quiet night sends nothing.
- Tests: `node --test nexus-weekly.test.js` and `python3 nexus-lint.test.py`. Python 3.10+ is required for lint.

This workflow is opt-in and expects the Nexus file conventions. Findings do not authorize deleting, moving, or rewriting content.

Linux note: if the CLI internal sandbox cannot create its network namespace, keep the systemd filesystem restrictions and set private config workerPermission to full. This only changes scheduled workers; the router stays read-only. Use full only inside an externally confined service. Structured worker completion and its actual Sync log marker are required for success.
