# AGENTS.md - Fenix

Fenix is a Slack DevOps assistant built with Bolt for JavaScript and the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) (`@anthropic-ai/claude-agent-sdk`).

See [README.md](README.md) for features, tools, and deployment.

## Setup

```sh
cp .env.sample .env                          # ANTHROPIC_API_KEY, SLACK_BOT_TOKEN, SLACK_APP_TOKEN
cp fenix.config.example.json fenix.config.json  # owners, TeamCity/GitLab/YouTrack URLs
npm install
npm start
```

## Environment Variables

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Anthropic API key |
| `SLACK_BOT_TOKEN` | Bot token (`xoxb-`) |
| `SLACK_APP_TOKEN` | App-level token (`xapp-`) for Socket Mode |
| `TEAMCITY_TOKEN` | TeamCity access token (or `~/.teamcity_token`) |
| `GITLAB_TOKEN` | GitLab read token (or `~/.gitlab_token`) |
| `GRAFANA_TOKEN` | Grafana Viewer service-account token (or `~/.grafana_token`) |
| `FENIX_MCP_TOKEN` | Bearer token for the MCP endpoint (or `~/.fenix_mcp_token`) |
| `FENIX_PASSWORD_KEY` | Optional key (at least 32 characters) that encrypts saved passwords (or `~/.fenix_password_key`); without it saving is off |
| `YOUTRACK_API_TOKEN` | YouTrack permanent token (or `~/.youtrack_token`) |
| `ANTHROPIC_ADMIN_KEY` | Optional Admin API key (or `~/.anthropic_admin_key`) to read Fenix's bill; read-only use |
| `SLACK_USER_TOKEN` | Optional user token (`xoxp-`) for the YouTrack and Ask Fenix shortcuts in DMs Fenix is not in (or `~/.slack_user_token`) |
| `FENIX_CONFIG` | Path to the config file (default `fenix.config.json`) |

## Configuration

Deployment-specific values never live in source. `config.js` loads `fenix.config.json` (git-ignored; template in `fenix.config.example.json`) and exports a `config` object with owner IDs, the admin DM channel, TeamCity/GitLab/YouTrack URLs, the TeamCity Slack bot ID, and key build configs. Team knowledge for the system prompt (codebase layout, conventions) goes in `prompts/context.local.md` (git-ignored; template in `prompts/context.example.md`). Do not hardcode company URLs, Slack IDs, or names in source or tests. Tests run against `tests/fixtures/fenix.config.json`.

## Commands

```sh
npm install          # Install dependencies
npm start            # Start the app
npm run lint         # Biome lint and format check
npm run lint:fix     # Auto-fix lint and format issues
npm run check        # Type check JavaScript with tsc (checkJs)
```

## Testing

Tests use the Node.js built-in test runner (`node:test`) and assertion module (`node:assert`).

```sh
npm test             # Run all tests
```

### Conventions

- Test files live in `tests/` and mirror the source directory structure
- Tests run with `tests/fixtures/fenix.config.json`, whose `dataDir` is `tests/.data` and whose `database` is `:memory:` (one per test file), so they never touch real data in `data/`
- File naming: `<source-file>.test.js` (not `.spec.js`)
- Use `describe()` / `it()` / `beforeEach()` blocks from `node:test`
- Use `mock.fn()` from `node:test` for mocking — no external mock libraries
- Assertions use `node:assert` (`strictEqual`, `ok`, `deepStrictEqual`)
- Mock Slack client methods as `mock.fn()` objects with the needed nested structure
- Test files use ES module `import` statements (`"type": "module"`)

### What to Test

- **View builders** — pure functions, test structure and data correctness
- **Listener handlers** — mock `ack`, `client`, `context`, `logger`; verify API calls and error handling
- **SessionStore** — instantiate directly on its own database (`openDb(':memory:')`), test CRUD, TTL expiry, eviction, and that a session survives reopening the file

## Architecture

### Agent Layer

The agent is defined in `agent/fenix.js` using the Claude Agent SDK:

- `query({ prompt, options })` returns an async generator of messages
- Tools are defined with `tool()` from the SDK using Zod v4 schemas
- Tools are wrapped in an in-process MCP server via `createSdkMcpServer()`
- Tools return MCP `CallToolResult` format: `{ content: [{ type: 'text', text }] }`
- `permissionMode: 'bypassPermissions'` since all tools are safe
- `tools: []` turns every built-in tool off. Never drop it: `allowedTools` only skips permission prompts and removes nothing
- Model: the Agent SDK default (no `model` option is set)

### Conversation Management

`thread-context/store.js` exports a `SessionStore` that stores **session IDs only** (not full message history), one per **person** in a thread, so what one person asked and what tools returned for them is never in the conversation another continues. Fenix's replies to others reach a session as quoted thread messages (`promptContext()`). The Claude Agent SDK keeps the conversations themselves as files in `data/agent` (`agent/sessions.js`, which also gives the SDK's process its environment: an allowlist, never Fenix's own tokens); they hold message text, and are deleted a day after they were last continued. The store passes `{ resume: sessionId }` on subsequent turns to continue a conversation.

The store keeps its entries in the `sessions` table of Fenix's database (`utils/db.js`), keyed by channel, thread and person, so a restart or deploy does not lose the session a follow-up continues; entries expire 24 hours after their last reply, and past 1000 the oldest go first. Build thread keys with `threadKey()` from `thread-context/`.

### Access

`utils/input-guard.js`: `isOwner()` (`ownerIds`) gets admin tools, the `report` and `delete` commands and every approval; `isAllowed()` adds `allowedUserIds`, who may ask the agent but still pass the input guard; `isHolidayReader()` lets someone an owner shared their holidays with ask about those alone, in a DM. Every entry point checks one of them, shortcuts and modal submissions included (the *Create YouTrack Ticket* and *Ask Fenix* shortcuts and their modals check `isAllowed()`; everyone else sees `ACCESS_DENIED_MESSAGE`). *Ask Fenix* (`listeners/shortcuts/ask-fenix.js`, `listeners/views/ask-fenix-modal.js`, `callback_id` `ask_fenix`) is how a question reaches the agent from a conversation Fenix cannot join, such as a DM between two people: the modal keeps only where the message is, the submit reads it with its thread (`askContext()`, the user token only for its owner), refuses a question that `mayHoldPassword()`, screens it, posts it in the asker's DM with Fenix and answers in that thread through `replyWithAgent({ source })`, so follow-ups there continue the session; nothing is posted where the message is. Never use `isAllowed()` for anything that changes Fenix itself or approves an action.

### Dependency Injection

`runFenixAgent(text, sessionId, deps)` takes a required `deps` object with `{ surface, client, channelId, threadTs, messageTs, userId, userName }`. `surface` is the conversation the run answers in (`chat/surface.js`: `platform`, `direct` for a one-to-one conversation, `react`, `markResolved`, `postConfirm`), one implementation per chat platform (`chat/slack.js`: `slackSurface()`); the agent and its tools act in the conversation only through it, never with platform calls of their own, so another platform (Microsoft Teams) can be added beside Slack. `client` is the Slack workspace (names, owner DMs, Slack-only tools such as attaching a thread's files, which check `surface.platform`); `channelId`/`threadTs`/`messageTs` identify the conversation, its thread and the question. The thread tools (emoji reactions, mark resolved, feedback) are created as closures inside `runFenixAgent()` that capture `deps`. Static tools that only read are module-level exports in `agent/tools/`, collected in `READ_TOOLS`; tools that change something are made per run (`createYouTrackWriteTools()`, `createConfirmedBudgetLimitsTool()`, `createConfirmedIgnoreHostsTool()`). `agentToolsFor(deps)` in `agent/fenix.js` is the one list of what a run gets: a holiday reader `shared_holidays` alone, everyone else the thread tools, YouTrack writes, shared holidays and `READ_TOOLS`, owners also the admin tools.

### Confirmation

The model reads text from tickets, logs, files and other people, so it never makes a change by itself. A tool that changes anything outside its thread is wrapped in `confirmed()` (`agent/tools/confirmed.js`): the call only posts the exact change, whole and escaped, with Confirm / Cancel buttons (`surface.postConfirm()`; in Slack `listeners/views/confirm-builder.js`); it is made when the person the agent works for clicks, once, within 30 minutes, if they still may (`listeners/actions/confirm-buttons.js`, `utils/pending-actions.js`). YouTrack writes only touch the configured project and say who asked. Never add a write tool without it. `isConfirmed()` tells a tool made by `confirmed()` from one that is not.

### Safety Gate

`utils/safety-gate.js` is the one table of what each capability may do: `LISTENER_POLICY` (every Slack listener, by its export name) and `TOOL_POLICY` (every agent and MCP tool, by name), each entry saying `who` it serves (`owner`, `allowed`, `holiday-reader`, `member`, `bot`, `mcp`, `anyone`), what happens to third-party `content` that looks like an instruction before it reaches a model (`none`, `label`: passed but marked, `block`: left out and the person told; web pages are blocked, everything else labelled), and the most it `changes` (`none`, `reply`, `thread`, `confirmed`, `direct`). `SOURCE_POLICY` says the same `content` for text read in code rather than through a tool (`'Slack message'` and `file`: label; `'web page'`: block), applied with `checkSource()`. `policyErrors()` checks the table against what Fenix really registers and serves (`tests/utils/safety-gate.test.js`): a listener or tool without a policy, a policy for one that is gone, a tool given to people its `who` leaves out, `confirmed` that disagrees with `isConfirmed()`, a tool whose `content` is `label` or `block` but whose results are not checked (`isChecked()`), a read-only MCP tool that may change something, and a `direct` change for `anyone` or a `bot`. Add the policy with every new listener or tool.

`utils/content-check.js` applies `content`: `instructionSigns()` looks for text written to an AI rather than to people (overrides such as "ignore previous instructions", "new instructions:", chat markup, text addressed to an AI, requests to send secrets somewhere, and invisible Unicode tag or bidirectional characters, which are always taken out), reading the text as a model does (full-width letters as plain ones, zero-width characters and soft hyphens ignored, but kept in the text); it is tuned so tickets, build logs and code that talk about configs, tokens and root are not flagged, and its patterns stay linear. `checkContent(text, content, source)` labels (`labelLine()` before the text) or blocks. Quoted Slack messages (`contextText()`) and text files (`readSlackFiles()`) are labelled, web pages (`webContext()`) blocked; tool results go through `checkedTool()`, which reads the tool's policy, for the agent (`agentToolsFor()`) and MCP (`READ_TOOLS`, the Slack read tools) alike. The input guard shares `IGNORE_INSTRUCTIONS` and `NO_RESTRICTIONS` with it. Images and PDFs are not checked. The MCP endpoint's HTTP routes (`/uploads`, OAuth) are not in the table yet: they are an `if` chain in `mcp/server.js`.

### Integrations

`integrations/` is the single home of external API access: `http.js` (shared timeout, `requireConfigured`, uniform `<Service> API error (HTTP n)`, `ANTHROPIC_CLIENT_OPTIONS`, the timeout and retries every Anthropic SDK client outside the agent is created with, and `serviceClient()`, which every API client is built from: configuration check, auth header, timeout, error), `teamcity.js` (client, request limiter, `locatorValue`, `buildTypeLocator`, `buildUrl`, the typed reads `listBuilds` (with `sinceSec`)/`getBuild`/`buildChanges`/`listBuildConfigs`, `parseTcDate`/`tcDate` (TeamCity's timestamp format, read and written), `buildDurationMs`, `buildStatusEmoji`, change helpers; never write an `/app/rest/` path outside `teamcity.js` and `test-history.js`), `test-history.js` (TeamCity pass/fail history, `failedTests()` with infra kills set apart, `testRuns()`, flaky thresholds, classification, infra-kill detection via `isInfraKill`), `build-analysis.js` (what is fetched to explain a failed build: `analyzeBuild()`, the error-origin walk, the files changed where the same tests failed before), `build-blame.js` (pure: the real error in a status text, its fingerprint, infra failures that blame nobody, commit scoring; `listeners/views/build-analysis-builder.js` writes the result up and `listeners/events/teamcity-notify.js` only parses the notification and replies), `youtrack.js` (client, attachment upload, issue URL, `normalizeIssueId()` for every ID a tool takes, `searchIssues()`, `issueFacts()` for reading custom fields, custom-field builders, issue types/priorities), `gitlab.js` (client, blocked-path list), `grafana.js` (read-only Prometheus/Loki queries through Grafana's data source proxy), `promql.js` (pure: `q`/`re` escaping, `instance()`, `REAL_FS`, `firstValue()`), `log-lines.js` (pure: `ERROR_LINE_RE`, `readableLogLine()`, which also masks secrets, `logPattern()`, `groupLogLines()` per service and pattern, `volumeByService()`), `host-health.js` (evidence about a host around an alert, the pure `diagnose()` verdicts, `VERDICT_ORDER`, `configIgnoreParts()`, and `logHosts()`/`lokiHostFor()`, the cached Loki host list and exact host matching; never match hosts by prefix; `ignoredBy()` checks `ignoreHostParts()`, which combines `grafana.ignoreHosts` with the parts owners added through the `grafana_ignore_hosts` tool, stored by `utils/ignore-hosts-store.js` in data/, each with an optional `until` after which it stops applying on its own, and `exact` entries, listed by `ignoreHostNames()`, that match one whole server name via `serverOf()`, never a substring), `host-logs.js` (host-name resolution and grouped log timelines for the `host_logs` tool), `public-holidays.js` (a country's and a region's public holidays per year from the Nager.Date API, each year saved in `data/public-holidays/` and refreshed monthly while current; `holidayCalendar()` adds a person's local days), `web-page.js` (the one way Fenix downloads a web page: `fetchPage()` only from `web.sites` and their subdomains (`checkLink()`: https, port 443, no user name), through `checkedLookup()`, which resolves once and refuses any address that is not public (`isPublicAddress()`) so the connection goes to the address it checked, every redirect checked again, at most 3, text types only, at most 2 MB unpacked, 10 seconds, no cookies or tokens; never fetch a page another way), and `postgres-health.js` (postgres_exporter evidence for `host_health`: `collectPostgresEvidence()`, null when a server has no exporter, the pure `postgresVerdicts()` and `postgresLine()`; the exporter's `instance` is the server name, its job `grafana.postgresJob`). Agent tools in `agent/tools/` and Slack listeners import from here; never call these services with `fetch` directly or create a second token reader. Slack user names resolve through `utils/slack.js`, and files attached to a message are downloaded there too (`readSlackFiles()`: Slack's file host only, at most 4 per message; images and PDFs type checked with `sniffFile()`, text with `textChecker()`, masked with `maskSecrets()` and cut to its end) and passed to `runFenixAgent()` as image and document blocks. Times people give ("2026-11-16 11:10") are parsed with `parseLocalTime()` in `config.timeZone`; each prompt is stamped with its send time (and, for owners, `ownerTitle`, how to address them) by `buildPrompt()` (in the user message, so the system prompt stays cacheable).

Tool handlers return `textResult(message, true)` from every `catch`, so the agent sees failures as errors.

### Shared helpers

Each of these is the one place its job is done; import it instead of writing it again, and give anything new that repeats a module of its own with a header comment ("The one way Fenix …") and a JSDoc line per export.

- `utils/time.js`: `DAY_SEC`, `DAY_MS`, `HOUR_MS`, `nowSec()`, UTC keys (`utcDay`, `monthKey`, `utcMidnight`, `monthStart`), `localDay()` in `config.timeZone`, and the times shown to people or parsed from them (`clock`, `dayLabel`, `endLabel`, `dateLabel`, `parseLocalTime`), and whole days as `YYYY-MM-DD` (`isDay`, `addDays`, `weekdayOf`, `dayKeyLabel`, `parseDay` for `24.12.` and the like). Formatters are cached; never call `toLocale*String` or `toISOString().slice()` for these.
- `utils/helpers.js`: `textResult`, `errorText(e)` (the text of any thrown value; never `${e}` or `e.message`), `toolError(what, e)` for a tool's `catch`, `clip()` (never cut text with a bare `slice()`), `percent`, `money`, `compact`, `formatBytes`, `formatDuration`.
- `utils/file-type.js`: what a file is from its bytes (`sniffFile`, `textChecker`, `textType`), for MCP uploads and Slack files.
- `utils/db.js`: Fenix's SQLite database (`node:sqlite`, `data/` + `config.database`, 0600, WAL), for state that must survive a restart: `db()` (opened once), `openDb(path)` (tests, scripts), `closeDb()` at shutdown. The schema is `MIGRATIONS`, applied in order by `PRAGMA user_version`; only ever append one. Tables: `sessions` (`SessionStore`), `strikes` (input guard), `usage` and `usage_imports` (`utils/usage-store.js`), `flaky_builds`, `flaky_tests`, `flaky_runs` and `flaky_imports` (`utils/flaky-store.js`, the failure log; its old `data/flaky/<config>.json` files are imported once at start by `importFlakyLogs()` and kept as `.json.imported`). `scripts/vps.sh backup` copies it through `scripts/db-snapshot.js`, never as a plain file.
- `utils/json-file.js`: every other file in data/ goes through it. `jsonStore(path, empty, { mode, key })` for a store read often (read once, served from memory, `set`/`save` write through atomically), `readJsonFile`/`writeJsonFile` otherwise. Anything written on every event belongs in the database, not here.
- `utils/expiry.js`: `dropExpired(entries, isExpired, onDrop)` for every TTL sweep, and the `until` end that budget limits and excluded servers carry: `parseEnd()` reads what people write (a day through its end, a time, "end of month", a duration; `END_FORMS` describes them), `isActive()`/`untilEnd()` read a stored `until` (an ISO instant, or a day as written in fenix.config.json).
- `utils/content-check.js`: `checkContent()` for any text other people wrote before a model reads it, `checkedTool()` for a tool's results (see *Safety Gate*).
- `utils/mask-secrets.js`: `maskTokens()` (what is a secret by its shape, and literals assigned to a secret's name; safe on source code; `textResult()` applies it to every tool result and `runFenixAgent()` to every answer) and `maskSecrets()` (also whatever follows `password=` and the like; for logs, Slack text and files, the question itself, tickets and configuration files). Patterns must stay linear; the test measures them.
- `utils/pending-actions.js` + `agent/tools/confirmed.js`: the one way an agent tool changes anything outside its thread (see *Confirmation*).
- `utils/random-token.js`: `randomToken()` for IDs and secrets (never build an ID from the clock, since two records made in the same millisecond would share it), `hashSecret()` for storing a secret, `safeEqual()` for comparing one, `randomCode()` for a short code people retype.
- `utils/slack.js`: besides names and files, `slackList()` / `threadMessages()` / `channelHistory()` (every cursor-paginated read; never write a `next_cursor` loop), `dmOwners()`, `displayName()`, `USER_ID_RE`, `mentionedIds()`, `userIdIn()`, `escapeSlack()` (text shown literally; use it for anything people or other services wrote),  `replaceMentions()`, `plainMentions()`, `isUserMessage()`, `slackFileRef()` (a Slack file's name and download link) and `fitMetadata()` (text kept in a modal's `private_metadata`).
- `utils/slack-context.js`: Slack messages as context. `parseMessageLink()` / `messageLinksIn()` (every Slack message link; `parseThreadRef()` builds on it), `readMessage()` (the message a link points at), `readThread()` (a thread's messages), `contextMessage()` (the one message shape: author, app name, text, files), `mayRead()` (who may have Fenix read a conversation and where the answer may go: public channels Fenix is in; private ones and DMs only for their members and only into that conversation or a DM; never group DMs; never with the user token: only the shortcuts read with it, through `utils/user-token.js`), `contextText()` (quoted for the model: names, masked, cut) and `promptContext()`, which `replyWithAgent()` uses to give each question the thread messages its session has not seen (`seenTs` in the session store) and the messages it links to, their files read within `MAX_FILES_PER_MESSAGE`. The YouTrack shortcut and `youtrack_attach_files` read threads through it too.
- `utils/web-context.js`: web pages as context. `webContext()` reads the links typed in the question itself (`webLinksIn()`; never links from quoted messages, pages or tools, so the model never picks a URL), for owners and allowed users, at most `MAX_WEB_LINKS`, `web.pagesPerHour` per person (owners excepted), as text (`utils/html-text.js`: `htmlText()` keeps what a person sees, leaving out scripts, menus and hidden elements, reading tags, attributes and left-out end tags as a browser does, in linear time, and refusing a page whose tags never end), masked, cut to `MAX_PAGE_CHARS`, blocked by `checkSource()` when it looks like instructions to an AI, and notes why a link was not read. `promptContext()` adds it. claude.ai artifacts cannot be read: claude.ai answers servers with Cloudflare's bot check, and Fenix never works around one.
- `utils/user-token.js`: the one way Fenix reads Slack as a person (`SLACK_USER_TOKEN`): `withUserTokenFallback(client, read, logger, askerId)` retries a read the bot token cannot make (`channel_not_found`, `not_in_channel`), only when the token is the asker's own (`userTokenOwner()`, cached `auth.test`), and returns the token that read, so files are downloaded with it (`readSlackFiles(…, { token })`). The asker is required: never read with it for anyone else. The YouTrack shortcut (`ticketContext()`) and Ask Fenix (`askContext()`) pass who clicked.
- `utils/cache.js`: `cachedFor(ttlMs, load)` for anything fetched and reused (one load shared while it runs, failures not kept). The Slack workspace directory is one per client: `slackDirectory(client)` in `agent/tools/slack.js`.
- `listeners/views/blocks.js`: `section` (clipped to Slack's 3000 characters), `context`, `sectionChunks`, `quote`, `decisionButtons`, `expiresContext`. Action IDs and callback IDs are exported constants from their builder, never string literals in two files.
- Owner commands (`delete`, `report`, `limit`, `translate`, `connect`, `holidays`) run through `runOwnerCommand()` in `listeners/events/owner-commands.js`, the same for mentions and DMs; their parsers read text through `commandText()` (`listeners/events/command-text.js`). Every entry point screens with `screenRequest()` (`utils/input-guard.js`), and an owner's DM buttons are built on `ownerDecision()` (`listeners/actions/owner-decision.js`).

### Usage Tracking

Every run is recorded through `utils/usage-store.js`: `runFenixAgent()` records agent runs (including busy, timeout and error outcomes) from the SDK result's `modelUsage`, `total_cost_usd`, `num_turns` and `duration_ms`; rule-based analyses record `ruleBasedRun()` with zero tokens. Every record of a run that spent no tokens (rule-based, MCP, refused, failed) is built with `noModelRun()`, and its `where` with `whereOf(channelId)`. Runs are rows of the `usage` table in Fenix's database (`utils/db.js`): `recordUsage()` inserts one (synchronously; a failure is logged, never thrown), `readRange()`/`readMonth()` read them, `monthToDate()` and `spendByUser()` add them up in SQL, and runs older than `usage.retentionMonths` are deleted when a new month starts. The monthly JSONL logs written before the database are imported once at start (`importUsageLogs()`) and kept as `data/usage/YYYY-MM.jsonl.imported` until their month leaves the retention window. Never store message text. Reports are aggregated in code (`utils/usage-report.js`, `listeners/views/usage-report-builder.js`); never send raw usage records to the model.

The SDK reports a resumed session's usage as the running total of the whole thread, so the session store keeps each thread's totals (`setSession(…, totals)`) and `sinceLastReply()` logs a reply with its own cost; never record `total_cost_usd` of a resumed run directly.

Budgets (`utils/usage-budget.js`, `config.usage.budgets`) are checked in `runFenixAgent()` before the model is called, from the per-person totals (`spendByUser()`, summed from the `usage` table), and each reply is capped with the SDK's `maxBudgetUsd`. Owners are never refused. Refusals reply in code and are logged with the outcome `budget`. Limits are in billed dollars: `utils/billing.js` syncs Anthropic's bill for Fenix's keys (`integrations/anthropic-billing.js`, `config.usage.billing`, Admin API key) and `calibration()` gives the billed/estimated ratio over the last 7 complete billed days; read spend through `billedSpend()`, never `spendByUser()` directly, and only ever list costs with the admin key. Owners change a person's limits through `utils/budget-limits.js` only, used by both the `budget_limits` tool (owner-only) and the `limit` command (`listeners/events/budget-limit-command.js`, no tokens); those limits live in `data/budget-overrides.json` and win over `perUser`, field by field, until their `until` (see `utils/expiry.js`).

### Translations

`listeners/events/translate-watch.js` translates German channel messages for the owners in `config.translate.userIds` (`translateUserIds()` in `utils/translate-prefs.js` drops anyone who is not an owner): messages in threads they wrote in or were mentioned in, and top-level messages that mention them. Participants are found with `conversations.replies` once per thread and cached; messages are batched per thread and person (`translate.batchSeconds`) and translated by `translateMessages()` in `agent/translate.js` (one Claude Haiku call with structured output, no agent; `mightBeGerman()` skips clearly English text without a call). Mentions become plain names before translating (`plainMentions()`) and `noMentions()` neutralizes any left in the output, so a translation notifies only the person it is for. The reply (`listeners/views/translation-builder.js`) has buttons, used only by that person (`listeners/actions/translate-buttons.js`), that re-read the messages from Slack to translate them again or stop the thread. Settings (`translate …` commands, `listeners/events/translate-command.js`) live in `data/translate-prefs.json`. The *Translate message* shortcut (`listeners/shortcuts/translate-message.js`, `callback_id` `translate_message`) translates one message from any language (`anyLanguage`) in a modal; the message's author and text travel in the modal's `private_metadata` (`modalSource()`, within Slack's 3000 characters), never in Fenix's storage. Any modal that keeps text in `private_metadata` fits it with `fitMetadata()` in `utils/slack.js`; the YouTrack ticket modal keeps only where the message is and gathers the conversation again on submit (`ticketContext()`). Each call is logged as the person's `agent` usage with the tool `translate`. Never store message text.

### Holidays

Owners track their own holidays (`listeners/events/holiday-command.js`, in code, no tokens: `holidays [year]`, `holiday 21.12. - 31.12. [half] [note]` (the note, optional, says what the days are for; `isNote()` checks it), `sick …`, `holidays calendar`, `holidays add <day> <name>` / `holidays remove <day>` to correct the calendar, `holidays settings …` with `taken`/`from` for a start partway through a year and `extra` for public holidays worked; answers go to their DM). `utils/holidays.js` is the one place that counts (pure): working days a booking takes (weekends, public holidays and sick leave excluded), the yearly allowance (pro rata in the year someone starts), days carried over in lots with their deadlines (`carryUntil`; days sick leave gave back until 30 June of the year after next, art. 38.3 ET), the lot lost first used first, an overbooked year taken from the next. Public holidays come only from `integrations/public-holidays.js` (`yearCalendar()`, `holidayCalendar()`, with the person's `addedDays`/`removedDays`: the API is not always right, and towns set their own days). `utils/holiday-store.js` keeps settings, bookings and sent reminders in `data/holidays.json` (0600); `utils/holiday-reminders.js` DMs owners, once each, carried days about to be lost, unbooked days in October and December, and next year's town days. The card (`listeners/views/holiday-builder.js`) shows this year and, when something is booked in it, the next (`cardYears()`), every booking with a Delete button (`listeners/actions/holiday-buttons.js`); the agent reads with `holidays` and books or deletes with `holiday_book` through `confirmed()` (`agent/tools/holidays.js`), for owners in their DM with Fenix only. An owner may share their holidays with someone (`holidays share @person`, `sharedWith` in the settings, `shareHolidays()`/`sharingWith()`): that person gets the read-only `shared_holidays` tool (`createSharedHolidayTools()`) in their own DM with Fenix (someone not otherwise allowed is a holiday reader, `isHolidayReader()`: let through in DMs only, their agent has that tool alone, 4 turns, and a prompt that says so), never with sick leave (`balanceText(…, { sick: false })`, vacation bookings only), and only from people who are still owners.

### Saved Passwords

Owners and allowed users save a password until a time they choose; until then every full member of the workspace (`isWorkspaceMember()`, not guests, bots or Slack Connect people, and nobody the input guard has blocked) can ask for it. Everything runs in code, so **no password ever reaches the model, a log, a message or the usage log**: `answerPasswordRequest()` (`listeners/events/password-request.js`) runs before the input guard and the agent and only ever answers with buttons; only a request that says a saved password's whole name and nothing else gets a button (`matchSaved()` in `utils/password-request.js`, the one parser of such messages), also when it is just the name (`bareNameRequest()`); any other is a probe: refused in code for owners, left to the input guard (strikes) for everyone else, and it never names what is saved. The *Save password* message shortcut (`listeners/shortcuts/save-password.js`, `callback_id` `save_password`) opens the same form with the message's text as typed (`typedText()`), which is never kept in `private_metadata`; `listeners/actions/password-buttons.js` checks who clicked and whether the password still exists on every click, and shows it in a modal only they see; `listeners/views/password-modal.js` saves the form. A message that may have a password typed in (`mayHoldPassword()`: too much rather than too little) is never sent to a model as context, translated, forwarded, quoted or put in a ticket, whichever path reads it; the question itself goes to the agent through `maskSecrets()`. The input guard never logs message text. `utils/password-store.js` is the only home of the passwords: `data/passwords.json` (0600), AES-256-GCM with `FENIX_PASSWORD_KEY`, which is never kept in data/; the ID and `until` are authenticated with each entry. `startPasswordSweep()` deletes expired ones at start and every minute, and reads never return an expired one. Only `openPassword()` decrypts; call it nowhere but the Show button. Never add an agent or MCP tool that reads them.

### MCP Endpoint

`mcp/server.js` serves `READ_ONLY_TOOLS` (from `agent/tools/index.js`) to Claude Code over Streamable HTTP, stateless, behind `FENIX_MCP_TOKEN`. It registers the same tool objects the agent uses; never re-implement a tool for MCP. `READ_ONLY_TOOLS` is built from the agent's `READ_TOOLS`; only add a tool to `READ_TOOLS` if it cannot change anything. Slack tools come from `createSlackMcpTools(client)`, which uses the client's one cached workspace directory (`slackDirectory()`): its `readOnly` tools (`slack_channels`, `slack_users`) go to every connection, and `send(options)` builds `slack_send_message` and `slack_edit_message` (which change things; the latter replaces the text of a message Fenix posted itself, never one with a card or buttons) only for callers with the `send` scope, never for OAuth sign-ins. Callers are identified in `identifyCaller()` (`mcp/server.js`): the static token is `claude-code`; named clients (Cursor, Grok, ...) come from `mcp/clients.js` (`data/mcp-clients.json`, token hashes only, managed with `scripts/mcp-client.js` / `npm run vps:mcp-client`); clients with `sendApproval: "slack"` only draft, and an owner posts with the Send button (`mcp/send-approval.js`, `listeners/actions/mcp-send-approval.js`). Images, videos, PDFs and text/log files reach `slack_send_message` through `POST`/`PUT /uploads` (`mcp/uploads.js`: send scope only, owner-bound, single use, binary formats checked by `sniffFile()`, text by `textChecker()` as it streams, `mcp.maxUploadMb`, 1 hour, streamed to `data/uploads/`; waiting uploads and drafts are saved in data/ through `utils/json-file.js`, which every store in data/ uses) and go to Slack streamed (`uploadFileToSlack` in `utils/slack.js`); whoever takes an upload deletes its file. Never take file bytes as a tool argument. Never let a client that may run tools without asking its user send without Slack approval. Claude app connectors sign in through the OAuth server in `mcp/oauth.js` (discovery, CIMD fetched only from `mcp.cimdOrigins`, DCR limited to `mcp.oauthRedirectUris`, port-agnostic loopback redirects, PKCE, rotating refresh tokens stored hashed); anyone can start a sign-in, so starting one reaches nobody: the page shows a code, an owner sends Fenix `connect <code>` (`listeners/events/mcp-connect-command.js`) and then gets the Approve / Deny buttons (`listeners/actions/mcp-oauth-approval.js`). Waiting sign-ins and registrations are limited per address, a signed-in client is never evicted, and a sign-in ends after 90 days, when its approver is no longer an owner, or when an owner signs it out (`connections`). Never add a way to obtain tokens without that approval, and never DM owners because of an unauthenticated request.

### Tool Definitions

Tools in `agent/tools/` are defined using `tool()` from the Claude Agent SDK:

```js
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

export const myTool = tool(
  'tool_name',
  'Description of what this tool does',
  { query: z.string() },
  async (args) => ({
    content: [{ type: 'text', text: 'result' }],
  })
);
```
