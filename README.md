# VORTEX BOT

A Node.js Messenger bot with a protected Express dashboard, command modules, AppState validation, structured logs, and deployment support for Railway and Wispbyte.

> **Important:** Messenger automation depends on Meta/Messenger behavior and the installed `fca-nx` API. This project does not bypass platform restrictions. Real login has not been verified without a valid user-provided AppState and an available network connection.

## Requirements
- Node.js 22.x (use the Node.js 22 runtime image on Wispbyte)
- npm 10+
- A valid AppState supplied by the account owner

## Local setup
1. Run `npm install`.
2. Set `OWNER_ID` (or comma-separated `OWNER_IDS`) to the initial numeric Messenger Owner ID(s), up to 3, and optionally set `ADMIN_IDS` to comma-separated regular Admin IDs, up to 20. The dashboard Admins section lets the Owner add/remove IDs and saves them in `data/settings.json`. Never commit `.env` or AppState.
3. Set a strong `DASHBOARD_PASSWORD` before exposing the Dashboard publicly. You may set `ADMIN_DASHBOARD_PASSWORD` for a separate read-only admin login. A random `SESSION_SECRET` is generated and saved automatically when omitted.
4. Run `npm start`.
5. Open `http://localhost:3000/login` and submit AppState in the protected Dashboard section. It is saved in `data/appstate.json`; do not commit this file or share its contents.

## Optional environment variables
| Variable | Purpose |
|---|---|
| `DASHBOARD_PASSWORD` | Dashboard owner password. If unset, the built-in default `vortex5000` is used (change it on any public host) |
| `SESSION_SECRET` | Optional session-signing secret; generated and stored locally when omitted |
| `APPSTATE_JSON` | Optional AppState JSON array; the Dashboard is recommended |
| `OWNER_ID` | Initial numeric Messenger Owner ID; overridden by saved Owner list when present |
| `OWNER_IDS` | Optional comma-separated initial Owner IDs (maximum 3) |
| `ADMIN_IDS` | Comma-separated numeric Messenger IDs for ordinary admins |
| `ADMIN_DASHBOARD_PASSWORD` | Optional separate password for read-only dashboard admin access; `DASHBOARD_PASSWORD` is the owner login |
| `BOT_NAME` | Display name; defaults to VORTEX |
| `PREFIX` | Command prefix; defaults to `*` |
| `SERVER_PORT` / `PORT` | Web port; `SERVER_PORT` takes priority. On Wispbyte, set `PORT` to the port shown in Console if the panel does not provide `SERVER_PORT` |
| `NODE_ENV` | Set to `production` on Wispbyte; secure cookies are enabled by default in production |
| `COOKIE_SECURE` | Set `false` for Wispbyte's plain HTTP IP:port address; set `true` only when HTTPS is enabled |
| `NODE_OPTIONS` | Recommended on Wispbyte free tier: `--max-old-space-size=384` |

Runtime data is stored in the project's `data/` directory. For persistence on Railway, attach a Volume at the app's `/app/data` directory. No environment variable is needed to set file paths.

## Commands
Commands live in `cmds/` and export `name`, `aliases`, `description`, `execute(api, event)` and optionally `adminOnly`. Prefix examples: `*ping`, `*help`, `*info`, `*uptime`, `*uid`, `*admin`, `*groups` (Arabic alias `*غروبات`), `*kick`, `*reload`. The Owner can run `*غروبات` to review group chats in message requests, Other/possibly spam, and accepted Inbox. Reply with `1`, `2`, or `3` to choose a folder, then a group number, then `1` to accept/confirm or `2` to cancel. Accepting a request moves it to Inbox and sends `𝑹𝑶𝑪𝑲𝑬𝑻 🚀` to the selected group; this command is owner-only and limits the displayed list to 30 groups from the first 100 threads returned by Messenger. The owner or a configured bot admin can also reply to a message containing an image and run `*تغييرالصورة` (aliases: `*تغييرالصوره`, `*صورةالحساب`, `*صورهالحساب`) to set the account profile picture to that image. This command uses the dashboard-configured prefix, accepts supported image types up to 8 MB, and only fetches images from Facebook image hosts. `*قفل` locks members into a thread and re-adds them the moment they leave, `*admin` lets bot admins view the separate Owner and regular Admin lists; Owners can add/remove regular Admin IDs. The dashboard Admins section stores up to 3 Owners and 20 regular Admins separately in persistent settings. Owners have full bot-command privileges; regular Admins have ordinary admin privileges. Dashboard login roles remain password-based. The `uptime` command (aliases: `up`, `مدة`, `مدة_التشغيل`) shows how long the current bot process has been running. Command output uses paced sending, suppresses repeated outgoing content within a short window, and uses conservative outbound limits (up to 8 sends per minute, with at least 5 seconds between sends to the same conversation). Outbound protection now opens a 30-minute circuit breaker immediately when rate-limit/restriction-like send errors are detected, stops all repeating-message tasks, and blocks outgoing sends during the pause. Two consecutive generic send failures within two minutes also open the circuit breaker. Authentication/checkpoint-like send errors pause sending until a fresh AppState is saved and stop automatic reconnect retries. The Security dashboard displays the current protection state. Duplicate delivery of the same incoming command message ID is ignored. These safeguards reduce accidental spam and runaway retries but cannot guarantee that Messenger will not restrict or block an account, and they do not bypass platform limits. The dashboard also displays live FCA/session health and shows a reauthentication warning when login/checkpoint errors are detected. In that case automatic reconnect retries pause to avoid repeatedly submitting an invalid session; save a fresh AppState from the account owner and connect again. Ordinary connection losses use delayed backoff retries. The green Facebook online indicator is controlled by Facebook and is not guaranteed by a connected bot session. 

### Private-chat control (`*قوائم`)

Driving another conversation from the bot's DM needs no extra library: the Messenger client already delivers private events and can send to user threads. An Owner/Admin (from the dashboard lists) messages the bot privately:

```
*قوائم      list the account's private conversations (numbered)
1 2 3 …     pick one - the bot confirms the target thread
*خروج       leave remote-control mode
```

After a pick, every command typed in that DM runs against the chosen conversation through the exact same handlers as a group, with `threadID` rewritten and `messageID` dropped (a DM message id cannot be quoted in another thread). Sessions expire after 15 minutes and are per-admin, so two admins can drive two different chats at once. The logic lives in `utils/dmControl.js` (`DmControl`, `handleDmControl`) and is covered by unit tests, including the full list → pick → route flow.

### Checking which build is actually running

`*نسخة` (aliases `*version`, `*اصدار`, `*build`) answers "did the new code get installed?" from inside Messenger. It reports the git commit the process started from, when the server started, and a line per capability that only exists in newer code (`وضع التعبئة`, `حذف التثبيت بالرابط`, `تحذير حساب البوت`, `وضع التشخيص`, `تقرير النسخة`). A missing capability is reported as `غير موجودة ❌` instead of guessing. The dashboard has a **قفل الأعضاء** page (owner only): it lists every guarded thread with its mode, lets you add an account by profile link or numeric id with a *one-shot* checkbox, switch between تعبئة / حسب الخروج, delete a single lock, or clear a thread. It is backed by `GET /api/guard` and `POST /api/guard/lock|mode|unlock|clear`, and it shows the last attempt with the reaction time and a line per target, so a skip (`cooldown`, `hourly-cap`, `already-inside`) is visible instead of silent. The same object is exposed at `/api/status` under `build` and rendered in the dashboard details panel, so the deploy state is visible without any terminal.

### Member guard (`*قفل`) — instant re-add / auto-fill

Locks selected accounts inside a group chat. When Facebook delivers a `log:unsubscribe` event, `utils/memberGuard.js` reacts on the event itself — no queue, no typing delay, no message pacing — and calls `addUserToGroup` immediately, retrying at 0 / 0.7 / 2 / 5 seconds.

Each thread runs in one of two modes:

- **`target` (default)** — the locked account is added back only when that same account leaves.
Locks are **one-shot by default in fill mode**: the linked account is added once, the bot reports `✅ تمت الإضافة` with the measured reaction time, and the account is removed from the list automatically (`report.consumed`). Append `دائم` (or `keep`) to an `*قفل اضافة` command to keep an account locked permanently instead.

- **`any` (fill)** — *anybody* leaving triggers an add of every locked account that is currently outside the group. The identity of the leaver is irrelevant, and the locked account does not need to have ever been a member. The member list is taken from the `log:unsubscribe` payload itself (zero network calls before the add), so the reaction is a single event-loop hop — measured `reactionMs` is 0–2 ms in tests; `getThreadInfo` is only used as a fallback when a payload carries no list, and if it is unavailable the add is attempted anyway.

```
*قفل اضافة <profile link or numeric id>   lock an account in this thread
*قفل وضع الكل                             fill mode: any departure adds the locked account
*قفل وضع الخروج                           default mode: only re-add when it leaves itself
*قفل وضع                                  show this thread's mode
*قفل حذف <id or link>                     unlock one account (no args = show the list)
*قفل مسح                                  clear every lock in this thread
*قفل قائمة                                list locked members
*قفل حالة                                 guard status, mode, last reaction time
```

Locks are stored per thread in `data/member-guard.json` and survive restarts. Owner/Admin only (`adminOnly`). Profile links (`profile.php?id=`, `/username`, `m.me/...`) are accepted; usernames are resolved with `getUserID`.

Safety rails, because repeated forced adds are exactly what Facebook treats as abuse: a 15 s per-target cooldown, a cap of 6 re-adds per thread per hour, and a circuit breaker that pauses the guard for 10 minutes after 3 consecutive failures. Every attempt is logged as `MEMBER_GUARD_READD` with the measured `reactionMs`.

In fill mode the guard turns every departure into an add attempt, which is precisely the pattern Facebook watches: keep the group genuinely active, do not point a link at an existing member who will stay, and stop the guard with `*قفل حذف` / `*قفل مسح` if the group becomes unstable.

**Honest limits:** the reaction time measured by the bot is the time from MQTT delivery to the add call (typically tens of milliseconds). The end-to-end time also includes Facebook's own event delivery and its processing of the add request, which the bot cannot control, and Facebook may silently ignore an add or restrict the acting account. This command does not bypass any platform limit.

`kick` is intentionally capability-checked: it only calls `removeUserFromGroup` if the installed client exposes it. It does not pretend success if the method is absent. The FCA-NX client surface can vary by release; verify real account behavior with a valid AppState before relying on production sessions.

## Wispbyte deployment

1. Create a Wispbyte app server and select the **Node.js 22** Docker image.
2. Deploy this repository using Wispbyte's GitHub integration, or upload the project files.
3. In **Startup**, set the startup command to `npm start`. Install the dependencies from `package.json` before the first start if the panel has not installed them automatically.
4. In **Startup → Server Configuration**, set:
   - `PORT`: the exact port shown in the server's Console/Address panel, unless Wispbyte already supplies `SERVER_PORT`.
   - `DASHBOARD_PASSWORD`: a long, unique password.
   - `NODE_ENV`: `production`.
   - `COOKIE_SECURE`: `false` when opening the dashboard over the plain HTTP IP:port address. Set it to `true` only when HTTPS is actually enabled.
   - `NODE_OPTIONS`: `--max-old-space-size=384` to leave memory for native modules and the operating system on the 512 MB free tier.
   - `OWNER_ID`: your numeric Messenger account ID (recommended).
5. Start the server and open `http://<Wispbyte-address>:<assigned-port>/login`. Add AppState through the protected dashboard; it is saved under `data/`.

**Zero-config mode.** No environment variables are required to deploy. `PORT` is picked up from `SERVER_PORT`/`PORT`, `NODE_ENV` becomes `production` automatically, the heap limit (`--max-old-space-size=384`) is part of `npm start`, the session cookie is `secure: 'auto'` (works over plain HTTP and switches to Secure under TLS), `SESSION_SECRET` is generated on first run, and the dashboard password falls back to the built-in `vortex5000` so the same credentials work after every deploy:

```
=== VORTEX DASHBOARD: using the built-in default password "vortex5000". Set DASHBOARD_PASSWORD to change it. ===
```

Set `DASHBOARD_PASSWORD` (panel variable or `.env`) whenever you want your own password instead of the default.

**Automatic install repair.** `.wispbyte/deploy.sh` runs before Wispbyte's install step and removes a `node_modules` tree left inconsistent by an interrupted install (the panel runs `npm install` from both its deploy step and its start command, which can collide with `ENOTEMPTY: directory not empty, rename '.../@noble/curves'`). It only wipes the tree when it detects a real problem: leftover npm rename temp directories, a missing `node_modules/.package-lock.json`, or a missing `sqlite3` native binding.
6. Back up the `data/` directory regularly. It contains the saved AppState, dashboard session secret, and settings. Never commit it or paste AppState into public logs/issues.

The app already binds its dashboard to `0.0.0.0` and reads `SERVER_PORT` first, then `PORT`. Wispbyte's free tier currently lists 512 MB RAM and 1 GB disk; monitor resource usage if FCA-NX's native dependencies push the server close to its limits. Free servers also require a client-panel login at least once every 14 days to avoid being stopped.

The Railway-specific `railway.json` and `nixpacks.toml` files are retained for existing Railway deployments; Wispbyte uses its Startup settings instead.

**FCA-NX licensing:** the published `fca-nx@7.8.0` package currently declares AGPL-3.0-or-later. Review its license obligations before redistributing this application or offering it as a network service.

## Railway
1. Create a new Railway project from this repository.
2. If `DASHBOARD_PASSWORD` is not set, the dashboard uses the built-in default `vortex5000`; set your own before exposing the dashboard publicly. `SESSION_SECRET` is generated automatically if omitted.
3. Attach a Railway Volume at `/app/data` so saved AppState, settings, and the generated session secret persist between deployments.
4. Deploy with `npm start`. `railway.json` configures `GET /health` as healthcheck.
5. Use Railway's HTTPS domain; `NODE_ENV=production` enables secure session cookies.

## Security notes
- Dashboard login is session-based, with HttpOnly/SameSite cookies, login rate limiting, and CSRF token checks on mutating API calls. The `DASHBOARD_PASSWORD` login is the owner role with full controls. If `ADMIN_DASHBOARD_PASSWORD` is configured, that separate login is read-only and cannot edit commands, credentials, settings, connections, or administrator membership.
- AppState is validated before storage and never returned by an API or written to logs. Local data should be kept on a private volume with restricted permissions.
- The owner-only AppState panel includes **Remove session**. It disconnects the bot, removes the locally saved `data/appstate.json` and AppState-refresh statistics, clears session-related runtime counters, and records a marker so the bot does not silently reload `APPSTATE_JSON` after a restart. A new AppState must be saved before reconnecting. It does not remove commands, dashboard settings, admin lists, or revoke the Facebook session on other devices.
- Dashboard command editing runs JavaScript with the bot process's privileges. Only use it with trusted administrators.
- Express's default in-memory session store is suitable for a single-process starter, not a multi-instance production deployment. Use a persistent external session store for horizontal scaling.
- Use Messenger normally, respect rate limits and account restrictions, and stop if the platform rejects access.

## Tests
Run `npm test` for Node's built-in test runner. `npm run check` runs syntax checks on project JavaScript files. Tests use mocks and do not prove real Messenger login works. Real login needs a valid AppState and a live supported FCA package/network.
