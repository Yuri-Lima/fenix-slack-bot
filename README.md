<div align="center">

<img src="assets/icon.png" alt="Fenix" width="140" height="140" />

# Fenix

**An AI DevOps teammate that lives in Slack.**

Fenix explains why your CI broke, tracks flaky tests over time, manages YouTrack tickets, and reads your codebase,
all from a Slack thread. Built on [Bolt for JavaScript](https://tools.slack.dev/bolt-js/) and the
[Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview).

![Node.js](https://img.shields.io/badge/node-%E2%89%A520.11-339933?logo=node.js&logoColor=white)
![Slack Bolt](https://img.shields.io/badge/Slack-Bolt%205-4A154B?logo=slack&logoColor=white)
![Claude Agent SDK](https://img.shields.io/badge/Claude-Agent%20SDK-D97757?logo=anthropic&logoColor=white)
![Socket Mode](https://img.shields.io/badge/transport-Socket%20Mode-0B7285)
![Tests](https://img.shields.io/badge/tests-node%3Atest-2F9E44)
![License](https://img.shields.io/badge/license-MIT-blue)

[Features](#features) · [Tools](#tool-catalog) · [Architecture](#architecture) · [Configuration](#configuration) · [Deployment](#deployment) · [Development](#development)

</div>

---

## Why Fenix

CI notifications tell you *that* a build failed. Fenix tells you **why**, **since when**, and **whose change most likely
caused it**, as a threaded reply under the notification, before anyone has opened a browser tab.

Beyond that, Fenix is a conversational agent with direct, scoped access to the systems an engineering team lives in
(TeamCity, YouTrack, GitLab), so questions like *"what broke the frontend e2e suite this morning?"* or *"open a bug
for this and assign it to me"* get answered in the thread where they were asked.

## Features

| | Capability | What it does |
|---|---|---|
| 🔴 | **Automatic build-failure analysis** | Watches TeamCity notifications in Slack and replies in-thread with new vs. pre-existing failures, flaky tests, the real error behind Cypress/Docker boilerplate, and a ranked list of likely-culprit commits. Workers SIGKILLed by the host (OOM) are reported as infrastructure, not blamed on commits. |
| 📈 | **Grafana alert analysis** | Explains each Grafana alert from real metrics and logs: whether load was real CPU pressure or waiting tasks, which of the app's health checks failed, whether the machine is unreachable, which errors coincided, how often it repeats, and what to do next. Fleet-wide alerts are reported as one central cause. |
| 🪵 | **Server logs on request** | Ask "what happened on web-01 in the last 5 minutes?" (or yesterday at 11:10) and Fenix reads that server's logs from Grafana Loki (read-only), resolves the name you typed, groups repeated lines into a timeline with secrets masked, and answers your question instead of pasting logs. |
| 🖼️ | **Reads screenshots, PDFs and logs** | Attach a screenshot, a PDF or a log file to a DM or mention (an error dialog, a Grafana panel, a report, an exported log) and Fenix reads it with your question, then checks the servers or code it points to. |
| ♻️ | **Flaky-test tracker** | Answers "what's flaky?", "what got worse this week?", and "when did this test start failing?" from TeamCity's test history. |
| 🎫 | **YouTrack assistant** | Search, read, create, and update issues in natural language, with a **Confirm** button under the exact change before any write. |
| 🧭 | **Codebase navigator** | Read-only GitLab access to search code, read files, browse directories, and inspect recent commits. |
| 📝 | **"Create YouTrack Ticket" shortcut** | Message shortcut that turns any Slack message (and its surrounding context) into a pre-filled ticket. |
| 💬 | **"Ask Fenix" shortcut** | Ask Fenix about any message, even in a DM between two people, where Slack does not let an app be added. It answers in your DM with Fenix with all its tools. |
| 📊 | **Usage tracking and budgets** | Every agent reply ends with its model, tokens, cost and steps, plus the month to date. Every run is logged to a monthly file, and `report` gives a full usage report computed in code (no AI tokens). Daily, monthly and team spending limits keep the team from using up the API credits. |
| 🔌 | **Claude Code connection (MCP)** | An authenticated MCP endpoint serves Fenix's read-only tools (TeamCity, flaky tests, server health and logs, codebase, YouTrack search, usage) to Claude Code, plus `slack_send_message` for the owner, so Claude can write a message and post it as Fenix. All service tokens stay on the Fenix server. |
| 🌍 | **German translation for owners** | For owners who do not read German (`translate.userIds`): German messages in threads they write in or are mentioned in are translated in the thread with a mention, into English or Brazilian Portuguese, with a button to switch language or stop. |
| 🔐 | **Saved passwords** | `@Fenix save a password` opens a form: name, password, and how long to keep it. Until then anyone in the workspace can ask (`@Fenix password for staging database`) and sees it in a private window; after that it is deleted. Encrypted at rest, and never seen by the AI. |
| 🧹 | **Thread cleanup** | `@Fenix delete` removes every message Fenix posted in a thread. |
| 💬 | **Feedback loop** | 👍/👎 buttons on every answer plus conversational feedback capture, stored for the owner to review. |
| 🛡️ | **Guardrails** | Owner allowlist, prompt-injection and credential-probing detection with strikes, a strict tool allowlist, and redaction rules. |

## How to talk to Fenix

| Where | How | Behaviour |
|---|---|---|
| **Direct message** | Just write | Fenix answers in a thread and keeps context across follow-ups. |
| **Channels and threads** | `@Fenix <question>` | Fenix replies **only when mentioned**, including inside threads it already joined. A mention resumes that thread's conversation. |
| **TeamCity notifications** | Nothing; automatic | Failed-build messages from the TeamCity app get an analysis reply, no mention needed. |
| **Grafana alerts** | Nothing; automatic | Each firing alert from the Grafana app gets an analysis: in the alert's thread (`grafana.replyMode: "thread"`) or as a preview in the admin DM (`"dm"`). |
| **GitLab pipelines** | Nothing; automatic | The merge request's author gets a DM when its pipeline fails or has passed; failures on the default branch and of scheduled pipelines also go to a channel (see *GitLab pipeline messages*). Off by default. |
| **App Home** | Open the Home tab | A summary of what Fenix can do and how to reach it. |
| **Assistant panel** | *Add Agent → Fenix* | Suggested prompts for builds, flaky tests, and tickets. |
| **Message shortcut** | ⋯ → *Create YouTrack Ticket* | Opens a ticket form pre-filled from the message. |
| **Message shortcut** | ⋯ → *Ask Fenix* | Owners and allowed users: ask about the message and its thread from any conversation; the answer starts a thread in your DM with Fenix (see *Ask Fenix shortcut*). |
| **Message shortcut** | ⋯ → *Save password* | Owners and allowed users: the form to save a password, with the message's text filled in to cut down. Delete the message afterwards. |
| **Message shortcut** | ⋯ → *Translate message* | Owners in `translate.userIds`: translates the message from any language into theirs, in a window only they see (see *Translations*). |

### Commands

| Command | Who | Effect |
|---|---|---|
| `limits` / `limit @name 5/day [50/month] [until end of month]` / `limit @name reset` (DM, or after `@Fenix`) | Owners | Show everyone's spending limits and spend, or change one person's (see *Budgets*). Run in code, so it works even while the API credits are used up. |
| `report [period]` (DM) / `@Fenix report [period]` | Owners | Full usage report: replies, tokens, cost, cache share, per-reply averages and p50/p95 time, by model, user, day and tool, costliest replies, and rule-based analyses. Period: `7d`, `24h`, `last-month`, `2026-10`; default this month. Built in code, so it costs no AI tokens. |
| `translate` / `translate pt` / `translate en` / `translate off` / `translate on` (DM) | Owners in `translate.userIds` | Show or change your translation settings: the language, or stop and resume everywhere. Run in code (no AI tokens). See *Translations*. |
| `@Fenix translate pt` / `en` / `off` / `on` (in a thread) | Owners in `translate.userIds` | The same for that thread only; the answer is shown only to you. |
| `save a password` (DM, or after `@Fenix`) | Owners and allowed users | Opens a form to save a password until a day, a time or for a duration (`4h`, `1d`, `2w`). Type the password in the form, never in a message. |
| `passwords` / `password for <name>` (DM, or after `@Fenix`) | Every full workspace member | The saved passwords, or one by name, each with a *Show* button that opens it in a window only you see. Who saved it, or an owner, can delete it early there. Say its whole name and nothing else; any other request for a password is refused and, for anyone but owners, counts as probing (a warning, then a 24-hour block). Guests and people from other companies (Slack Connect) cannot ask. No AI tokens. |
| `connect <code>` (DM, or after `@Fenix`) | Owners | The app sign-in whose page shows this code, to approve or deny (in your DM). |
| `connections` (DM, or after `@Fenix`) | Owners | The apps signed in to Fenix's tools, with *Sign out* buttons (in your DM). |
| `holidays [year]` (DM, or after `@Fenix`) | Owners | Your holiday card: days left, taken, planned, carried over and until when, your bookings with *Delete* buttons, and the next public holidays. It shows this year and, when you have booked days in it, the next; `holidays 2027` shows one year. In your DM. |
| `holiday 21.12. - 31.12.` / `holiday 24.12. half` / `sick 2.3. - 4.3.` | Owners | Book days off, or note sick leave (it gives back the holiday it falls on). An optional note after the days says what they are for: `holiday 28.12. - 5.1. Andorra family trip`. Only working days that are not public holidays count. |
| `holidays share @person` / `holidays unshare @person` | Owners | Let someone ask Fenix about your holidays in their DM with it (days left, taken, planned, your days off with their notes), or stop it. Never your sick leave, and they cannot change anything. They need no access to Fenix: sharing lets them ask about your holidays and nothing else. |
| `holidays calendar [year]` / `holidays add 16.8.2027 <name>` / `holidays remove 15.8.2027` | Owners | The year's public holidays (country and region, from Nager.Date), corrected by you: add your town's own days, and fix the API where the official calendar differs. |
| `holidays settings 28 days ES-AS [carry 31.03. \| carry none] [since 1.3.2026] [from 2027] [carried 5] [taken 20] [extra 2] [workdays mon-fri]` | Owners | Your yearly working days, region (ISO 3166-2), carry-over deadline, start date, first year tracked, days carried into it, days already taken this year before Fenix, extra days (public holidays you worked), and work days. |
| `@Fenix delete` | Owners | Deletes every message Fenix posted in the current thread (parent included, if Fenix posted it), then confirms privately. Anyone else is ignored silently. |

## Tool catalog

Fenix's agent can only call the tools below. All of Claude Code's built-in tools (files, shell, web, subagents) are
turned off (`tools: []`), so nothing else is offered to the model.

### TeamCity CI/CD

| Tool | Purpose |
|---|---|
| `teamcity_list_builds` | Recent builds for a configuration, filterable by status. |
| `teamcity_build_details` | Status, duration, agent, and trigger info for one build. |
| `teamcity_build_failures` | Failed tests in a build, flagged as new or pre-existing. |
| `teamcity_build_changes` | Commits included in a build and their authors. |
| `teamcity_test_detail` | Full error output for one failed test. |
| `teamcity_list_configs` | Discover build configuration IDs. |

### Flaky-test tracker

| Tool | Purpose |
|---|---|
| `teamcity_flaky_tests` | Recently failing tests whose fail rate is between 15% and 90%. |
| `teamcity_flaky_trends` | Tests whose fail rate rose between two time windows. |
| `teamcity_test_timeline` | Pass/fail history of one test, with partial-name search. |

> **TeamCity is the source of truth.** Every fail rate, label, trend, and timeline is computed from TeamCity's test
> history (up to 60 runs per test). A test failing in 90% or more of its runs is **broken**, not flaky, and at least
> 3 runs are needed before a test is labelled. Fenix also keeps a local *failure log* from build notifications
> (in the SQLite database `data/fenix.db`), used only to find candidate tests and to match partial names: notifications only cover failed
> builds, so the log cannot produce fail rates on its own. Infra kills (test workers SIGKILLed by the host, see
> below) never enter the log, so they cannot inflate a test's apparent flakiness.

### YouTrack

| Tool | Purpose |
|---|---|
| `youtrack_search` | Search with YouTrack query syntax (`project: DEV State: {In Progress}`). |
| `youtrack_get_issue` | Full issue details: description, fields, comments, links. |
| `youtrack_my_issues` | Shortcut for someone's open issues. |
| `youtrack_create_issue` | Create an issue in the configured project with type, priority, and assignee, optionally with the thread's files. **Waits for your Confirm click.** |
| `youtrack_update_issue` | Change state, assignee, or priority, or add a comment. **Waits for your Confirm click.** |
| `youtrack_attach_files` | Attach the files people shared in the Slack thread (screenshots, PDFs, logs; up to 10, 10 MB each) to an issue, copied from Slack straight to YouTrack. For an existing ticket; a new one can take them with it. **Waits for your Confirm click.** Slack only. |

### Codebase (GitLab, read-only)

| Tool | Purpose |
|---|---|
| `repo_search_code` | Search code across the configured repository. |
| `repo_read_file` | Read a file, with optional line ranges (truncated at 25k chars). |
| `repo_list_files` | Browse the directory tree. |
| `repo_recent_commits` | Recent commits, optionally scoped to a path. |

> Sensitive paths (`.env*`, keys and certificates, `*secret*`, `*credential*`, CI and compose files, `.npmrc`,
> SSH keys, and anything inside a directory with such a name) are blocked at the tool level: reads are refused, and
> search hits and directory entries for them are dropped, regardless of what the model asks for. The system prompt
> lists the same paths, generated from the one list in `integrations/gitlab.js`.

### Slack interaction

| Tool | Purpose |
|---|---|
| `add_emoji_reaction` | Acknowledge a message with a topic-appropriate reaction. |
| `mark_resolved` | Add ✅ to the thread's parent once an issue is resolved. |
| `holidays` / `holiday_book` | Owners, in their DM with Fenix: their own holiday balance and bookings; booking and deleting wait for a **Confirm** click under the exact days. |
| `slack_status` / `slack_status_change` | Owners: their own Slack status now and the ones scheduled; setting, scheduling, clearing and cancelling wait for a **Confirm** click. See *Slack status*. |
| `slack_channel_topics` / `slack_channel_topics_change` | The topic and description of public Slack channels, read or changed, up to 10 channels at a time; a change waits for a **Confirm** click that shows the new text and the one it replaces. Needs the `channels:write.topic` bot scope, and Fenix in the channel. |
| `save_user_feedback` | Store structured feedback (summary, category, sentiment, actionable): at once when the user asks to record something as feedback or a reminder, otherwise after they confirm Fenix's paraphrase. |
| `list_user_feedback` | *Owner only.* Review stored feedback with filters. |
| `feedback_stats` | *Owner only.* Aggregate feedback by category and sentiment. |

## Automatic build-failure analysis

When the TeamCity Slack app posts a failed build, Fenix pulls the build, its tests, its changes, and its log, then
replies in the notification's thread:

```text
Master_E2eFrontEnd | 42 min | agent-07 | View build

🔴 New failures (2):
  - invoices › creates an invoice with a delivery address   (3m 12s)
  👤 Likely cause:
      alice.example  a1b2c3d  IMPROVE: require a delivery address on invoices
      🏷️ touches delivery-address.service.ts, invoice.service.ts

♻️ Flaky tests (1):
  - customers › search paginates   (34% fail rate)

🟡 Pre-existing (1):
  - reports › exports PDF
```

How it gets there:

1. **Real error extraction.** It strips Cypress `before all` boilerplate, `(new)` markers, and Docker/corepack noise
   to find the actual error, then fingerprints it.
2. **Error origin.** It walks back through previous builds of the same configuration to find where that fingerprint
   first appeared, so a failure that started three builds ago isn't blamed on today's commits.
3. **Commit scoring.** Commits are ranked by how strongly their changed files match the failing tests and the error
   text, including German domain terms mapped to English code names (e.g. *Rechnung* to `invoice`, *Lieferadresse* to
   `delivery` and `address`). Merge commits are demoted.
4. **Historical correlation.** Files that changed in earlier builds where the same test failed add evidence.
5. **Classification.** Each failure is labelled new, pre-existing, flaky, or broken from its TeamCity history.
6. **Infra kills.** An occurrence whose name ends with `Jest failed to execute suite`, or whose details carry Jest's
   `terminated by another process: signal=SIGKILL`, means the host killed the worker (kernel OOM killer). Fenix
   reports it as infrastructure ("worker SIGKILLed, check agent memory, `journalctl -k` on the agent"), ranks no
   commit authors for it, and keeps it out of the failure log.

## Grafana alert analysis

When the Grafana Slack app posts a firing alert, Fenix reads everything it needs from the message itself: the
rule, each host with its exact start time (from the 🔍 logs link) and its labels (from the silence link). For each
firing host (up to three per message) it then pulls, read-only through a Grafana Viewer token:

- **Reachability:** when node_exporter last delivered a sample, and whether the app's health exporter answers.
- **CPU and load:** load average against real CPU use by mode (user, system, disk wait, steal), the time
  tasks waited for a CPU, processes running and blocked. CPU use is a share of the CPU time that was measured, so
  missing samples do not look like a busy CPU. A load spike with an idle CPU and little waiting is called out as
  waiting tasks, not CPU pressure.
- **Memory, swap, disk:** peak memory use, swap growth, disk busy time, filesystem fill level and growth per day.
- **App health checks:** which of the app's health metrics (`grafana.app`, e.g. `acme_*_from_py`) dropped during the alert.
- **Logs (Loki):** volume per service and the most frequent error patterns, with errors that explain waiting tasks
  (pool exhausted, timeouts, connection resets) linked to the verdict.
- **Recurrence:** how often the same rule fired for the host in the last 24 hours and 7 days.

Each host gets a compact Block Kit card inside a Slack attachment, so its **left bar is coloured by status**,
matching the status emoji in the header (🔴 down, 🟠 needs action, 🟡 worth a look, 🟢 false alarm; grey for
fleet-wide events). Each metric always uses the same icon:

```text
🟢 app-01 · Not real CPU pressure
High System Load Over All CPU Cores Together · 🕒 since 23:42 · 🔁 4th time in 24 h · 12× in 7 days
Load 12.6 on 2 CPUs (629%), but the CPU was 86% idle. Tasks were waiting, not computing.

🧠 CPU             14% busy of 2 cores · tasks waited 7% of the time   📈 Load      peak 12.6 at 23:32 · 10 running
💾 Memory          67% used · swap flat      💽 Disk      busy 0%
🩺 Acme checks     all 6 healthy             📜 Logs      12.5k lines · 25 errors

⚠️ Top errors
> 10× phx-app  recv() failed (Connection reset by peer) while reading response header …
👉 Next step: Nothing to fix on this server. If short spikes like this keep alerting, set the rule to wait 10 minutes before it fires.
⚙️ Rule-based analysis of Grafana metrics and logs · no AI model, 0 tokens · 1.3 s
```

The footer is honest about cost: the analysis is deterministic code over Grafana data, so it never calls an LLM.

Five or more hosts in one alert line are treated as one fleet-wide event (network, monitoring, or a shared
dependency) instead of separate problems. Messages that only report recoveries get no reply.

### Asking about a server

Anyone who can talk to Fenix can ask about a server in plain words, for example *"what happened on web-01 in the
last 5 minutes?"*, *"any timeouts on web-01 this hour?"* or *"what happened on web-01 yesterday at 11:10?"*. Two
read-only tools answer it, both for now or a past moment (`end`, a local time in `timeZone`; each message is
stamped with its send time so "yesterday" resolves):

- **`host_logs`** reads the server's logs from Loki for the window asked (1–180 minutes, default 15). The name is
  matched to Loki's `host` label ignoring case and dashes; an ambiguous name returns the candidates so Fenix can
  ask which one. Up to the newest 500 lines are grouped (repeats counted, with first and last time) and passwords,
  tokens and credentials in URLs are masked. Filters: `service`, `search` text, `problems_only`.
- **`host_health`** adds the metrics and a verdict when the question is about the server being down or slow.
  Where the Postgres exporter runs, it adds the database too: connections at the peak against the usable limit
  (`max_connections` less the reserved ones), how many sit idle in a transaction, the oldest open transaction,
  deadlocks, ACCESS EXCLUSIVE locks, cache hit rate, database sizes with their growth over 24 hours, and the table
  with the most dead rows. A verdict is added only when something crosses a threshold: connections at 80% of the
  limit (90% needs action), a transaction open for 5 minutes (30 needs action), new deadlocks, a table whose dead
  rows are 100,000 and a fifth of its rows, a replica 60 s behind, or a database the exporter cannot reach. A server
  whose exporter does not answer says so in one line; one without the exporter has no Postgres part.
- **`host_diagnose`** answers *why*: one time-ordered timeline around a moment (by default 2 hours before to 30 minutes after), where each metric (CPU, iowait, load, memory, swap, disk, Postgres connections, long transactions, locks, deadlocks, health checks) is compared with the hour before, plus error bursts, error patterns new in the window, and the server's Grafana alerts firing and resolving. Where one event started shortly before another it is known to cause (memory before swapping, a long transaction before full connections), it says so, as timing rather than proof. Rule-based: no tokens.

Files attached to a DM or a mention are read with the question, up to 4 per message, downloaded with the
`files:read` scope and type checked from their bytes: screenshots (PNG, JPEG, GIF, WebP, up to 5 MB), PDFs (up to
5 MB, since each page costs tokens) and text files such as logs, snippets, CSV or JSON (valid UTF-8, up to 10 MB). A
text file has its secrets masked (the same rules as `host_logs`) and only its last 200,000 characters (about 50k
tokens) are read, with Fenix told so. *"What happened here?"* with a screenshot or an exported log works. Videos,
archives and other files are named back as not readable.

A typical answer costs a few thousand tokens, since the model reads the grouped timeline, not raw logs.

### Excluding servers

Servers whose names contain a part in `grafana.ignoreHosts` (e.g. `"test"`) are never analysed. Owners can also
change the list by asking, in Slack or from Claude Code: *"stop analysing the staging servers"*, *"ignore
billing-02"*, *"which servers are ignored?"*, *"analyse staging again"*. The `grafana_ignore_hosts` tool (list / add /
remove) shows which servers sending logs a part matches, records who added it, and refuses a part that would match
every server.

When you name one server, Fenix excludes **that server only** (an exact name, case-insensitive): *"ignore alpha"*
leaves `demo-alpha` analysed, and its reply names the similar servers that stay analysed. For a group, it uses a name
part (*"stop analysing the staging servers"* excludes every server whose name contains `staging`). Asking again for the
same name switches between the two.

An exclusion can end on its own: *"ignore alpha for 4 hours"*, *"… for today only"*, *"… for a week"*, *"… until
2026-11-30"*, *"… for a month"*, or *"… always"* (the default). The tool takes `duration` (`4h`, `1d`, `2w`, `1mo`,
`always`) or `until` (a day, through its end, or `YYYY-MM-DD HH:MM`, both in `timeZone`). Once the end passes, the
matching servers are analysed again with no restart, and the list shows when each part ends. Asking again for a part
that is already excluded changes its end (*"keep alpha ignored until Friday"*). Parts added this way live in
`data/grafana-ignore-hosts.json`, so deploys keep them; parts in
`fenix.config.json` can only be removed there. It is offered to owners in Slack and to the owner's Claude Code
connection (`FENIX_MCP_TOKEN`), not to clients that need Slack approval.

## GitLab pipeline messages

Fenix tells people how a GitLab pipeline ended, by rules and without a model, so it costs no tokens.

| Pipeline | When it fails | When it passed |
|---|---|---|
| Of a merge request | Its author, by DM | Its author, by DM |
| On the default branch | The channel, and the author of what was merged, by DM | The author, by DM |
| Scheduled | The channel | Nobody |

A pipeline has passed once all of it finished: there is one message for the whole pipeline, never one per job, and none
while it waits for a manual job that must run. Each message links to the pipeline and the merge request.

Jobs that are allowed to fail, branches without a merge request, drafts, a commit already replaced by a newer one,
another CI's statuses and access tokens are left out. A failure's message changes when other
jobs fail; when the pipeline then passes, the author gets a new one and the one in the channel turns green. Someone with a vacation or sick status is not messaged, and the **Stop these
messages** button turns the DMs off for whoever clicks it. When many pipelines fail at once, the channel gets one
message for the rest.

**Setting it up**

1. In `fenix.config.json`, set `gitlab.notify.mode` to `listen`: Fenix decides and logs, and sends nothing. Add people
   whose Slack handle is not their GitLab user name to `gitlab.people`.
   For people who are not in Slack, name their manager in `gitlab.managers`: they are asked to pass it on, and can stop
   that with the button.
2. Deploy, then run `npm run -s vps:gitlab-webhook`. It creates the GitLab webhook for **pipeline events**, gives it and
   the server's `.env` a new signing token without showing it, and asks GitLab for a test delivery. It needs
   [`glab`](https://gitlab.com/gitlab-org/cli) signed in as a maintainer. Run it again to replace the token. Deliveries
   without a valid signature are refused.
3. Set the mode to `owner` for previews in `adminDmChannel` that say who would get each message, then to `on`.

Every 10 minutes Fenix also asks GitLab what changed, so a lost delivery only means a later message, and the owners
get a DM when deliveries stop arriving. Without the webhook everything works from that alone.

## Translations

For owners who do not read German, listed in `translate.userIds`. In the channels Fenix is in, a German message is translated for such an owner when it is:

- in a thread they wrote in or were mentioned in, or
- a top-level message that mentions them (the translation goes in its thread).

Messages that arrive within `batchSeconds` of each other in a thread are translated together. The reply mentions the owner, shows each message as `*Author:* translation`, and has two buttons that only that owner can use:

- **🇧🇷 Português** / **🇬🇧 English** translates the same messages again into the other language and keeps it for the thread.
- **Stop in this thread** stops translations there.

The owner's own messages are never translated. Mentions in a translation are plain names, so translations notify only the owner they are for. English is the default; `translate pt` in a DM switches to Brazilian Portuguese everywhere, and `@Fenix translate pt` in a thread switches only that thread (see *Commands*).

Each batch is one call to Claude Haiku 5.5 (`agent/translate.js`, no thinking), which also decides which messages are German; messages that are clearly English are skipped without a call (`mightBeGerman()`), and a translation that only repeats its message is not posted. A batch costs a fraction of a cent. It is logged as the owner's agent usage with the tool `translate`. Message text is kept only until its batch is translated; the settings live in `data/translate-prefs.json`.

Fenix sees only the channels it is a member of; invite it to a channel to translate there.

### Translate message shortcut

To translate one message on demand, open its ⋯ menu (or *Connect to apps*) and pick **Translate message**. A window that only you see shows the translation into your language (English unless you chose Portuguese with `translate pt`) from any language, not only German, with a button for the other language. It works in any conversation, including DMs and channels Fenix is not in, because Slack sends the message's text with the shortcut. Messages longer than 2,500 characters are translated up to that point. It is for owners in `translate.userIds`; anyone else is told it is not set up for them.

### Ask Fenix shortcut

Slack does not let an app be added to a DM two people already have ("Agents can only be added at the start of direct messages"). To ask Fenix about a message there, or anywhere else, open its ⋯ menu and pick **Ask Fenix**, then type what Fenix should do ("create a ticket for this and assign it to Dana"). Fenix reads the message with its thread and starts a thread in your DM with Fenix: your question with a link to the message, then the answer, with all of Fenix's tools. Reply in that thread to go on. Nothing is posted where the message is, and every change still waits for your **Confirm**.

Where Fenix is not a member, such as a DM between two people, it reads with the Slack user token (`SLACK_USER_TOKEN`), and only for the person that token belongs to; anyone else is told Fenix cannot read that message. Screenshots in such a conversation are read only if the user token has `files:read` (in the manifest's user scopes; reinstall the app and replace the token after adding it). Links to private pages, such as a claude.ai artifact, cannot be opened; paste what matters. A question that looks like it holds a password is refused in the form. It is for owners and `allowedUserIds`.

## Slack status

An owner can ask Fenix, in their own words, to set their Slack status now or later, clear it, or cancel a scheduled one:
"on the 27th at 21:00, set my status to :palm_tree: with the dates of my vacation". Fenix shows the exact status, start
and end, and nothing happens until they click **Confirm**. It sets a scheduled one when it is due, tells them by DM, and
Slack takes it away at its end. If Fenix was down at the start, it sets the status as soon as it is back.

Slack lets only a person's own token change their status, so this works for the owner whose user token Fenix has:

1. On [api.slack.com/apps](https://api.slack.com/apps), under *OAuth & Permissions*, add `users.profile:write` to the
   **User Token Scopes** and reinstall the app.
2. Copy the **User OAuth Token** (`xoxp-…`) and run `npm run -s vps:user-token`. It asks for the token without showing it,
   checks it with Slack, saves it in the server's `.env` and restarts Fenix.

With the token set, the ticket and *Ask Fenix* shortcuts can also read the DMs of that person, for that person only.

## Usage tracking

Every Fenix run is one row of the `usage` table in the SQLite database `data/fenix.db`. Runs older than
`usage.retentionMonths` (default 12) are deleted when a new month starts. The monthly JSONL logs of earlier versions
(`data/usage/YYYY-MM.jsonl`) are imported once at start and kept as `.jsonl.imported` until their month leaves the
retention window. A record is about 0.5 KB and never contains message text:

| Field | Content |
|---|---|
| `kind`, `outcome` | `agent`, `grafana`, `teamcity` or `mcp`; `ok`, `error`, `timeout`, `busy` or `budget` (refused by a spending limit) |
| `models` | Per model ID: fresh input, output, cache-read and cache-write tokens, and estimated cost |
| `costUsd`, `turns`, `durationMs` | Totals for this reply, from the Agent SDK's final result. For a reply in an ongoing thread the SDK reports the whole thread so far, so the thread's totals after its previous reply are subtracted |
| `tools` | Tool name → number of calls |
| `userId`, `userName`, `where`, `resumed` | Who asked, in a DM or a channel, and whether the thread continued a conversation |

Agent replies end with a footer such as
`🤖 sonnet-4-5 · 2.3k in · 800 out · 90.0k cache · $0.04 · 3 steps · 8.0 s · month: 1.23M tokens · $14.20`.
The month-to-date total is kept in memory, so the footer never re-reads the log.

### Budgets

Before each agent reply Fenix checks the spending limits in `usage.budgets` against the in-memory totals, so a
check costs no tokens. Owners are never refused. Everyone else has:

| Limit | Default | When reached |
|---|---|---|
| `userDailyUsd` | $3 per person per day (`timeZone`) | Fenix replies that the budget resets at midnight, and DMs the owners once |
| `userMonthlyUsd` | $30 per person per month (UTC) | The same, until the 1st of the next month |
| `teamMonthlyUsd` | $100 for everyone but the owners together, per month | Only owners get replies until the 1st; the owners get one DM |
| `threadMaxUsd` | $2 per thread | Fenix asks for a new thread, since every reply in a long thread re-reads all of it |
| `replyMaxUsd` | $1 per reply, owners included | The SDK stops the reply (`maxBudgetUsd`) and Fenix says why; it is also capped at what is left of the person's budgets, but never below $0.10 |

`perUser` gives a person their own `dailyUsd` / `monthlyUsd`, and `null` turns a limit off. An optional `until`
(`"2026-11-30"`, in `timeZone`) is the last day those apply; after it the defaults do again.

Owners can also change a person's limits without a deploy, in two ways that share the same code
(`utils/budget-limits.js`) and store (`data/budget-overrides.json`, which deploys never overwrite):

- **Ask Fenix**, e.g. "raise Dana's daily limit to $5 for this month" (the owner-only `budget_limits` tool).
- **Send a command**, which costs no tokens and so also works while the API credits are used up:
  `limits`, `limit @Dana 5/day`, `limit @Dana 50/month until end of month`, `limit @Dana reset`.
  A bare amount is a daily limit; `until` takes a day (`2026-11-30`) or `end of month`.

A limit set this way wins over the person's `perUser` entry, field by field, until its `until` day; `reset` removes
it. People are found by mention, user ID or part of their name on the access list; owners have no limits. The DM
the owners get when someone reaches a limit includes the command to raise it.

From `warnAt` (80%)
of a limit, the reply footer shows what is left, e.g. `⏳ budget today: $2.50 of $3.00`. A refused request is
logged with the outcome `budget`. The Claude Console's spend limit for the API key's workspace stays the hard stop
if Fenix ever gets it wrong.

#### Billed costs

Each reply's cost is the Agent SDK's estimate. To make the budgets follow what Anthropic actually bills, give Fenix
read access to the bill:

1. In the Claude Console, an organization admin creates an **Admin API key** (Settings → Admin keys) and puts it on
   the server as `ANTHROPIC_ADMIN_KEY` in `.env` or in `~/.anthropic_admin_key`. It is only used to list costs, but an
   admin key can manage the whole organization, so keep it to that server.
2. Set `usage.billing.apiKeyIds` to the ID (`apikey_…`, under Settings → API keys) of the key in
   `ANTHROPIC_API_KEY`. Use a key only Fenix uses, or the bill includes other work.

Fenix then fetches the bill for its key from the Usage and Cost API every `usage.billing.refreshHours` (default 6)
into `data/usage/billed.json`, and compares it with its own estimates over the last 7 complete billed days. Every
budget check multiplies the estimates by that ratio (kept between 0.25 and 4, and 1 until there is at least $1 of
estimates to compare), so limits are in billed dollars. The bill cannot do this alone: it arrives 4 to 24 hours late
and does not know which Slack user asked. The usage report and `usage_report` show the bill next to the estimate,
e.g. `Billed by Anthropic $12.40 for full days through 2026-11-22 (UTC), where Fenix estimated $10.10; budgets count
estimates ×1.23.` Without the admin key or `apiKeyIds`, everything works on estimates as before.

When that Console limit is reached, the API refuses every call. Fenix then replies that its API credits are used up
until the date the API names (instead of a generic error), logs the run with the error `api_usage_limit`, and DMs
the owners once.

Reports cost no tokens: `report` aggregates the log in code and renders a Block Kit card. Asking in natural
language ("how much did we spend this week?") uses the owner-only `usage_report` tool, which hands the model only
the finished summary.

## Claude Code (MCP)

Fenix can serve its tools to Claude Code over MCP (Streamable HTTP), so any Claude Code session can ask about builds,
flaky tests, server health, the codebase, YouTrack issues, or Fenix's own usage, while every service token stays on
the Fenix server.

- **Read-only by design:** `READ_ONLY_TOOLS` in `agent/tools/index.js` lists the static read-only tools (18). YouTrack
  create/update and Slack-bound tools are excluded, and every tool is marked `readOnlyHint`.
- **Slack tools** (from `createSlackMcpTools()`, sharing one cached workspace directory):
  - `slack_channels` (read-only, every connection): the channels Fenix can post in, with IDs: every public channel
    (no invite needed, thanks to `chat:write.public`) and the private ones it is a member of. Misspelled names get
    "did you mean" suggestions, and invite hints name the exact bot user.
  - `slack_users` (read-only, every connection): the people Fenix can message, with handle, user ID, title,
    active/away, custom status (vacation, sick, focus...) and when it clears, huddles, and local time.
  - `slack_send_message` (connections with the `send` scope; see *Other MCP clients*): posts as Fenix to `me` (a DM to the owner),
    `#channel`, `@person`, a Slack ID, or a thread given by its message link, optionally with an uploaded image, video, PDF or text/log file,
    and returns the message link. For a DM
    it also notes the recipient's status. It is not marked read-only, so Claude Code asks before each send; clients
    registered with Slack approval only draft, and OAuth sign-ins from Claude app connectors never get it.
  - `slack_edit_message` (the same connections): replaces the text of a message **Fenix posted itself**, given its link;
    never anyone else's, and not one with a card or buttons. Drafting clients' edits wait for **Send** too, with the
    text before and after. Slack shows no "edited" label on a bot's message.

  Ask a session, for example: *"Write a short Slack message about today's failed builds and DM it to me."*
- **One definition per tool:** the endpoint registers the same tool objects the Slack agent uses.
- **Authenticated:** requests need `Authorization: Bearer <FENIX_MCP_TOKEN>` (constant-time check); anything else
  gets `401`. The server is stateless (a fresh MCP server per POST) and refuses to start without a token.
- **Logged:** every call is recorded in the usage log as `kind: "mcp"` with the tool name, outcome, and duration.

- **Two ways to sign in:** Claude Code sends the static token as a header. Claude app connectors (claude.ai, desktop,
  mobile) cannot send headers, so the endpoint is also an **OAuth 2.1 authorization server** (MCP authorization spec):
  protected-resource and authorization-server metadata under `/.well-known/`, PKCE (S256) codes that work once,
  1-hour access tokens, and 30-day refresh tokens that rotate on every use. Tokens are stored only as SHA-256 hashes
  in `data/mcp-oauth.json`. Clients identify themselves in either of two ways:
  - **Client ID Metadata Document (CIMD)**, Claude's recommended option: the `client_id` is an HTTPS URL that Fenix
    fetches, only from `mcp.cimdOrigins` (Claude's origins). The document must name itself as `client_id`, be a
    public client, and list allowed redirect URIs (Claude's callback, or loopback on any port for Claude Code). The
    approval shows the verified origin, since the document's name is self-asserted.
  - **Dynamic client registration**, limited to `mcp.oauthRedirectUris` (Claude's callback URLs by default; see
    *Cursor plugin* for Cursor's).
- **Every app sign-in is approved in Slack, by someone who sees its page:** `/authorize` shows a code; an owner sends
  Fenix `connect <code>` and gets **Approve / Deny** buttons (requests expire after 5 minutes). The page continues on
  its own once approved. Starting a sign-in is open to the internet, so by itself it sends nobody anything. **Never
  send a code someone else gave you.**
- **Signing out:** `connections` (owners) lists the signed-in apps with **Sign out** buttons. A sign-in also ends when
  its approver is no longer an owner, and after 90 days.

Enable it in `fenix.config.json` (`mcp.enabled`, `mcp.host`, `mcp.port`, `mcp.path`, and `mcp.publicUrl` for OAuth) and put it behind your HTTPS
reverse proxy; bind it to an address the proxy can reach but the internet cannot (for example Docker's host
gateway). If the address does not exist yet at boot, Fenix retries every 30 s instead of failing. Then:

```sh
claude mcp add --transport http fenix https://<your-fenix-domain>/mcp --header "Authorization: Bearer $(cat ~/.fenix_mcp_token)"
```

In the Claude app: *Settings → Connectors → Add custom connector*, enter `https://<your-fenix-domain>/mcp`, then send
Fenix the `connect <code>` shown on the page and click **Approve**.

### Cursor plugin

`npm run cursor-plugin` writes a plugin for Cursor to `dist/cursor-plugin`: Fenix's tools (each person signs in with
OAuth, read-only), a `fenix` subagent, the commands `/fenix-build`, `/fenix-server` and `/fenix-flaky`, and a rule that says
when to use them. Its text is Fenix's own playbook (`agent/playbook.js`). Cursor's model does the thinking, so it spends
none of Fenix's Anthropic budget.

1. Allow Cursor's two callback URLs: in `fenix.config.json`, set `mcp.oauthRedirectUris` to the default ones plus
   `https://www.cursor.com/agents/mcp/oauth/callback` and `http://localhost:8787/callback`, and deploy.
2. Try it on your machine: `npm run cursor-plugin -- --install`, then *Developer: Reload Window* in Cursor.
3. For the team, push the content of `dist/cursor-plugin` to a **private** repository (it names your build
   configurations and Fenix's address) and import it in Cursor's dashboard, *Plugins & MCPs → Team marketplaces*. Write
   and push it again after a change of the playbook.

Every sign-in shows as `app-cursor` in the logs and the usage report, whoever it is.

### Other MCP clients (Cursor, Grok, ...)

The tools hold no model logic, so any MCP client that speaks Streamable HTTP with a bearer token can use them. Give
each client its own token, so it shows up by name in the logs and the usage report and can be revoked on its own:

| Connection | Tools | Sending as Fenix |
|---|---|---|
| `FENIX_MCP_TOKEN` (Claude Code) | all | direct; Claude Code asks before each tool call |
| Registered client, default | read-only | none |
| Registered client, `--send` | all | each message waits for an owner's **Send** click in Slack |
| Registered client, `--send --no-approval` | all | direct; only for clients that ask before each call |
| Claude app connector or Cursor plugin (OAuth) | read-only | none |

```sh
# Create a client on the server; only the token goes to stdout, straight into a file
npm run -s vps:mcp-client -- create grok --send > ~/.fenix_mcp_token_grok && chmod 600 ~/.fenix_mcp_token_grok
npm run -s vps:mcp-client -- list
npm run -s vps:mcp-client -- revoke grok      # creating the same name again rotates its token
```

Clients with Slack approval get the draft in each owner's DM with **Send / Discard** buttons; the tool call returns
straight away and says so. Drafts expire after 30 minutes and live in memory only.

**Images and videos.** `slack_send_message` can attach an image (PNG, JPEG, GIF, WebP) or a video (MP4, MOV,
WebM), posted with the text as its caption in one message; Slack plays videos inline. The bytes never pass through
the model: the client uploads the file with one shell command and passes the returned `upload_id` as `attachment`
(the tool description gives each connection its exact command; `image` still works as the older name):

```sh
curl -sS -T demo.mp4 "https://<your-fenix-domain>/uploads?filename=demo.mp4" \
  -H "Authorization: Bearer $(cat ~/.fenix_mcp_token)"
# {"upload_id":"up_...","filename":"demo.mp4","kind":"video","bytes":24117248,"expires_in":3600}
```

Uploads stream to disk (`data/uploads/`, private files) and on to Slack, never into memory. Images (PNG, JPEG, GIF,
WebP), videos (MP4, MOV, WebM) and PDFs are recognised by their first bytes; anything else must be UTF-8 text with no
NUL bytes (logs, `.txt`, `.csv`, `.json`, `.md`, `.yaml`), checked as it streams, and keeps its extension only if it is
one of those (otherwise `.txt`). Only connections with the `send` scope can upload. An upload belongs to the client that
made it, works once, and expires after an hour. Waiting uploads and drafts are saved in `data/` (`mcp-uploads.json`,
`mcp-send-drafts.json`), so a restart or deploy keeps them and approval buttons still work. Limits: `mcp.maxUploadMb` per file (default
200) and `mcp.maxUploadTotalMb` held at once (default 1024). With Slack approval, the file is first uploaded into the
owner's DM as a preview, so they can look at or play it before clicking **Send**; it is deleted once decided.

**Grok CLI** (`~/.grok/config.toml`; Grok reads the token file on every request):

```toml
[mcp_servers.fenix]
url = "https://<your-fenix-domain>/mcp"
bearer_token_file = "~/.fenix_mcp_token_grok"
enabled = true
```

**Cursor** (`~/.cursor/mcp.json`, under `mcpServers`):

```json
"fenix": {
  "type": "streamableHttp",
  "url": "https://<your-fenix-domain>/mcp",
  "headers": { "Authorization": "Bearer <cursor token>" }
}
```

## Architecture

```mermaid
flowchart LR
    subgraph Slack
        U[People] -->|"DM / @mention"| B
        TC[TeamCity app] -->|failed build| B
        B[Bolt app<br/>Socket Mode]
    end

    B --> L{Listeners}
    L -->|DMs, mentions| A[Fenix agent<br/>Claude Agent SDK]
    L -->|TeamCity failures| N[Failure analyser]
    L -->|"@Fenix delete"| D[Thread cleanup]

    A --> M[(In-process MCP server<br/>fenix-tools)]
    M --> T1[TeamCity API]
    M --> T2[YouTrack API]
    M --> T3[GitLab API]
    M --> T4[Slack Web API]

    N --> T1
    N --> F[(data/fenix.db)]
    A --> S[(Session store<br/>thread → session)]
    A --> FB[(data/feedback.json)]
```

| Layer | Implementation |
|---|---|
| **Transport** | Bolt for JavaScript in Socket Mode; no public HTTP endpoint required. |
| **Agent** | `query()` from the Claude Agent SDK with a generated system prompt, `maxTurns: 15`, and a 120 s timeout. At most 3 agent runs execute concurrently, and one per thread. |
| **Tools** | Defined with `tool()` and Zod schemas, served by an in-process MCP server (`createSdkMcpServer`). Slack-bound tools are closures over the current channel and thread. |
| **Integrations** | `integrations/` holds the only TeamCity, YouTrack, GitLab, and Grafana clients (shared timeout and error format; TeamCity calls go through one limiter of 4 concurrent requests, at most 100 queued for up to 60 s). Agent tools and Slack listeners both import from it. |
| **Conversation state** | Only SDK session IDs are stored, in the SQLite database `data/fenix.db` so a restart keeps them, keyed by channel, thread and person (24 h TTL, 1,000 entries). Each mention or DM resumes that person's session in the thread; nobody continues someone else's. The conversations themselves are SDK files in `data/agent`, deleted a day after they were last continued. |
| **Persistence** | Under `data/`: the SQLite database `fenix.db` (sessions, input-guard strikes, the usage log, the per-configuration failure log) and small JSON stores (feedback, holidays, settings). |

## Configuration

Fenix keeps **secrets** in environment variables and **deployment-specific settings** in a git-ignored JSON file,
so the source stays generic.

### 1. Secrets (`.env`)

| Variable | Required | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | ✅ | Anthropic API key. |
| `ANTHROPIC_ADMIN_KEY` | Optional | Admin API key (or `~/.anthropic_admin_key`) to read what Anthropic billed for Fenix's key; see *Billed costs*. |
| `SLACK_BOT_TOKEN` | ✅ | Bot token (`xoxb-…`). |
| `SLACK_APP_TOKEN` | ✅ | App-level token (`xapp-…`) with `connections:write`, for Socket Mode. |
| `TEAMCITY_TOKEN` | For CI features | TeamCity access token. |
| `YOUTRACK_API_TOKEN` | For YouTrack features | YouTrack permanent token. |
| `GITLAB_TOKEN` | For codebase features | GitLab token with `read_api`. |
| `GITLAB_WEBHOOK_TOKEN` | For GitLab's webhook | The webhook's signing token (`whsec_…`); see *GitLab pipeline messages*. |
| `FENIX_PASSWORD_KEY` | For saved passwords | Key that encrypts them (`openssl rand -hex 32`, at least 32 characters; or `~/.fenix_password_key`). Changing it makes the passwords saved so far unreadable. |
| `FENIX_MCP_TOKEN` | For the MCP endpoint | Long random bearer token Claude Code must send (`openssl rand -hex 32`). |
| `GRAFANA_TOKEN` | For Grafana alert analysis | Grafana service-account token with the **Viewer** role. |
| `SLACK_USER_TOKEN` | Optional | User token (`xoxp-…`) of an owner, used for that person alone: to change their Slack status (see *Slack status*), and so the ticket and *Ask Fenix* shortcuts can read DMs Fenix is not in. |
| `FENIX_CONFIG` | Optional | Path to the config file (default `fenix.config.json`). |

Every integration token can also be read from a dotfile in `$HOME` (`~/.teamcity_token`, `~/.youtrack_token`,
`~/.gitlab_token`, `~/.gitlab_webhook_token`, `~/.grafana_token`, `~/.slack_user_token`) when the variable is not set.

### 2. Deployment settings (`fenix.config.json`)

```sh
cp fenix.config.example.json fenix.config.json
```

| Key | Description |
|---|---|
| `teamName` | Team Fenix serves, used in its system prompt. |
| `ownerIds` | Slack user IDs of the owners: full access, admin tools (feedback, usage, excluded servers), `report`, `delete`, and MCP approvals. |
| `allowedUserIds` | Other Slack user IDs that may ask Fenix anything its tools cover; their requests still pass the input guard. Everyone else gets a friendly "not ready yet" reply. |
| `ownerName` | Name shown in access and error messages. |
| `ownerTitle` | How Fenix addresses an owner when replying to them, e.g. `"my lord"` (optional; default none). |
| `adminDmChannel` | DM channel where messages from non-owners are forwarded (optional). |
| `teamcity.url` / `teamcity.botId` | TeamCity base URL and the Slack bot ID of the TeamCity app, whose failure posts trigger the analysis. |
| `teamcity.keyConfigs` | Build configurations the agent should know by name: `[{ "id", "description" }]`. |
| `gitlab.url` / `gitlab.project` | GitLab base URL and project path (`group/repo`) for the codebase tools. |
| `gitlab.defaultBranch` | Branch the codebase tools use when none is given (default `main`). |
| `gitlab.notify.mode` / `gitlab.notify.channel` | Messages about failed pipelines: `off` (default), `listen`, `owner` or `on`, and the channel ID for the default branch and scheduled pipelines. |
| `gitlab.people` | GitLab user name → Slack user ID, for people whose Slack handle differs, e.g. `{ "jane.d": "U0123456789" }`. |
| `gitlab.managers` | GitLab user name → Slack user ID of the manager who is told instead, for people who are not in Slack. |
| `youtrack.url` / `youtrack.project` | YouTrack base URL and default project key. |
| `grafana.url` / `grafana.botId` | Grafana base URL and the Slack bot ID of the Grafana app, whose alert posts trigger the analysis. |
| `grafana.prometheusUid` / `grafana.lokiUid` | Data source UIDs for metrics and logs. |
| `grafana.replyMode` | `dm` (default) sends analyses to `adminDmChannel` as a preview, `thread` replies under the alert, `off` disables it. |
| `grafana.ignoreHosts` | Parts of server names Fenix never analyses, case-insensitive (e.g. `["test"]`): their alerts get no reply and `host_logs` / `host_health` / `host_diagnose` decline them. Default none. Owners can add more by asking (see *Excluding servers*). |
| `grafana.postgresJob` | Prometheus job of postgres_exporter (default `postgres-exporter`), used to tell a server whose exporter is down from one without it. |
| `grafana.app` | The application on the servers, as analyses name it: `name`, the `container` to restart when it hangs, and its health exporter's metrics (`healthMetricPrefix` / `healthMetricSuffix`, e.g. `acme_` / `_from_py`; no prefix, no health checks read). |
| `grafana.hostProvider` | Where the servers are hosted, named in next steps ("Check the server in the ExampleCloud console"). |
| `mcp.enabled` / `mcp.host` / `mcp.port` / `mcp.path` | MCP endpoint for Claude Code (default off, `127.0.0.1:8787/mcp`). |
| `mcp.publicUrl` / `mcp.oauthRedirectUris` / `mcp.cimdOrigins` | Public HTTPS origin of the endpoint, which turns on OAuth sign-in for Claude app connectors; the callback URLs clients may register; and the origins whose client metadata documents may be fetched (defaults: Claude's). |
| `mcp.maxUploadMb` / `mcp.maxUploadTotalMb` | Largest file an MCP client may upload for `slack_send_message` (default 200 MB), and the total held on disk at once (default 1024 MB). |
| `usage.retentionMonths` | Months of usage logs to keep (default 12). |
| `usage.budgets` | Spending limits for people other than owners, and per reply: `userDailyUsd`, `userMonthlyUsd`, `teamMonthlyUsd`, `threadMaxUsd`, `replyMaxUsd`, `warnAt`, and `perUser` (Slack ID → own `dailyUsd` / `monthlyUsd`, optionally `until` a day). See *Budgets*. |
| `usage.billing` | `apiKeyIds`: the Anthropic API key IDs only Fenix uses, and `refreshHours` (default 6). With `ANTHROPIC_ADMIN_KEY` set, budgets follow the bill. See *Billed costs*. |
| `web` | Web pages Fenix reads when an owner or allowed user links one in a question: `sites` (each with its subdomains, e.g. `["docs.example.com"]`; default none, so off; links to any other site are named as not read) and `pagesPerHour` (per person, owners excepted, default 10). See *Security model*. |
| `translate` | German translation for owners: `userIds` (owners to translate for; others are ignored; default none, so off), `defaultLanguage` (`en` or `pt-BR`, default `en`) and `batchSeconds` (messages arriving this soon after the first are translated in one reply, default 15). See *Translations*. |
| `timeZone` | IANA time zone for times shown in Slack, matching the alerts (default `UTC`). |
| `web.sites` | Sites whose pages Fenix reads when a question links to them, each with its subdomains (e.g. `["docs.gitlab.com", "example.com"]`). Default none: web reading is off, and a linked page gets a note saying so (see *Security model*). |
| `web.pagesPerHour` | Pages read per hour for each allowed user (default 10); owners are not limited. |
| `contextFile` | Markdown appended to the system prompt (default `prompts/context.local.md`). |
| `dataDir` | Directory for persisted state: feedback and the failure log (default `data`). |
| `database` | SQLite file in `dataDir` for sessions, input-guard strikes, the usage log and the failure log (default `fenix.db`). |

Integrations that are not configured fail with a clear message instead of guessing a URL.

### 3. Team knowledge (`prompts/context.local.md`)

Anything the agent should know about your team that doesn't belong in source, such as codebase layout and naming
conventions, goes here. See [`prompts/context.example.md`](prompts/context.example.md).

### Slack app

[`manifest.json`](manifest.json) is the version-controlled definition of the app: Socket Mode, the App Home and
Messages tabs, the agent view, the *Create YouTrack Ticket*, *Translate message*, *Save password* and *Ask Fenix* shortcuts, the bot scopes, and the bot events
`app_mention`, `app_home_opened`, `message.channels`, `message.groups`, and `message.im`. Create the app from it at
[api.slack.com/apps](https://api.slack.com/apps) (*From a manifest*), install it to your workspace, and invite Fenix
to the channels where TeamCity posts.

The Slack CLI project is set to a **remote** manifest (`.slack/config.json`), so `slack run` never overwrites the
app. To apply a change, edit `manifest.json`, paste it into *App Manifest* on api.slack.com, and reinstall if the
scopes changed.

## Getting started

```sh
git clone https://github.com/Yuri-Lima/fenix-slack-bot.git
cd fenix-slack-bot
npm install

cp .env.sample .env                              # add your tokens
cp fenix.config.example.json fenix.config.json   # add your owners and URLs

npm start
```

`Fenix is running!` in the log means the Socket Mode connection is up. Send Fenix a DM to try it.

## Deployment

Fenix is a single long-running Node.js process, which makes a small VPS with systemd a good fit.

```sh
cp .env.deploy.sample .env.deploy   # VPS host, port, SSH key, install path
npm run vps:deploy                  # checks first, committed files only, npm ci without scripts, restart, status
```

| Script | Effect |
|---|---|
| `npm run vps:deploy` | Runs the checks (`npm run verify`) and reads the config, then copies the committed files (it refuses uncommitted changes), installs production dependencies without running their scripts, gives the code to root and `data/` to the service, and restarts it. |
| `npm run vps:harden` | Installs the service limits in `deploy/hardening.conf` (it may write to `data/` only; a stop waits up to 150 s for running answers) and restarts it; takes them out again if the service does not stay up. |
| `npm run vps:backup -- <file.tgz>` | Saves `data/` to a file only you can read; the database is in it as `data/database-backup.sqlite` (restore: stop Fenix, put it back as `data/fenix.db`). Keep `FENIX_PASSWORD_KEY` somewhere else. |
| `npm run vps:status` / `vps:restart` / `vps:stop` | Manage the systemd service. |
| `npm run vps:logs` / `vps:logs:follow` | Last 50 log lines, or follow the journal. |

`fenix.config.json` and `prompts/context.local.md` are deployed with the code. `.env` stays on the server. Example
unit file:

```ini
# /etc/systemd/system/fenix-bot.service
[Unit]
Description=Fenix Slack Bot
After=network-online.target

[Service]
User=fenix-bot
WorkingDirectory=/opt/fenix-bot
EnvironmentFile=/opt/fenix-bot/.env
ExecStart=/usr/bin/node app.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

## Security model

- **Named allowlist.** Only `ownerIds` and `allowedUserIds` can use the agent; admin tools and commands stay with the
  owners. Others get a polite reply in DMs and mentions, and silence everywhere else.
- **Input guard.** Every non-owner request is screened before the access check: probing for credentials or
  infrastructure, or attempting prompt injection, earns a warning, and a second attempt within 24 hours blocks the
  user. Owners are never screened.
- **Least-privilege agent.** Every built-in tool (files, shell, web, subagents) is off. The agent can call only the tools in the
  catalog above.
- **Write confirmation.** The agent never makes a change by itself: Fenix shows the exact change, and the person who
  asked clicks **Confirm**. Text in a ticket, log, file or thread cannot change anything.
- **Web pages.** Fenix reads only pages linked in the question itself, never one a message, page or tool names, and
  only from the sites in `web.sites`: https on the standard port, never an address inside a private network (checked
  on every redirect, and the connection goes to the address that was checked), at most 2 MB, text types only, without
  running anything on the page. Text hidden from people is left out, and a page that looks like instructions to an AI
  is not passed on; the person is told why. claude.ai artifacts cannot be read this way: claude.ai answers automated
  readers with a bot check.
- **Separate conversations.** Each person has their own conversation in a thread, so nobody's words run with an
  owner's tools, and nobody reads what an owner's tools returned.
- **Saved passwords.** Encrypted with a key kept outside `data/`, shown only in a private window, deleted when their
  time is up, and never sent to the model, written to a message or a log. Each one shown is logged with who saw it.
- **Secret hygiene.** The system prompt forbids revealing tokens, infrastructure details, or its own instructions,
  and GitLab tools refuse sensitive paths in reads, searches, and listings. Tokens and keys are masked in every tool
  result and answer, and the SDK's process gets none of Fenix's own tokens.

## Project structure

```text
.
├── app.js                       # Bolt app (Socket Mode) entry point
├── config.js                    # Loads fenix.config.json
├── mcp/                         # MCP endpoint for Claude Code (read-only tools + owner send)
├── integrations/                # TeamCity, YouTrack, GitLab API clients and TeamCity test history
├── agent/
│   ├── fenix.js                 # Agent runner, system prompt, Slack-bound tools
│   ├── file-scan.js             # Reads shared images and PDFs for instructions to an AI (Claude Haiku)
│   ├── small-model.js           # The one Claude Haiku client, model and token cost
│   ├── translate.js             # German translation with one Claude Haiku call
│   └── tools/                   # TeamCity, flaky tracker, YouTrack, GitLab, Grafana, usage, Slack send
├── listeners/
│   ├── events/                  # DMs, mentions, @Fenix delete, TeamCity failure analysis, translations
│   ├── actions/                 # Feedback, approval and translation buttons
│   ├── shortcuts/               # Create YouTrack Ticket, Translate message, Save password, Ask Fenix
│   └── views/                   # Submitted modals
├── jobs/                        # What Fenix does on its own: GitLab pipeline messages, holiday reminders, scheduled statuses
├── views/                       # Slack message, modal and App Home builders
├── chat/                        # A conversation, whatever the platform, and Slack's adapter
├── thread-context/              # Thread → agent session store
├── utils/                       # Input guard, stores, Slack helpers, token readers
├── prompts/                     # Team context for the system prompt
├── scripts/vps.sh               # VPS management
├── deploy/hardening.conf        # systemd limits (vps:harden)
├── tests/                       # node:test suites mirroring the source tree
└── manifest.json                # Slack app manifest
```

## Development

```sh
npm test           # node:test, against tests/fixtures/fenix.config.json
npm run lint       # Biome lint and format check
npm run lint:fix   # Apply Biome fixes
npm run check      # Type-check JavaScript with tsc (checkJs)
npm run verify     # All three; a deploy and GitHub Actions (.github/workflows/checks.yml) run it
```

- Tests use only `node:test` and `node:assert`. Slack clients are plain `mock.fn()` objects.
- Never hardcode company URLs, Slack IDs, or names. Add them to `fenix.config.json` and read them through `config.js`.
- New agent tools go in `agent/tools/`, are exported from `agent/tools/index.js`, and return MCP `CallToolResult`
  objects (`{ content: [{ type: 'text', text }] }`).

See [AGENTS.md](AGENTS.md) for conventions aimed at coding agents.

## License

[MIT](LICENSE) © Yuri Lima
