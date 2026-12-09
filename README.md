# Browser MCP

An MCP server that lets an AI agent drive a real browser the way a human
does: navigate, click, type, scroll, log in, select from dropdowns, take
screenshots, record the screen, search the web, and read the page. Built
for Cybron, but any MCP client can use it.

Transport is Streamable HTTP, the same shape as the Fo Video MCP
(`POST /api/mcp`, `x-agent-key` auth).

## Run it

```bash
cd browser-mcp
npm install
npx playwright install chromium   # downloads the Chromium browser (~170 MB)
BROWSER_MCP_KEY=<pick-a-long-random-key> npm start
```

The server listens on `http://localhost:3000/api/mcp` (`PORT` env var
changes the port). It refuses to start without `BROWSER_MCP_KEY`.

Optional env vars:

- `HEADLESS=0` — run with a visible browser window (default is headless).
- `CHROME_PATH=/path/to/chrome` — use a specific Chromium executable
  instead of the Playwright one.
- `SCREENSHOT_DIR=./screenshots` — where screenshots are saved
  (default `./screenshots`).
- `RECORDING_DIR=./recordings` — where screen recordings are saved
  (default `./recordings`).
- `PROFILE_DIR=./browser-profile` — where per-user browser profiles
  (cookies / logins) live (default `./browser-profile`).
- `BROWSER_MCP_KEYS="alice=<key1>,bob=<key2>"` — extra per-user keys.
  Each key maps to its own user id, with its own isolated browser
  profile. The single `BROWSER_MCP_KEY` maps to the user id `default`.

## Connect an MCP client

Point any Streamable HTTP MCP client at `http://localhost:3000/api/mcp`
and send the key in the `x-agent-key` header on every request.
Without it the server answers `401 unauthorized: set the x-agent-key
header`. The key is never logged and never hard-coded — keep it in the
environment only.

If a client cannot set headers, the key can go in the URL instead:
`http://localhost:3000/api/mcp?key=<your-key>`. Prefer the header when
the client supports it — a key in a URL can end up in browser history,
server logs, and shared links, and anyone with that link has full
access to that user's browser.

## Tools (30)

| Tool | What it does |
| --- | --- |
| `navigate` | Go to a URL (`{url, light?}`) — `light=true` for heavy sites; retries once on a fresh page if the page crashes |
| `click` | Click an element (`{selector}` — CSS, `text=...`, or `xpath=...`) |
| `type` | Type into an input, clearing it first (`{selector, text, submit?}` — `submit` presses Enter) |
| `scroll` | Scroll up/down (`{direction, pixels}`) |
| `login` | Go to a URL, fill username + password, submit (`{url, username_selector, password_selector, username, password, submit_selector?, light?}`) — passwords are never logged or returned; retries once after a page crash |
| `select` | Choose a dropdown option (`{selector, value? / label?}`) |
| `screenshot` | Screenshot the page; returns the image and saves a PNG (`{full_page?}`) |
| `snapshot` | Accessibility tree of the page — the reliable way to see what can be clicked/typed |
| `get_text` | Visible text of the page or one element (`{selector?}`) |
| `wait` | Wait seconds or until an element appears (`{seconds? / selector?}`) |
| `press_key` | Press a key (`{key}` — Enter, Tab, Escape, ArrowDown, …) |
| `hover` | Hover over an element (`{selector}`) |
| `get_url` | Current URL + title |
| `new_page` | Open a fresh tab and make it current (`{url?}`) |
| `set_light_mode` | Heavy-site mode on/off (`{enabled}`) — blocks video/audio/fonts so heavy sites load without crashing a small container; logins, forms and verification images still work |
| `check_challenge` | Detect a human-verification check / Cloudflare / OTP / 2FA / phone-approval on the current page (`{}`) — returns type(s) and whether a human is needed |
| `request_human_help` | Ask the human owner to answer a challenge: screenshot + instructions (`{reason?}`) — the agent never answers a verification check itself |
| `wait_for_challenge_solved` | Wait until a challenge is gone, polling every 5s (`{timeout_seconds?}` — default 60, max 300) |
| `start_recording` | Start screen-recording the current page as video |
| `stop_recording` | Stop the recording and save it as an MP4 (`{path, bytes, frames, seconds}`) |
| `list_elements` | Structured list of clickable/typable elements: selector, tag, type, text, placeholder, href (`{limit?}`) |
| `web_search` | Search the web, no API key (Bing, then DuckDuckGo Lite/HTML) — top results with title, URL, snippet (`{query, count?}`) |
| `session_status` | This user's session: profile dir, cookies saved, current URL, uptime, recording on/off |
| `clear_session` | Wipe THIS user's saved login data — needs `confirm: true`, never touches other users |
| `get_login_otp` | Mail-assisted login: latest OTP/verification code from the user's own Gmail for a site (`{site, otp?}`) — see below |
| `keep_alive` | Heartbeat: check the session is alive and keep it warm |
| `stay` | Stay on the current site for N minutes (max 60 per call), checking the page stays alive |
| `user_sessions` | List all users' sessions/profiles on this server (no keys, no secrets) |
| `wipe_user` | Wipe ONE user's saved data by user id — needs `confirm: true` |
| `close` | Close the browser and end the session |

All tools return JSON text; `screenshot` also returns the PNG as MCP
image content. Tool errors come back as `isError` with a plain message.

## Logins that last for days (persistent sessions)

Each user gets a **persistent browser profile directory**
(`./browser-profile/<user-id>`). Cookies, localStorage and logins are
written there and survive server restarts, so a login can last for
days — just `navigate` back to the site and you are still signed in.
`session_status` shows whether a session is saved and how many cookies
are stored. `clear_session` (own data only) and `wipe_user` (one user,
operator) delete a profile; nothing else touches it.

Caveat: on hosts with an **ephemeral disk** (e.g. Render free) the
profile dir is lost when the instance restarts or redeploys, so a login
there lasts until the next restart. For logins that truly last days,
run the server on a machine with a persistent disk (local machine,
VPS, or a paid Render disk).

## Long sessions — staying on a website

There is no idle timeout: the browser/context is never closed for
being idle. A heartbeat runs every 60 seconds checking each live page
is still responsive. To keep a session warm on purpose, call
`keep_alive` every few minutes, or `stay` to wait on the site for up
to 60 minutes per call (call it again to stay longer).

## Mail-assisted login (OTP)

`get_login_otp` gets the latest one-time code for a site the user is
logging into, from **the user's own Gmail only**, for a login they
started. Two modes:

- **(a) Server-side:** if the machine running the server has the Gmail
  connector CLI (`hatch_gws_cli`), the tool searches the user's inbox
  for the site's code (last 15 minutes) and reads the message body to
  extract the 4–8 digit code. Nothing is logged.
- **(b) Agent-side:** the calling agent reads the code from the user's
  Gmail through its own Gmail connector and passes it in as
  `{site, otp}`. The tool only validates the format and returns it.

It never invents a code: if no matching email exists it fails with
"no OTP email found". It never touches anyone else's mail.

## Verification checks — a human answers, the agent waits

Human-verification checks (a "verify you are human" box, a
Cloudflare check), OTP/2FA codes and phone approvals are designed
to block bots. This server never answers one itself: there is no
answering service here, nothing is guessed, and no paid service is
configured (zero-cost rule). The flow is human-in-the-loop:

1. `check_challenge` — detects the challenge type on the page.
2. `request_human_help` — takes a screenshot and returns it with
   instructions for the calling agent to show the human owner.
3. The **human** answers it once in this same browser — ticking the
   box, entering the code, or approving on their phone — through
   the agent's `screenshot` / `click` / `type` tools, or by taking
   over the browser.
4. `wait_for_challenge_solved` — polls every 5 seconds until the
   check is gone (default 60s, max 300s per call), then the
   agent carries on.

## Heavy sites — light mode

Video-heavy homepages (e.g. Higgsfield) kept crashing the 512 MB
free container by autoplaying videos and loading fonts. Light mode
fixes that:

- `set_light_mode {enabled: true}` — blocks video/audio/fonts and
  stops autoplay for this user, on the current page and all future
  pages until turned off. Logins, forms and verification images still work.
- `navigate` / `login` also take `light: true` for one heavy page.
- If a page still crashes, `navigate` / `login` retry once on a fresh
  page with light mode on.
- Chromium also launches with `--disable-gpu --mute-audio
  --disable-extensions --disable-background-networking` to cut memory.

Tested: Higgsfield loads and reads in light mode (`test:challenge`),
where it crashed repeatedly in normal mode.

## One user, one Google account — private and separate

Multi-user isolation is built in, not bolted on:

- **One key = one user.** Give each user their own `x-agent-key`
  (via `BROWSER_MCP_KEYS="alice=<key1>,bob=<key2>"`). The key decides
  the user id for every request; a wrong key gets 401.
- **One browser profile per user** (`./browser-profile/<user-id>`):
  separate cookies, localStorage, logins and recordings. No browser,
  page, cookie or storage state is ever shared between users.
- **One Google account per user:** each user logs into Google in
  their own isolated profile. Google credentials are never stored in
  this project — a login lives only inside that user's own profile
  directory on the server.
- **Wipe one user, not the others:** `clear_session` wipes only the
  caller's data; `wipe_user` wipes one named user. `user_sessions`
  lists who has a profile, with no keys or secrets.

## Sign in with Google — Claude Connectors login (OAuth)

Instead of a key, users can sign in with their Google account — the way
Claude Connectors expect. Paste the MCP URL into Claude, tap the login,
sign in with Google once, and Claude connects as that Google account.
Each Google account becomes its own MCP user (profile dir = email), so
nothing is shared between users.

Server setup (operator, once):
1. Google Cloud Console → APIs & Services → Credentials → Create
   credentials → OAuth client ID → type **Web application**.
2. Authorized redirect URI: `<server>/oauth/google/callback`
   (e.g. `https://browser-mcp-xxxx.containers.snapdeploy.app/oauth/google/callback`).
3. Set `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` in the
   server env and restart/redeploy. The classic `x-agent-key` keeps
   working alongside this.

How it works: the server is an OAuth 2.1 authorization server
(metadata at `/.well-known/oauth-protected-resource` and
`/.well-known/oauth-authorization-server`, dynamic client registration
at `/oauth/register`, `/oauth/authorize`, `/oauth/token`). Google is the
identity provider (scopes: `openid email profile`). Bearer access
tokens work on `/api/mcp` and on `/live` (`?token=...`) exactly like
the key does. Refresh tokens and registered clients survive restarts
(stored in `oauth-store.json` under the profile dir, mode 600).

Note: this login identifies the user to the MCP and separates users.
For the agent to press "Sign in with Google" on websites, the browser
itself still needs its own sign-in — use the `/live` takeover page
above for that (once per user, then the login persists).

## Sign in yourself — live browser takeover (`/live`)

The agent can drive the browser, but some things only the human should
do — above all, typing a Google password. So the server also serves a
private takeover page:

- Ask the agent for your link: the `live_url` tool returns it
  (`<server>/live?key=<your-key>`). Only your key opens it.
- Open it on your phone. You see your own browser live: tap to click,
  type with the keyboard box, use the address bar to go to a site.
- Sign in to Google there yourself — your password never goes through
  chat or any agent. The login is then saved in your private profile,
  so the agent can press "Sign in with Google" on websites afterwards
  without asking again. Each user has their own link and profile.

Endpoints behind the same key gate: `GET /live` (the page),
`GET /live/state`, `GET /live/shot` (PNG), `POST /live/click`,
`POST /live/type`, `POST /live/key`, `POST /live/navigate`,
`POST /live/scroll`.

## Public URL — how to get one

There is **no public URL from this VM**: every free tunnel route was
tried on 2026-12-08 and blocked by the sandbox egress proxy
(`198.19.0.1:3128`):

- Cloudflare `trycloudflare` — `tls: first record does not look like
  a TLS handshake` to `api.trycloudflare.com`
- `localhost.run` (SSH) — connection reset by proxy
- `serveo.net` (SSH) — connection closed by proxy
- `pinggy.io` (SSH on 443) — connection reset by proxy
- `localtunnel` (npx) — hung 90s with no URL

So the server here only listens on `http://localhost:3000`. To give
a phone a URL, deploy it (free) on SnapDeploy — no card needed:

1. Push this folder to a GitHub repo (or connect the repo it lives in).
2. In SnapDeploy: **Deploy from GitHub → pick the repo**. It picks up
   the `Dockerfile` (port 3000, health check `/health`).
3. In the container's **Environment** tab set `BROWSER_MCP_KEY` to a
   long random key (and `BROWSER_MCP_KEYS="alice=<key1>,bob=<key2>"`
   for extra users). Never commit a key.
4. Deploy. SnapDeploy gives a URL like
   `https://browser-mcp-xxxx.containers.snapdeploy.app` — the MCP
   endpoint is `https://browser-mcp-xxxx.containers.snapdeploy.app/api/mcp`.
5. Paste that URL + the key into Cybron Settings → Browser (or any MCP
   client) with the `x-agent-key` header.

SnapDeploy free-plan notes: 512 MB RAM, 100 hours/month, 5 deploys
per 12 hours, sleeps after ~15 min idle (first call after sleep
takes ~20–30s while Chromium starts).

Render is an alternative — `Dockerfile` and `render.yaml` are already
in this folder (New → Web Service → pick the repo, same env vars) —
but Render requires a card even on the free plan, so SnapDeploy is the
card-free pick.

Free-plan notes: 512 MB RAM, sleeps after 15 min idle (first call
after sleep takes ~20–30s while Chromium starts), and the disk is
ephemeral (see the persistent-sessions caveat above).

## Wiring it into Cybron

1. **CORS is on** in `src/server.js`: a browser can `fetch()` the MCP
   endpoint directly, with `x-agent-key` still required.
2. **`client.js`** is a drop-in helper for Cybron: `new BrowserMCP(url, key)`,
   `connect()`, `call("navigate", {url})`, `call("screenshot", {})`, plus
   wrappers for every tool (`navigate/click/type/scroll/login/select/
   screenshot/snapshot/getText/wait/pressKey/hover/getUrl/newPage/
   startRecording/stopRecording/listElements/webSearch/sessionStatus/
   clearSession/getLoginOtp/keepAlive/stay/userSessions/wipeUser/close`).
   The Cybron UI pattern should match Groq / Fish Audio: a Settings
   card where Sameer pastes the MCP server URL and key once, stored
   only on the device, plus a Browser panel with a URL bar, the live
   screenshot, and a log of each tool call.
3. **The server must be reachable from Sameer's phone.** `localhost`
   on this VM is not reachable from the Cybron app on his phone. It
   needs a host the phone can reach — see "Public URL" above.

## Test it

```bash
npm test        # core: 31 checks (15 original tools + tool list)
npm run test:az # A-Z extra: 19 checks (select, press_key, hover, wait, get_url, new_page, login)
npm run test:new # new tools: 22 checks (recording, list_elements, web_search, sessions, OTP, multi-user)
npm run test:all # all three suites
```

All three suites pass in this sandbox: **72/72 checks**
(`ALL CHECKS PASSED` / `ALL EXTRA CHECKS PASSED` /
`ALL NEW-TOOL CHECKS PASSED`). Each suite starts its own server on
its own port with a test key and wipes its temp profiles afterwards.

To test against a server you started yourself:

```bash
BROWSER_MCP_KEY=<key> npm start            # terminal 1
MCP_URL=http://localhost:3000/api/mcp BROWSER_MCP_KEY=<key> SELF_START=0 node test/test.mjs
```

## Honest limits

- **Needs a long-running host — not Vercel serverless.** A browser
  cannot live inside a serverless function: it needs a persistent
  process, a writable profile directory, and minutes of life. Run it
  on a local machine, a VPS, or Docker. Vercel / serverless is the
  wrong deploy for this tool.
- **No public URL from this VM.** See "Public URL" above — all five
  free tunnel routes are blocked by the sandbox egress proxy. Deploy
  to Render free for a URL.
- **Chromium download.** The first `npx playwright install chromium`
  downloads ~170 MB from cdn.playwright.dev. On this VM the installer
  kept stalling, so the browser was fetched with plain `curl` into
  `~/.cache/ms-playwright/` instead (headless shell, then the full
  Chrome build — both work). The `npx playwright install --with-deps`
  apt/sudo step needs approval; its approval timed out and was never
  retried, and it turned out not to be needed — Chromium launches and
  runs fine without it.
- **This sandbox's egress proxy needs a local relay.** The VM reaches
  the internet through an egress proxy (`HTTPS_PROXY`). Chromium's
  direct CONNECT to that proxy fails with
  `ERR_TUNNEL_CONNECTION_FAILED` even though the identical CONNECT
  bytes from Node/curl get HTTP 200 — verified with net logs (TCP
  connects, then the proxy CONNECT job fails). So when a proxy is set
  in the environment, the server starts a tiny loopback CONNECT relay
  and points Chromium at that instead; the relay works reliably.
  The proxy also MITMs TLS with its own CA, which is not trusted in
  Playwright's fresh browser profile, so `ignoreHTTPSErrors` is on
  only while a proxy is configured. On a normal host with no proxy
  env vars, no relay starts and Chromium connects directly with
  normal certificate checks.
- **Navigation returns at `commit`, not `domcontentloaded`.**
  `navigate` (and `login`) return as soon as the navigation commits,
  because behind this sandbox's proxy some pages never reach
  `domcontentloaded`: on wikipedia.org the HTML arrives in ~1.4s but
  four sub-resources (logo, sprite, two JS files) hang forever, so
  `domcontentloaded` never fires even though the page is usable in
  ~2s. Use the `wait` tool for a specific element before acting.
  (`list_elements` and `web_search` wait for `domcontentloaded`
  themselves before reading the page.)
- **POST requests hang at this sandbox's egress proxy.** A plain
  `curl` POST to httpbin.org/post also hangs ~600s and returns
  nothing, so form submits and the `login` tool (which POSTs) cannot
  be tested end to end here. `login` is implemented and its code path
  is the same as `navigate` + `type` + `click`, but its live POST
  flow is unverified in this sandbox — verify it on a normal host.
- **Web search is best-effort behind this proxy.** Search engines
  rate-limit / bot-check the shared egress IP: DuckDuckGo often
  answers with an "anomaly" interstitial, Brave 429s, Ecosia 403s,
  Mojeek shows a human-verification page. `web_search` tries Bing first, then
  DuckDuckGo Lite, then DuckDuckGo HTML, up to 3 attempts each, with
  a desktop user-agent — it passed in the test suite, but on a bad
  day it can still return zero results. On a normal host it is far
  more reliable.
- **Screen recording needs ffmpeg** on PATH (present in this VM and
  in the Playwright Docker image). It captures the page at 4 fps and
  encodes to MP4 on stop.
- **No verification answering, no proxy rotation, no stealth.**
  Sites that block automation will still block this. Logins are done
  with credentials the caller supplies per call — the server stores
  nothing except the browser profile cookies the user creates by
  logging in.
- **Screenshots and snapshots are capped** at 20,000 characters of
  text in tool results so one huge page cannot flood the agent.
