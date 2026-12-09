#!/usr/bin/env node
/**
 * Browser MCP — an MCP server that lets an AI agent drive a real browser
 * the way a human does: navigate, click, type, scroll, login, select,
 * screenshot, and read the page.
 *
 * Transport: Streamable HTTP, like the Fo Video MCP.
 * Endpoint:  POST /api/mcp   (also GET for SSE stream, DELETE to close session)
 * Auth:      every request must carry `x-agent-key` matching BROWSER_MCP_KEY
 *            (or BROWSER_MCP_KEYS for per-user keys). `?key=` in the URL is
 *            accepted too, for clients that cannot set headers — prefer the
 *            header, since a key in a URL can end up in logs/history.
 *            The key is never logged and never hard-coded.
 * Live page: GET /live?key=... shows the calling user's own browser live
 *            and lets them drive it (tap to click, type, navigate) — so a
 *            human can sign in to Google themselves; the login then stays
 *            saved in their private profile. Same key gate as the MCP.
 * OAuth login: Claude Connectors can sign in with Google instead of a key.
 *            The server is an OAuth 2.1 authorization server (metadata at
 *            /.well-known/oauth-protected-resource and
 *            /.well-known/oauth-authorization-server, dynamic client
 *            registration at /oauth/register, /oauth/authorize,
 *            /oauth/token). Google is the identity provider — set
 *            GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET (Google
 *            Cloud Console, web application, redirect URI
 *            <server>/oauth/google/callback). Each Google account becomes
 *            its own MCP user (profile dir = email). Bearer access tokens
 *            work on /api/mcp and /live (?token=...) like the key does.
 *
 * Browser:   Playwright Chromium, headless by default, in a PERSISTENT
 *            context (./browser-profile): cookies / localStorage survive
 *            server restarts, so logins last for days. One shared browser
 *            and one current page per server process. Set CHROME_PATH to
 *            use a specific Chromium executable, HEADLESS=0 for headed.
 *            Screen recording captures the current page as JPEG frames
 *            (4 fps, same page, same login) and ffmpeg encodes the MP4.
 *
 * Run:  BROWSER_MCP_KEY=<key> npm start
 *       (PORT env var, default 3000)
 */
import express from "express";
import net from "node:net";
import { execFile } from "node:child_process";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdir, writeFile, rm, stat, readdir } from "node:fs/promises";
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.BROWSER_MCP_KEY;
const HEADLESS = process.env.HEADLESS !== "0";
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || join(process.cwd(), "screenshots");
// Persistent profile: cookies / localStorage / logins live here and
// survive server restarts, so a login can last for days.
const PROFILE_DIR = process.env.PROFILE_DIR || join(process.cwd(), "browser-profile");
const RECORDING_DIR = process.env.RECORDING_DIR || join(process.cwd(), "recordings");
// Total tools registered in createMcpServer() — keep in sync with the
// tools below (15 original + 11 new + 3 challenge/human-help + 1 light mode + 1 live_url = 31).
const TOTAL_TOOLS = 31;

// Egress proxy: this VM reaches the internet through hatch-egress-proxy
// (HTTPS_PROXY / HTTP_PROXY env). Chromium does not read those vars itself,
// so pass the proxy host to the browser context here. Only the host is
// used — the proxy accepts unauthenticated CONNECT from this VM, and the
// credentials in the env URL are rejected (407), so they are deliberately
// left out. Nothing proxy-related is ever logged or returned by a tool.
function proxyFromEnv() {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    // No credentials: this egress proxy accepts unauthenticated CONNECT
    // from the VM but rejects the credentials in the env URL (407).
    return { server: `${u.protocol}//${u.host}` };
  } catch {
    return undefined;
  }
}
const PROXY = proxyFromEnv();

// Local CONNECT relay (only used when an upstream egress proxy is set).
// Chromium's direct CONNECT to this sandbox's egress proxy fails with
// ERR_TUNNEL_CONNECTION_FAILED even though the exact same CONNECT bytes
// sent from Node/curl get HTTP 200 — the proxy appears to reject
// Chromium's own TCP connection (verified with net logs: TCP connects,
// then the proxy CONNECT job fails). Routing Chromium through a tiny
// loopback relay started by this process works reliably, so the relay
// is the proxy path when PROXY is set. On a normal host with no proxy
// env vars, no relay is started and Chromium connects directly.
let relayServer = null;
let relayPort = null;

function startRelay() {
  return new Promise((resolve, reject) => {
    const upstream = new URL(PROXY.server);
    const server = net.createServer((client) => {
      let buf = Buffer.alloc(0);
      let upstreamSock = null;
      let headersDone = false;
      const fail = () => { try { client.destroy(); } catch {} try { if (upstreamSock) upstreamSock.destroy(); } catch {} };
      client.on("error", fail);
      client.on("data", (chunk) => {
        if (headersDone) return; // piping takes over below
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf("\r\n\r\n");
        if (end === -1) {
          if (buf.length > 8192) fail();
          return;
        }
        const headers = buf.slice(0, end + 4);
        const rest = buf.slice(end + 4);
        const isConnect = /^CONNECT\s/i.test(headers.toString("ascii"));
        upstreamSock = net.connect(Number(upstream.port || 3128), upstream.hostname, () => {
          upstreamSock.write(headers);
          if (rest.length) upstreamSock.write(rest);
        });
        upstreamSock.on("error", fail);
        if (isConnect) {
          // Wait for the proxy's 200 before piping, so Chromium sees a
          // clean tunnel like it would from a real proxy.
          let resp = Buffer.alloc(0);
          const onResp = (d) => {
            resp = Buffer.concat([resp, d]);
            const rEnd = resp.indexOf("\r\n\r\n");
            if (rEnd === -1) { if (resp.length > 8192) fail(); return; }
            const ok = /^HTTP\/1\.[01] 200/i.test(resp.toString("ascii"));
            if (!ok) { fail(); return; }
            client.write(resp);
            upstreamSock.off("data", onResp);
            upstreamSock.on("data", (x) => { try { client.write(x); } catch {} });
            client.on("data", (x) => { try { upstreamSock.write(x); } catch {} });
            headersDone = true;
          };
          upstreamSock.on("data", onResp);
        } else {
          upstreamSock.on("data", (x) => { try { client.write(x); } catch {} });
          client.on("data", (x) => { try { upstreamSock.write(x); } catch {} });
          headersDone = true;
        }
        upstreamSock.on("close", () => { try { client.end(); } catch {} });
        client.on("close", () => { try { upstreamSock.end(); } catch {} });
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      relayServer = server;
      relayPort = server.address().port;
      resolve();
    });
  });
}

async function browserProxy() {
  if (!PROXY) return undefined;
  if (!relayServer) await startRelay();
  return { server: `http://127.0.0.1:${relayPort}` };
}

if (!API_KEY) {
  console.error("ERROR: BROWSER_MCP_KEY is not set. Refusing to start without an agent key.");
  console.error("Run: BROWSER_MCP_KEY=<your-key> npm start");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Auth: one key per user. BROWSER_MCP_KEYS="alice=<key1>,bob=<key2>" gives
// each user their own id; the legacy single BROWSER_MCP_KEY maps to the
// user id "default". The key is never logged and never hard-coded.
// A user's id is carried per HTTP request via AsyncLocalStorage, so tool
// calls always act on the calling user's own browser/profile.
// ---------------------------------------------------------------------------
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage();
function getUserId() {
  return als.getStore()?.userId || "default";
}
// The calling user's own key and this server's public base URL, carried
// per request so the live_url tool can hand the user their own private
// takeover link. Never logged.
function getApiKey() {
  return als.getStore()?.apiKey || null;
}
function getBearerToken() {
  return als.getStore()?.bearerToken || null;
}
function getBaseUrl() {
  return als.getStore()?.baseUrl || null;
}

function parseUserKeys() {
  const map = new Map();
  const multi = process.env.BROWSER_MCP_KEYS;
  if (multi) {
    for (const pair of multi.split(",")) {
      const eq = pair.indexOf("=");
      if (eq > 0) map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  if (API_KEY) map.set("default", API_KEY);
  return map;
}
const USER_KEYS = parseUserKeys();

function userIdFromKey(key) {
  for (const [userId, k] of USER_KEYS) if (k && k === key) return userId;
  return null;
}

// User ids become directory names — allow only safe characters.
function safeUserId(userId) {
  const s = String(userId).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return s || "default";
}

// ---------------------------------------------------------------------------
// Browser state: PER USER. Each user gets their own persistent browser
// profile directory (cookies / localStorage / logins), their own browser
// context and page, and their own recordings. No browser, cookies, or
// storage state is ever shared between users, and one user's data can be
// wiped without touching any other user's. Google credentials are never
// stored in this project — a login lives only inside that user's own
// isolated browser profile directory.
// ---------------------------------------------------------------------------
const users = new Map(); // userId -> { context, page, recording, startedAt, lastActivity, profileDir }

function userState(userId) {
  const id = safeUserId(userId);
  if (!users.has(id)) {
    users.set(id, {
      userId: id,
      context: null,
      page: null,
      recording: null, // { framesDir, prefix, startedAt, frames, cdp, page }
      startedAt: Date.now(),
      lastActivity: Date.now(),
      profileDir: join(PROFILE_DIR, id),
      lightMode: false, // heavy-site mode: block video/audio/fonts, see below
    });
  }
  return users.get(id);
}

function touch(state) { state.lastActivity = Date.now(); }

async function makeContext(state) {
  const proxy = await browserProxy();
  await mkdir(state.profileDir, { recursive: true });
  const launchOpts = {
    headless: HEADLESS,
    viewport: { width: 1280, height: 800 },
    proxy,
    // Behind the sandbox egress proxy, TLS is MITM'd with the proxy's
    // own CA (not trusted in a fresh browser profile). Only then.
    ignoreHTTPSErrors: Boolean(proxy),
    // Heavy sites (video-heavy homepages like Higgsfield) crash a
    // 512 MB container by autoplaying videos and loading fonts.
    // These flags cut memory use without breaking logins/forms.
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--mute-audio", "--disable-extensions", "--disable-background-networking", "--disable-sync"],
  };
  // Only use CHROME_PATH if that executable actually exists. On
  // SnapDeploy the deployer set it to a Chromium revision path that
  // does not exist in the container, which broke every browser launch
  // even though Playwright's bundled Chromium was present. Fall back
  // to Playwright's default lookup in that case.
  const chromePath = process.env.CHROME_PATH;
  if (chromePath && existsSync(chromePath)) launchOpts.executablePath = chromePath;
  // Persistent context: cookies / localStorage / logins are written to
  // this user's profile dir and survive server restarts, so a login can
  // last for days. Each user has their own profile dir (see above).
  return chromium.launchPersistentContext(state.profileDir, launchOpts);
}

async function applyLightMode(page, state) {
  // Heavy-site mode: block video/audio/fonts (the RAM hogs on
  // video-heavy homepages) and stop videos autoplaying. Images,
  // scripts, styles and XHR still load, so logins, forms and
  // verification images keep working. Safe to call on every page.
  try {
    if (page._lightModeApplied) return;
    page._lightModeApplied = true;
    await page.route("**/*", (route) => {
      const t = route.request().resourceType();
      if (t === "media" || t === "font") return route.abort();
      return route.continue();
    });
    await page.addInitScript(() => {
      try {
        Object.defineProperty(HTMLMediaElement.prototype, "autoplay", { get: () => false, set: () => {} });
        document.addEventListener("play", (e) => { try { e.target.pause(); } catch {} }, true);
      } catch {}
    });
  } catch {}
}

async function getPage() {
  const state = userState(getUserId());
  touch(state);
  if (state.page && !state.page.isClosed()) {
    if (state.lightMode) await applyLightMode(state.page, state);
    return state.page;
  }
  if (!state.context) state.context = await makeContext(state);
  state.page = await state.context.newPage();
  if (state.lightMode) await applyLightMode(state.page, state);
  return state.page;
}

async function closeUserBrowser(userId) {
  const state = users.get(safeUserId(userId));
  if (!state) return;
  try { if (state.recording) await stopRecording(state); } catch {}
  try { if (state.page && !state.page.isClosed()) await state.page.close(); } catch {}
  try { if (state.context) await state.context.close(); } catch {}
  state.page = null; state.context = null;
}

async function closeBrowser() {
  // Close only the calling user's browser (legacy name kept for tools).
  await closeUserBrowser(getUserId());
}

async function closeAllBrowsers() {
  for (const id of [...users.keys()]) await closeUserBrowser(id);
}

// Heartbeat: every 60s, check each live user page is still responsive.
// This keeps long sessions alive — the browser/context is never closed
// by an idle timeout (there is none), and a dead page is noticed here
// instead of on the next tool call. It never navigates or clicks.
setInterval(async () => {
  for (const state of users.values()) {
    if (!state.page || state.page.isClosed() || !state.context) continue;
    try { await state.page.evaluate(() => document.title); touch(state); } catch {}
  }
}, 60000).unref();

// ---------------------------------------------------------------------------
// Screen recording: CDP screencast on the user's current page (same page,
// same login — no separate context), frames saved as JPEGs, then ffmpeg
// encodes them into an MP4. ffmpeg must be on PATH (it is in this VM and
// in the Playwright Docker image).
// ---------------------------------------------------------------------------
function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 120000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

async function startRecording(state) {
  if (state.recording) return { already: true, startedAt: state.recording.startedAt };
  const p = await getPage();
  const prefix = `rec-${Date.now()}`;
  const framesDir = join(RECORDING_DIR, prefix);
  await mkdir(framesDir, { recursive: true });
  const cdp = await p.context().newCDPSession(p);
  let frames = 0;
  let stopped = false;
  // CDP screencast only emits frames when the page repaints, so a static
  // page yields ~0 frames. Instead capture a JPEG every 250ms (4 fps) —
  // reliable on any page. The interval stops on stopRecording().
  const timer = setInterval(async () => {
    if (stopped) return;
    try {
      const shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 70 });
      await writeFile(join(framesDir, `f${String(++frames).padStart(6, "0")}.jpg`), Buffer.from(shot.data, "base64"));
    } catch {}
  }, 250);
  state.recording = { framesDir, prefix, startedAt: Date.now(), cdp, page: p, timer, get frames() { return frames; }, markStopped() { stopped = true; } };
  return { startedAt: state.recording.startedAt, framesDir };
}

async function stopRecording(state) {
  const rec = state.recording;
  if (!rec) return { recording: false };
  state.recording = null;
  try { rec.markStopped(); clearInterval(rec.timer); } catch {}
  try { await rec.cdp.detach(); } catch {}
  // Give the last capture a moment to land, then encode with ffmpeg.
  await new Promise((r) => setTimeout(r, 500));
  const outPath = join(RECORDING_DIR, `${rec.prefix}.mp4`);
  const frameCount = rec.frames;
  if (frameCount < 2) {
    await rm(rec.framesDir, { recursive: true, force: true });
    return { recording: false, frames: frameCount, note: "too short to encode (under 2 frames)" };
  }
  // Captures run at 4 fps.
  await execFileAsync("ffmpeg", ["-y", "-v", "error", "-framerate", "4", "-i", join(rec.framesDir, "f%06d.jpg"), "-c:v", "libx264", "-pix_fmt", "yuv420p", outPath]);
  await rm(rec.framesDir, { recursive: true, force: true });
  const info = await stat(outPath);
  return { recording: false, path: outPath, bytes: info.size, frames: frameCount, seconds: Math.round((Date.now() - rec.startedAt) / 1000) };
}

// Resolve a selector: plain CSS, or text= / xpath= prefixes, as Playwright does.
function resolveSelector(selector) {
  return selector;
}

function redact(text) {
  return String(text ?? "").replace(/"password"\s*:\s*"[^"]*"/g, '"password":"***"');
}

function ok(text) {
  return { content: [{ type: "text", text }] };
}

function fail(message) {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

// ---------------------------------------------------------------------------
// MCP server + tools
// ---------------------------------------------------------------------------
// One McpServer instance per client session: the SDK allows a server to
// connect to exactly one transport, so a shared global server breaks the
// second client. Browser state (browser/context/page) stays module-level
// and is shared across sessions.
function createMcpServer() {
  const server = new McpServer({ name: "browser-mcp", version: "1.5.0" });

server.tool(
  "navigate",
  "Go to a URL in the browser, like a human typing it in the address bar. Pass light=true for heavy/video-heavy sites: it blocks video/audio/fonts so the page does not crash a small container. If the page crashes, it retries once on a fresh page.",
  {
    url: z.string().url().describe("Full URL to open, e.g. https://example.com"),
    light: z.boolean().optional().describe("Heavy-site mode: block video/audio/fonts (default false)"),
  },
  async ({ url, light }) => {
    try {
      const state = userState(getUserId());
      if (light) { state.lightMode = true; }
      const p = await getPage();
      try {
        await p.goto(url, { waitUntil: "commit", timeout: 60000 });
      } catch (e) {
        // Heavy page crashed on load — open a fresh page (light mode
        // on, so the videos do not crash it again) and retry once.
        if (/crashed/i.test(e.message)) {
          try { if (!state.page.isClosed()) await state.page.close(); } catch {}
          state.page = null;
          if (!state.lightMode) state.lightMode = true;
          const p2 = await getPage();
          await p2.goto(url, { waitUntil: "commit", timeout: 60000 });
          return ok(JSON.stringify({ url: p2.url(), title: await p2.title(), retried_after_crash: true, light: state.lightMode }));
        }
        throw e;
      }
      return ok(JSON.stringify({ url: p.url(), title: await p.title(), light: state.lightMode }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "click",
  "Click an element, like a human mouse click. Selector is CSS, or text=... / xpath=...",
  { selector: z.string().describe("CSS selector, text=Some text, or xpath=//...") },
  async ({ selector }) => {
    try {
      const p = await getPage();
      await p.click(resolveSelector(selector), { timeout: 15000 });
      return ok(JSON.stringify({ clicked: selector, url: p.url() }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "type",
  "Type text into an input (clears it first, like a human). Optionally press Enter after.",
  {
    selector: z.string().describe("CSS selector of the input"),
    text: z.string().describe("Text to type"),
    submit: z.boolean().optional().describe("Press Enter after typing"),
  },
  async ({ selector, text, submit }) => {
    try {
      const p = await getPage();
      await p.fill(resolveSelector(selector), text, { timeout: 15000 });
      if (submit) await p.keyboard.press("Enter");
      return ok(JSON.stringify({ typed_into: selector, chars: text.length, submitted: !!submit }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "scroll",
  "Scroll the page up or down, like a human scrolling.",
  {
    direction: z.enum(["up", "down"]).default("down"),
    pixels: z.number().int().positive().default(600),
  },
  async ({ direction, pixels }) => {
    try {
      const p = await getPage();
      await p.mouse.wheel(0, direction === "down" ? pixels : -pixels);
      return ok(JSON.stringify({ scrolled: direction, pixels }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "login",
  "Log in to a website: go to the URL, fill username and password, submit. Passwords are never logged or returned. Pass light=true for heavy/video-heavy sites. If the page crashes, it retries once on a fresh page.",
  {
    url: z.string().url(),
    username_selector: z.string(),
    password_selector: z.string(),
    username: z.string(),
    password: z.string(),
    submit_selector: z.string().optional().describe("Button to click to submit; if omitted, presses Enter in the password field"),
    light: z.boolean().optional().describe("Heavy-site mode: block video/audio/fonts (default false)"),
  },
  async ({ url, username_selector, password_selector, username, password, submit_selector, light }) => {
    const attempt = async () => {
      const p = await getPage();
      await p.goto(url, { waitUntil: "commit", timeout: 60000 });
      await p.fill(username_selector, username, { timeout: 15000 });
      await p.fill(password_selector, password, { timeout: 15000 });
      if (submit_selector) await p.click(submit_selector, { timeout: 15000 });
      else await p.keyboard.press("Enter");
      await p.waitForTimeout(1500);
      return { logged_in_attempt: true, url: p.url(), title: await p.title() };
    };
    try {
      const state = userState(getUserId());
      if (light) state.lightMode = true;
      try {
        return ok(JSON.stringify(await attempt()));
      } catch (e) {
        if (/crashed/i.test(e.message)) {
          try { if (!state.page.isClosed()) await state.page.close(); } catch {}
          state.page = null;
          state.lightMode = true;
          const r = await attempt();
          return ok(JSON.stringify({ ...r, retried_after_crash: true }));
        }
        throw e;
      }
    } catch (e) { return fail(redact(e.message)); }
  }
);

server.tool(
  "select",
  "Choose an option in a <select> dropdown, by value or by visible label.",
  {
    selector: z.string().describe("CSS selector of the <select>"),
    value: z.string().optional().describe("Option value"),
    label: z.string().optional().describe("Visible option label"),
  },
  async ({ selector, value, label }) => {
    try {
      const p = await getPage();
      const chosen = await p.selectOption(resolveSelector(selector), value ? { value } : { label }, { timeout: 15000 });
      return ok(JSON.stringify({ selected: chosen }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "screenshot",
  "Take a screenshot of the current page, like a human looking at the screen. Returns the image and saves it to the screenshots folder.",
  { full_page: z.boolean().optional().default(false) },
  async ({ full_page }) => {
    try {
      const p = await getPage();
      await mkdir(SCREENSHOT_DIR, { recursive: true });
      const name = `shot-${Date.now()}.png`;
      const path = join(SCREENSHOT_DIR, name);
      const buffer = await p.screenshot({ path, fullPage: !!full_page, timeout: 60000 });
      return {
        content: [
          { type: "image", data: buffer.toString("base64"), mimeType: "image/png" },
          { type: "text", text: JSON.stringify({ saved: path, url: p.url() }) },
        ],
      };
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "snapshot",
  "Read the page as an accessibility tree (roles, names, buttons, links, inputs) — the reliable way for an agent to see what it can click or type into.",
  {},
  async () => {
    try {
      const p = await getPage();
      let snap = null;
      try {
        snap = await p.accessibility.snapshot();
      } catch {}
      if (!snap) {
        // Fallback: list interactive elements from the DOM.
        snap = await p.evaluate(() => {
          const out = [];
          for (const el of document.querySelectorAll("a, button, input, select, textarea, [role=button]")) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            out.push({
              role: el.tagName.toLowerCase(),
              name: (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "").trim().slice(0, 80),
              type: el.getAttribute("type") || undefined,
            });
          }
          return out.slice(0, 200);
        });
      }
      return ok(JSON.stringify({ url: p.url(), title: await p.title(), tree: snap }, null, 2).slice(0, 20000));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "get_text",
  "Read the visible text of the page, or of one element.",
  { selector: z.string().optional().describe("CSS selector; omit for the whole page body") },
  async ({ selector }) => {
    try {
      const p = await getPage();
      // Heavy pages return from navigate() at commit, before the DOM
      // is populated — wait for it first.
      try { await p.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch {}
      // locator.innerText() times out on heavy pages whose main thread
      // is busy or whose DOM keeps changing (Higgsfield's ticking
      // countdown): read via evaluate instead — it returned the full
      // page text live where innerText timed out.
      let text;
      if (selector && /^(text=|xpath=)/.test(selector)) {
        text = await p.locator(resolveSelector(selector)).innerText({ timeout: 15000 });
      } else {
        text = await p.evaluate((sel) => {
          const el = sel ? document.querySelector(sel) : document.body;
          return el ? (el.innerText || "") : "";
        }, selector || null);
      }
      return ok(text.slice(0, 20000));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "wait",
  "Wait for a number of seconds, or until an element appears.",
  {
    seconds: z.number().positive().optional(),
    selector: z.string().optional().describe("Wait until this element is visible"),
  },
  async ({ seconds, selector }) => {
    try {
      const p = await getPage();
      if (selector) await p.waitForSelector(resolveSelector(selector), { state: "visible", timeout: 30000 });
      else await p.waitForTimeout((seconds || 2) * 1000);
      return ok(JSON.stringify({ waited: selector ? `for ${selector}` : `${seconds || 2}s` }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "press_key",
  "Press a keyboard key, e.g. Enter, Tab, Escape, ArrowDown, Control+A.",
  { key: z.string().describe("Key name, e.g. Enter, Tab, Escape, ArrowDown") },
  async ({ key }) => {
    try {
      const p = await getPage();
      await p.keyboard.press(key);
      return ok(JSON.stringify({ pressed: key }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "hover",
  "Hover the mouse over an element, like a human moving the mouse to it.",
  { selector: z.string().describe("CSS selector, text=..., or xpath=...") },
  async ({ selector }) => {
    try {
      const p = await getPage();
      await p.hover(resolveSelector(selector), { timeout: 15000 });
      return ok(JSON.stringify({ hovered: selector }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "get_url",
  "Get the current page URL and title.",
  {},
  async () => {
    try {
      const p = await getPage();
      return ok(JSON.stringify({ url: p.url(), title: await p.title() }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "new_page",
  "Open a fresh tab/page and make it the current one.",
  { url: z.string().url().optional().describe("URL to open in the new tab") },
  async ({ url }) => {
    try {
      const state = userState(getUserId());
      if (!state.context) await getPage();
      state.page = await state.context.newPage();
      if (state.lightMode) await applyLightMode(state.page, state);
      touch(state);
      if (url) await state.page.goto(url, { waitUntil: "commit", timeout: 60000 });
      return ok(JSON.stringify({ url: state.page.url() }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "start_recording",
  "Start screen-recording the current page as video (CDP screencast, same page and same login). Call stop_recording to finish and get the MP4 file.",
  {},
  async () => {
    try {
      const state = userState(getUserId());
      const r = await startRecording(state);
      if (r.already) return ok(JSON.stringify({ recording: true, already: true, startedAt: r.startedAt }));
      return ok(JSON.stringify({ recording: true, startedAt: r.startedAt }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "stop_recording",
  "Stop the screen recording and save it as an MP4 file. Returns the saved file path.",
  {},
  async () => {
    try {
      const state = userState(getUserId());
      const r = await stopRecording(state);
      return ok(JSON.stringify(r));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "list_elements",
  "List the clickable/typable elements on the current page as a structured list: selector, tag, type, text, placeholder/href. Unlike snapshot (accessibility tree), this is a DOM element list an agent can click/type directly.",
  { limit: z.number().int().positive().max(200).optional().default(100).describe("Max elements to return (default 100)") },
  async ({ limit }) => {
    try {
      const p = await getPage();
      // navigate() returns at commit, before the DOM is populated — wait
      // for the document to load or the element list comes back empty.
      try { await p.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch {}
      await p.waitForTimeout(300);
      const els = await p.evaluate((max) => {
        const out = [];
        const seen = new Set();
        const selFor = (el) => {
          if (el.id) return `#${el.id}`;
          let s = el.tagName.toLowerCase();
          if (el.getAttribute("name")) s += `[name="${el.getAttribute("name")}"]`;
          const parent = el.parentElement;
          if (parent) {
            const sibs = [...parent.children].filter((c) => c.tagName === el.tagName);
            if (sibs.length > 1) s += `:nth-of-type(${sibs.indexOf(el) + 1})`;
          }
          return s;
        };
        for (const el of document.querySelectorAll("a, button, input, select, textarea, [role=button], [onclick]")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          const text = (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim().slice(0, 100);
          const selector = selFor(el);
          const key = `${el.tagName}:${selector}:${text}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            selector,
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute("type") || undefined,
            text,
            placeholder: el.getAttribute("placeholder") || undefined,
            href: el.getAttribute("href") || undefined,
          });
          if (out.length >= max) break;
        }
        return out;
      }, limit);
      return ok(JSON.stringify({ url: p.url(), count: els.length, elements: els }, null, 2).slice(0, 20000));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "web_search",
  "Search the web with no API key (DuckDuckGo HTML, Bing fallback) and return the top results with title, URL and snippet. Runs in a temporary tab in this user's own browser profile; the current page is untouched.",
  {
    query: z.string().describe("Search query"),
    count: z.number().int().positive().max(10).optional().default(5).describe("Max results (default 5)"),
  },
  async ({ query, count }) => {
    const state = userState(getUserId());
    let temp = null;
    try {
      if (!state.context) await getPage();
      // Desktop user-agent: search engines treat the headless-Chrome UA
      // worse (more bot interstitials) behind this sandbox's shared proxy.
      temp = await state.context.newPage({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36" });
      // Bing is the most reliable in a real browser here; DuckDuckGo
      // sometimes answers with an "anomaly" interstitial behind this
      // sandbox's proxy, so try each engine up to 3 times and fall
      // through to the next engine on empty results.
      const engines = [
        { url: `https://www.bing.com/search?q=${encodeURIComponent(query)}`, sel: "li.b_algo h2 a", snippetSel: "li.b_algo p" },
        { url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, sel: ".result-link", snippetSel: ".result-snippet" },
        { url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, sel: ".result__a", snippetSel: ".result__snippet" },
      ];
      let results = [];
      const debug = process.env.BROWSER_MCP_DEBUG === "1";
      for (const eng of engines) {
        for (let attempt = 0; attempt < 3 && !results.length; attempt++) {
          try {
            await temp.goto(eng.url, { waitUntil: "commit", timeout: 30000 });
            try { await temp.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch {}
            await temp.waitForTimeout(1500);
            if (debug) console.error(`[web_search] ${eng.url.split("?")[0]} attempt ${attempt}: url=${temp.url()} title=${(await temp.title().catch(() => "")).slice(0, 80)}`);
            // Results render async on some engines — wait for the first
            // result element before scraping, instead of a fixed sleep.
            try { await temp.waitForSelector(eng.sel, { state: "attached", timeout: 10000 }); } catch {}
            results = await temp.evaluate(({ sel, snippetSel, max }) => {
              const out = [];
              const links = document.querySelectorAll(sel);
              links.forEach((a, i) => {
                if (out.length >= max) return;
                const snip = document.querySelectorAll(snippetSel)[i];
                out.push({ title: (a.innerText || "").trim(), url: a.href, snippet: snip ? (snip.innerText || "").trim().slice(0, 200) : "" });
              });
              return out.filter((r) => r.title && r.url);
            }, { sel: eng.sel, snippetSel: eng.snippetSel, max: count });
            // Bing wraps result links in a bing.com/ck/a redirect with the
            // real URL base64-encoded in the `u` param — unwrap it, but
            // only if the decoded value is actually a URL (Bing sometimes
            // encrypts it instead, in which case keep the redirect link,
            // which still lands on the right page when clicked).
            results = results.map((r) => {
              try {
                const u = new URL(r.url);
                if (u.hostname.endsWith("bing.com") && u.pathname.startsWith("/ck/a") && u.searchParams.get("u")) {
                  const decoded = Buffer.from(u.searchParams.get("u"), "base64").toString("utf8");
                  if (/^https?:\/\//.test(decoded)) return { ...r, url: decoded };
                }
              } catch {}
              return r;
            });
          } catch {}
        }
        if (results.length) break;
      }
      return ok(JSON.stringify({ query, count: results.length, results }, null, 2).slice(0, 20000));
    } catch (e) { return fail(e.message); }
    finally { try { if (temp && !temp.isClosed()) await temp.close(); } catch {} }
  }
);

server.tool(
  "session_status",
  "Check this user's browser session: profile dir, whether a login/session is saved, cookies count, current URL, uptime, and whether recording is on. Never returns passwords or secrets.",
  {},
  async () => {
    try {
      const state = userState(getUserId());
      let profileExists = false;
      try { await stat(state.profileDir); profileExists = true; } catch {}
      let cookies = 0;
      try { if (state.context) cookies = (await state.context.cookies()).length; } catch {}
      return ok(JSON.stringify({
        user_id: state.userId,
        profile_dir: state.profileDir,
        profile_exists: profileExists,
        cookies_saved: cookies,
        session_saved: profileExists,
        url: state.page && !state.page.isClosed() ? state.page.url() : null,
        uptime_seconds: Math.round((Date.now() - state.startedAt) / 1000),
        seconds_since_activity: Math.round((Date.now() - state.lastActivity) / 1000),
        recording: !!state.recording,
      }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "clear_session",
  "Wipe THIS user's saved login data (their own browser profile dir: cookies, localStorage, logins). Only runs with confirm=true. Never touches other users' profiles.",
  { confirm: z.boolean().describe("Must be true — wipes this user's saved logins") },
  async ({ confirm }) => {
    if (!confirm) return fail("clear_session needs confirm=true — this wipes the user's saved logins");
    try {
      const state = userState(getUserId());
      await closeUserBrowser(state.userId);
      await rm(state.profileDir, { recursive: true, force: true });
      users.delete(state.userId);
      return ok(JSON.stringify({ cleared: true, user_id: state.userId }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "get_login_otp",
  "Mail-assisted login: get the latest one-time code / verification code from the USER'S OWN Gmail for the site they are logging into. Two modes: (a) if this server runs on a machine with the Gmail connector CLI (hatch_gws_cli) it reads the user's own inbox itself; (b) otherwise the calling agent fetches the code from Gmail via its own connector and passes it in as otp. Only ever the user's own mail, only for a login they started. The code is returned to the calling agent and never logged.",
  {
    site: z.string().describe("Site/service the code is for, e.g. google, github, instagram"),
    otp: z.string().optional().describe("Code the agent already fetched from the user's Gmail (mode b)"),
  },
  async ({ site, otp }) => {
    if (otp) {
      if (!/^\d{4,8}$/.test(otp.trim())) return fail("otp must be a 4-8 digit code");
      return ok(JSON.stringify({ site, code: otp.trim(), source: "agent-supplied from user's Gmail" }));
    }
    // Mode (a): try the Gmail connector CLI on this machine.
    // Triage shows subject + snippet only, and the code is often only in
    // the body, so: search, then read the newest candidate's full body
    // and extract the first 4-8 digit code from subject/snippet/body.
    // Note: when nothing matches, the CLI prints "No messages found..."
    // to stderr and exits 0 with EMPTY stdout — that is a clean "no OTP"
    // result, not a CLI failure.
    try {
      const out = await execFileAsync("/opt/hatch/bin/hatch_gws_cli", [
        "gmail", "+triage", "--query",
        `${site} (OTP OR code OR verification) newer_than:15m`,
        "--max", "5", "--format", "json",
      ], { timeout: 30000 });
      if (!out || !out.trim()) return fail(`no OTP email found for "${site}" in the last 15 minutes in the user's Gmail`);
      const parsed = JSON.parse(out);
      const messages = parsed.messages || parsed.results || (Array.isArray(parsed) ? parsed : []);
      if (!messages.length) return fail(`no OTP email found for "${site}" in the last 15 minutes in the user's Gmail`);
      const first = messages[0];
      let body = `${first.subject || ""} ${first.snippet || ""}`;
      let m = body.match(/\b(\d{4,8})\b/);
      if (!m && first.id) {
        // Code not in subject/snippet — read the full message body.
        try {
          const readOut = await execFileAsync("/opt/hatch/bin/hatch_gws_cli", [
            "gmail", "+read", "--id", first.id, "--format", "json",
          ], { timeout: 30000 });
          const readParsed = JSON.parse(readOut);
          const msg = Array.isArray(readParsed) ? readParsed[0] : (readParsed.messages ? readParsed.messages[0] : readParsed);
          body += ` ${msg.body_text || msg.body || msg.snippet || ""}`;
          m = body.match(/\b(\d{4,8})\b/);
        } catch {}
      }
      if (!m) return fail(`found an email for "${site}" but no numeric code in it`);
      return ok(JSON.stringify({ site, code: m[1], source: "user Gmail via hatch_gws_cli", from: first.from || undefined, subject: first.subject || undefined }));
    } catch (e) {
      if (/no messages found/i.test(e.message)) return fail(`no OTP email found for "${site}" in the last 15 minutes in the user's Gmail`);
      return fail(`Gmail CLI not available on this host (${e.message.slice(0, 120)}). The calling agent should read the code from the user's Gmail via its own Gmail connector and call get_login_otp again with {site, otp}.`);
    }
  }
);

server.tool(
  "keep_alive",
  "Heartbeat: check the browser session is alive, touch it so it stays warm, and reopen the last page if it died. Call this every few minutes to keep a long session on a website.",
  {},
  async () => {
    try {
      const state = userState(getUserId());
      const p = await getPage();
      const title = await p.title().catch(() => "");
      touch(state);
      return ok(JSON.stringify({ alive: true, user_id: state.userId, url: p.url(), title, uptime_seconds: Math.round((Date.now() - state.startedAt) / 1000) }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "stay",
  "Stay on the current website for a long time (long session): waits the given minutes in short chunks, checking the page is still alive each chunk, so the session is not closed by idle timeouts. Max 60 minutes per call — call again to stay longer.",
  { minutes: z.number().positive().max(60).describe("Minutes to stay on the site (max 60)") },
  async ({ minutes }) => {
    try {
      const state = userState(getUserId());
      const p = await getPage();
      const totalMs = minutes * 60000;
      const start = Date.now();
      while (Date.now() - start < totalMs) {
        await p.waitForTimeout(Math.min(10000, totalMs - (Date.now() - start)));
        try { await p.evaluate(() => document.title); touch(state); }
        catch { await getPage(); }
      }
      return ok(JSON.stringify({ stayed_minutes: minutes, url: p.url(), alive: true }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "user_sessions",
  "List the browser sessions/profiles on this server by user id (no keys, no secrets): which users have a saved profile, their current URL and whether they are recording. Use this to confirm users are isolated.",
  {},
  async () => {
    try {
      const list = [];
      for (const state of users.values()) {
        list.push({
          user_id: state.userId,
          profile_dir: state.profileDir,
          url: state.page && !state.page.isClosed() ? state.page.url() : null,
          recording: !!state.recording,
          seconds_since_activity: Math.round((Date.now() - state.lastActivity) / 1000),
        });
      }
      // Also list profile dirs on disk for users not currently loaded.
      // Only directories count — files like oauth-store.json are not users.
      try {
        const dirs = await readdir(PROFILE_DIR);
        for (const d of dirs) {
          if (list.some((u) => u.user_id === d)) continue;
          try {
            if (!(await stat(join(PROFILE_DIR, d))).isDirectory()) continue;
          } catch { continue; }
          list.push({ user_id: d, profile_dir: join(PROFILE_DIR, d), url: null, recording: false, on_disk_only: true });
        }
      } catch {}
      return ok(JSON.stringify({ users: list, note: "Each user has a separate profile dir and browser context; no cookies or storage is shared." }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "live_url",
  "Get YOUR OWN private link to see and drive your own browser live on your phone (takeover page). Give this link to the human owner so they can sign in themselves — e.g. sign in to Google once in this browser. The login is then saved in their private profile, so the agent can use 'Sign in with Google' on websites afterwards without the password. Only the holder of this key can open the link; never share it.",
  {},
  async () => {
    try {
      const key = getApiKey();
      const bearer = getBearerToken();
      const base = getBaseUrl();
      if (!base || (!key && !bearer)) return fail("live_url needs the server's public URL: set PUBLIC_URL, or call through the hosted endpoint.");
      const link = bearer
        ? base + "/live?token=" + encodeURIComponent(bearer)
        : base + "/live?key=" + encodeURIComponent(key);
      return ok(JSON.stringify({
        live_url: link,
        how_to_use: "Open the link on your phone. You see your own browser live: tap to click, type with the keyboard box, use the address bar to go to a site. Sign in to Google there yourself — your password never goes through chat, and the login stays saved in your private profile.",
      }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "wipe_user",
  "Wipe ONE user's saved data (their browser profile dir: cookies, localStorage, logins) without touching any other user. Only runs with confirm=true and an explicit user_id. The server operator can also delete a profile dir by hand.",
  {
    user_id: z.string().describe("User id whose data to wipe"),
    confirm: z.boolean().describe("Must be true"),
  },
  async ({ user_id, confirm }) => {
    if (!confirm) return fail("wipe_user needs confirm=true");
    try {
      const id = safeUserId(user_id);
      await closeUserBrowser(id);
      await rm(join(PROFILE_DIR, id), { recursive: true, force: true });
      users.delete(id);
      return ok(JSON.stringify({ wiped: true, user_id: id }));
    } catch (e) { return fail(e.message); }
  }
);

// --- Human-help for verification challenges ---
// Some sites show a human-verification check (a "verify you are
// human" box, a Cloudflare check, an OTP/2FA code, a phone approval).
// This server never answers one of those itself: there is no
// answering service here, nothing is guessed, and no paid service
// is configured. The honest flow is human-in-the-loop: the agent
// detects the check, shows the user a screenshot, the HUMAN answers
// it once in this same browser (via the agent's screenshot/click/
// type tools, or by taking over), then the agent waits until the
// check is gone and carries on. These three tools are that flow:
// detect, ask for human help, wait for the check to clear.
// Detection uses generic signals only (verification wording, a
// human-check box, a Cloudflare check frame, a one-time-code input)
// and never names any provider.
async function detectChallenge(p) {
  return await p.evaluate(() => {
    const text = document.body ? (document.body.innerText || "") : "";
    const lower = text.toLowerCase();
    const frames = [...document.querySelectorAll("iframe")].map((f) => f.src || "").filter(Boolean);
    const hasTurnstile = frames.some((s) => s.includes("challenges.cloudflare") || s.includes("turnstile")) || !!document.querySelector(".cf-turnstile, [data-sitekey]");
    const hasCloudflare = /attention required|verify you are human|checking your browser|cloudflare/i.test(text);
    const hasHumanCheck = /i'm not a robot|i am not a robot|verify you('| a)re human|select all images|complete the challenge/i.test(lower) || !!document.querySelector('iframe[title*="verification" i], iframe[title*="human" i]');
    const hasOtpInput = !!document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="verification" i]');
    const hasCodeText = /enter (the )?(verification|one-time|6-digit) code|verification code|two-factor|two factor|2fa|approve (on|in) your|check your phone|enter code/i.test(text);
    const types = [];
    if (hasHumanCheck) types.push("human_check");
    if (hasTurnstile) types.push("turnstile");
    if (hasCloudflare) types.push("cloudflare_challenge");
    if (hasOtpInput || hasCodeText) types.push("otp_or_2fa");
    if (/approve/i.test(text) && /phone|device/i.test(text)) types.push("phone_approval");
    return {
      challenge_present: types.length > 0,
      types,
      details: { human_check: hasHumanCheck, turnstile: hasTurnstile, cloudflare: hasCloudflare, otp_input: hasOtpInput, verify_text: hasHumanCheck },
      page_text_snippet: text.slice(0, 500),
    };
  });
}

server.tool(
  "set_light_mode",
  "Turn heavy-site mode on or off for this user. ON: blocks video/audio/fonts and stops autoplay, so heavy sites (video-heavy homepages, Higgsfield, etc.) load and log in without crashing a small 512 MB container. Logins, forms and verification images still work. Applies to the current page and all future pages until turned off.",
  { enabled: z.boolean().describe("true = heavy-site mode on, false = off") },
  async ({ enabled }) => {
    try {
      const state = userState(getUserId());
      state.lightMode = !!enabled;
      const p = await getPage();
      if (enabled) await applyLightMode(p, state);
      return ok(JSON.stringify({ light_mode: state.lightMode, url: p.url() }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "check_challenge",
  "Check if the current page is blocked by a human-verification check, Cloudflare challenge, OTP/2FA code, or phone approval. Returns the challenge type(s) and whether a human needs to answer it. The agent never answers a verification check itself.",
  {},
  async () => {
    try {
      const p = await getPage();
      const c = await detectChallenge(p);
      return ok(JSON.stringify({ url: p.url(), title: await p.title(), ...c, needs_human: c.challenge_present, hint: c.challenge_present ? "A human must solve this in this browser. Call request_human_help to get a screenshot and instructions, then wait_for_challenge_solved." : "No challenge detected — carry on with navigate/click/type." }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "request_human_help",
  "Ask the human owner for help with a verification challenge on the current page. Takes a screenshot, returns it plus the challenge type and instructions for the calling agent to show the user. The agent never answers a verification check itself — the human answers it once in this same browser, then the agent calls wait_for_challenge_solved.",
  { reason: z.string().optional().describe("What the agent was trying to do when it got stuck, e.g. 'Google sign-in'") },
  async ({ reason }) => {
    try {
      const p = await getPage();
      const c = await detectChallenge(p);
      await mkdir(SCREENSHOT_DIR, { recursive: true });
      const name = `challenge-${Date.now()}.png`;
      const path = join(SCREENSHOT_DIR, name);
      const buffer = await p.screenshot({ path, timeout: 60000 });
      return {
        content: [
          { type: "image", data: buffer.toString("base64"), mimeType: "image/png" },
          { type: "text", text: JSON.stringify({ needs_human: true, reason: reason || undefined, url: p.url(), title: await p.title(), challenge: c, screenshot_saved: path, instruction: "Show this screenshot to the human owner and ask them to answer the verification check in this browser — tick the box, enter the code, or approve on their phone. They can do it through you (screenshot/click/type) or by taking over the browser. The agent never answers a verification check itself. When they say it is done, call wait_for_challenge_solved." }) },
        ],
      };
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "wait_for_challenge_solved",
  "Wait until a verification challenge on the current page is gone — poll every 5 seconds while the human answers it. Returns solved=true when no challenge is detected, or solved=false on timeout. Max 300 seconds per call — call again to wait longer.",
  { timeout_seconds: z.number().int().positive().max(300).optional().default(60).describe("Max seconds to wait (default 60, max 300)") },
  async ({ timeout_seconds }) => {
    try {
      const p = await getPage();
      const timeout = (timeout_seconds || 60) * 1000;
      const start = Date.now();
      let last = await detectChallenge(p);
      while (last.challenge_present && Date.now() - start < timeout) {
        await p.waitForTimeout(5000);
        try { last = await detectChallenge(p); } catch { break; }
      }
      return ok(JSON.stringify({ solved: !last.challenge_present, waited_seconds: Math.round((Date.now() - start) / 1000), url: p.url(), challenge_present: last.challenge_present, types: last.types }));
    } catch (e) { return fail(e.message); }
  }
);

server.tool(
  "close",
  "Close the browser and end the session.",
  {},
  async () => {
    await closeBrowser();
    return ok(JSON.stringify({ closed: true }));
  }
);

  return server;
}

// ---------------------------------------------------------------------------
// HTTP layer: Streamable HTTP transport, x-agent-key auth, session handling.
// ---------------------------------------------------------------------------
const app = express();
// CORS so a web app (e.g. Cybron) can call the MCP endpoint from a browser.
// Auth still applies: every /api/mcp call needs the x-agent-key header.
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type, Accept, x-agent-key, Mcp-Session-Id, MCP-Protocol-Version");
  res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});
app.use(express.json({ limit: "10mb" }));

const transports = {};

function publicBaseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  const proto = req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http");
  return proto + "://" + req.headers.host;
}

// ---------------------------------------------------------------------------
// OAuth 2.1 login for MCP clients (Claude Connectors): "Sign in with Google".
//
// Flow: the client pastes the MCP URL into Claude, Claude discovers OAuth
// from the 401 + metadata below, the user signs in with Google once, and
// Claude gets tokens bound to that Google account. Each Google account
// becomes its own MCP user (profile dir = sanitized email), so users are
// fully separate. The classic x-agent-key still works alongside this.
//
// Google is the identity provider: the server needs GOOGLE_OAUTH_CLIENT_ID
// and GOOGLE_OAUTH_CLIENT_SECRET in env (Google Cloud Console, OAuth client
// ID, type "Web application", redirect URI <server>/oauth/google/callback).
// Google endpoint URLs can be overridden for tests via GOOGLE_OAUTH_*_URL.
// Tokens are never logged. Refresh-token records and registered clients are
// persisted to PROFILE_DIR/oauth-store.json (mode 600) so a restart does
// not force everyone to sign in again; auth codes and access tokens live
// in memory only (short-lived).
// ---------------------------------------------------------------------------
const GOOGLE_AUTH_URL = process.env.GOOGLE_OAUTH_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = process.env.GOOGLE_OAUTH_TOKEN_URL || "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = process.env.GOOGLE_OAUTH_USERINFO_URL || "https://openidconnect.googleapis.com/v1/userinfo";
const GOOGLE_SCOPES = "openid email profile";
const OAUTH_STORE_FILE = join(PROFILE_DIR, "oauth-store.json");

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const newToken = (bytes = 32) => b64url(randomBytes(bytes));
const s256 = (verifier) => b64url(createHash("sha256").update(verifier).digest());

// In-memory, short-lived: auth codes and access tokens.
const oauthCodes = new Map(); // code -> {client_id, redirect_uri, code_challenge, code_challenge_method, userId, scope, expiresAt}
const accessTokens = new Map(); // token -> {userId, client_id, scope, expiresAt}
const pendingGoogle = new Map(); // google state -> {client_id, redirect_uri, scope, code_challenge, code_challenge_method, state, createdAt}
// Persisted across restarts: registered OAuth clients, MCP refresh tokens,
// and each user's Google refresh token (for future Google API tools).
let oauthStore = { clients: {}, refreshTokens: {}, googleRefresh: {} };
try {
  const raw = readFileSync(OAUTH_STORE_FILE, "utf8");
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === "object") oauthStore = { clients: parsed.clients || {}, refreshTokens: parsed.refreshTokens || {}, googleRefresh: parsed.googleRefresh || {} };
} catch {}
function saveOauthStore() {
  try {
    mkdirSync(PROFILE_DIR, { recursive: true });
    const tmp = OAUTH_STORE_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(oauthStore), { mode: 0o600 });
    renameSync(tmp, OAUTH_STORE_FILE);
  } catch {}
}
function issueAccessToken(userId, client_id, scope) {
  const token = "mcp_" + newToken();
  accessTokens.set(token, { userId, client_id, scope, expiresAt: Date.now() + 3600_000 });
  return token;
}
function issueRefreshToken(userId, client_id, scope) {
  const token = "mcpref_" + newToken();
  oauthStore.refreshTokens[token] = { userId, client_id, scope, createdAt: Date.now() };
  saveOauthStore();
  return token;
}

// Resolve who is calling: a valid Bearer access token (Google login),
// an x-agent-key / ?key=, or ?token=<access token> (for the /live page).
function resolveAuth(req) {
  const h = req.header("authorization") || "";
  if (h.startsWith("Bearer ")) {
    const rec = accessTokens.get(h.slice(7).trim());
    if (rec && rec.expiresAt > Date.now()) return { userId: rec.userId, bearerToken: h.slice(7).trim() };
  }
  const key = req.header("x-agent-key") || req.query.key;
  if (typeof key === "string" && key) {
    const userId = userIdFromKey(key);
    if (userId) return { userId, apiKey: key };
  }
  const qt = req.query.token;
  if (typeof qt === "string" && qt) {
    const rec = accessTokens.get(qt);
    if (rec && rec.expiresAt > Date.now()) return { userId: rec.userId, bearerToken: qt };
  }
  return null;
}

function requireKey(req, res, next) {
  const auth = resolveAuth(req);
  if (!auth) {
    // Tell OAuth clients (Claude) where to log in, per RFC 9728 / MCP spec.
    res.set("WWW-Authenticate", `Bearer resource_metadata="${publicBaseUrl(req)}/.well-known/oauth-protected-resource"`);
    return res.status(401).json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32001, message: "unauthorized: set the x-agent-key header or ?key= in the URL" },
    });
  }
  // Carry the calling user's id through this request so every tool call
  // acts on that user's own isolated browser/profile. The key decides the
  // user for key auth; the Google account decides it for Bearer auth.
  req.userId = auth.userId;
  req.apiKey = auth.apiKey || null;
  req.bearerToken = auth.bearerToken || null;
  req.baseUrl = publicBaseUrl(req);
  next();
}

// OAuth discovery + endpoints (public; the authorize/token calls carry
// their own checks). Mounted before the MCP routes below.
function oauthMeta(req) {
  const base = publicBaseUrl(req);
  return {
    issuer: base,
    authorization_endpoint: base + "/oauth/authorize",
    token_endpoint: base + "/oauth/token",
    registration_endpoint: base + "/oauth/register",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256", "plain"],
    scopes_supported: GOOGLE_SCOPES.split(" "),
  };
}
app.get("/.well-known/oauth-protected-resource", (req, res) => {
  const base = publicBaseUrl(req);
  res.json({ resource: base + "/api/mcp", authorization_servers: [base], bearer_methods_supported: ["header"] });
});
app.get("/.well-known/oauth-authorization-server", (req, res) => res.json(oauthMeta(req)));

app.post("/oauth/register", (req, res) => {
  const redirect_uris = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris.filter((u) => typeof u === "string") : [];
  const client_id = "mcpcli_" + newToken(16);
  oauthStore.clients[client_id] = { redirect_uris, client_name: req.body?.client_name || null, createdAt: Date.now() };
  saveOauthStore();
  res.status(201).json({
    client_id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
});

app.get("/oauth/authorize", (req, res) => {
  const { response_type, client_id, redirect_uri, scope, state, code_challenge, code_challenge_method } = req.query;
  const client = oauthStore.clients[client_id];
  if (response_type !== "code" || !client) {
    return res.status(400).send("OAuth: unknown client or bad response_type. Re-add the connector in Claude so it registers again.");
  }
  if (redirect_uri && client.redirect_uris.length && !client.redirect_uris.includes(redirect_uri)) {
    return res.status(400).send("OAuth: redirect_uri does not match the registered one.");
  }
  if (!process.env.GOOGLE_OAUTH_CLIENT_ID || !process.env.GOOGLE_OAUTH_CLIENT_SECRET) {
    return res.status(500).send("Google sign-in is not set up on this server yet: the operator must set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET (Google Cloud Console, OAuth client ID, web application) and restart.");
  }
  const googleState = newToken(16);
  pendingGoogle.set(googleState, {
    client_id, redirect_uri, scope: typeof scope === "string" ? scope : GOOGLE_SCOPES,
    code_challenge, code_challenge_method: code_challenge_method || "plain",
    state: typeof state === "string" ? state : null, createdAt: Date.now(),
  });
  const base = publicBaseUrl(req);
  const authUrl = GOOGLE_AUTH_URL + "?" + new URLSearchParams({
    client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    redirect_uri: base + "/oauth/google/callback",
    response_type: "code",
    scope: GOOGLE_SCOPES,
    access_type: "offline",
    prompt: "select_account",
    state: googleState,
  }).toString();
  res.type("html").send("<!DOCTYPE html><html><head><meta charset='utf-8'>"
    + "<meta name='viewport' content='width=device-width, initial-scale=1'>"
    + "<title>Sign in with Google</title><style>"
    + "body{margin:0;background:#0b0f14;color:#e8eef4;font-family:sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px}"
    + ".card{max-width:420px;text-align:center} h1{font-size:20px} p{color:#9fb0c0;font-size:14px;line-height:1.5}"
    + "a{display:inline-block;background:#fff;color:#111;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600;margin-top:10px}"
    + "</style></head><body><div class='card'><h1>Sign in to Browser MCP</h1>"
    + "<p>Sign in with your Google account to connect this MCP server. Each Google account gets its own private browser and logins — nothing is shared with other users.</p>"
    + "<a href='" + authUrl.replace(/'/g, "%27") + "'>Sign in with Google</a>"
    + "<p>Your Google password stays with Google. This server only receives your email address and a login token.</p>"
    + "</div></body></html>");
});

app.get("/oauth/google/callback", async (req, res) => {
  const { code, state, error } = req.query;
  const pending = pendingGoogle.get(state);
  if (error) {
    if (pending) {
      pendingGoogle.delete(state);
      return res.redirect(pending.redirect_uri + (pending.redirect_uri.includes("?") ? "&" : "?") + new URLSearchParams({ error: "access_denied", state: pending.state || "" }).toString());
    }
    return res.status(400).send("Google sign-in failed: " + error);
  }
  if (!pending || !code) return res.status(400).send("Google sign-in failed: unknown or expired login attempt. Start again from Claude.");
  pendingGoogle.delete(state);
  try {
    const base = publicBaseUrl(req);
    const tokRes = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: String(code),
        client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
        client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
        redirect_uri: base + "/oauth/google/callback",
        grant_type: "authorization_code",
      }).toString(),
    });
    const tok = await tokRes.json();
    if (!tokRes.ok || !tok.access_token) throw new Error("Google rejected the code: " + (tok.error_description || tok.error || tokRes.status));
    const meRes = await fetch(GOOGLE_USERINFO_URL, { headers: { Authorization: "Bearer " + tok.access_token } });
    const me = await meRes.json();
    if (!meRes.ok || !me.email) throw new Error("Google did not return an email address.");
    const userId = safeUserId(me.email);
    if (tok.refresh_token) {
      oauthStore.googleRefresh[userId] = { refresh_token: tok.refresh_token, scope: tok.scope || GOOGLE_SCOPES, email: me.email, updatedAt: Date.now() };
      saveOauthStore();
    }
    const mcpCode = "mcpcode_" + newToken();
    oauthCodes.set(mcpCode, {
      client_id: pending.client_id, redirect_uri: pending.redirect_uri,
      code_challenge: pending.code_challenge, code_challenge_method: pending.code_challenge_method,
      userId, scope: pending.scope, expiresAt: Date.now() + 600_000,
    });
    const q = new URLSearchParams({ code: mcpCode });
    if (pending.state) q.set("state", pending.state);
    res.redirect(pending.redirect_uri + (pending.redirect_uri.includes("?") ? "&" : "?") + q.toString());
  } catch (e) {
    res.status(500).send("Google sign-in failed: " + e.message + " Start again from Claude.");
  }
});

app.post("/oauth/token", (req, res) => {
  const grant = req.body?.grant_type;
  const fail = (code, desc) => res.status(400).json({ error: code, error_description: desc });
  if (grant === "authorization_code") {
    const { code, code_verifier, client_id, redirect_uri } = req.body || {};
    const rec = oauthCodes.get(code);
    if (!rec || rec.expiresAt < Date.now()) return fail("invalid_grant", "Code expired or unknown. Sign in again.");
    if (rec.client_id !== client_id) return fail("invalid_client", "Unknown client.");
    if (rec.redirect_uri !== redirect_uri) return fail("invalid_grant", "redirect_uri mismatch.");
    if (rec.code_challenge) {
      const ok = rec.code_challenge_method === "S256"
        ? code_verifier && s256(code_verifier) === rec.code_challenge
        : code_verifier === rec.code_challenge;
      if (!ok) return fail("invalid_grant", "PKCE code_verifier does not match.");
    }
    oauthCodes.delete(code);
    const access_token = issueAccessToken(rec.userId, client_id, rec.scope);
    const refresh_token = issueRefreshToken(rec.userId, client_id, rec.scope);
    return res.json({ access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope: rec.scope });
  }
  if (grant === "refresh_token") {
    const { refresh_token, client_id } = req.body || {};
    const rec = oauthStore.refreshTokens[refresh_token];
    if (!rec) return fail("invalid_grant", "Unknown refresh token. Sign in again.");
    if (client_id && rec.client_id !== client_id) return fail("invalid_client", "Unknown client.");
    const access_token = issueAccessToken(rec.userId, rec.client_id, rec.scope);
    return res.json({ access_token, token_type: "Bearer", expires_in: 3600, scope: rec.scope });
  }
  return fail("unsupported_grant_type", "Only authorization_code and refresh_token are supported.");
});

app.post("/api/mcp", requireKey, async (req, res) => {
  await als.run({ userId: req.userId, apiKey: req.apiKey, bearerToken: req.bearerToken, baseUrl: req.baseUrl }, async () => {
  const sessionId = req.headers["mcp-session-id"];
  let transport;
  if (sessionId && transports[sessionId]) {
    transport = transports[sessionId];
  } else if (!sessionId && req.body?.method === "initialize") {
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { transports[id] = transport; },
    });
    transport.onclose = () => {
      if (transport.sessionId) delete transports[transport.sessionId];
    };
    await createMcpServer().connect(transport);
  } else {
    return res.status(400).json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Bad Request: No valid session ID provided" },
    });
  }
  await transport.handleRequest(req, res, req.body);
  });
});

app.get("/api/mcp", requireKey, async (req, res) => {
  await als.run({ userId: req.userId, apiKey: req.apiKey, bearerToken: req.bearerToken, baseUrl: req.baseUrl }, async () => {
  const sessionId = req.headers["mcp-session-id"];
  const transport = sessionId ? transports[sessionId] : null;
  if (!transport) return res.status(400).send("No valid session ID provided");
  await transport.handleRequest(req, res);
  });
});

app.delete("/api/mcp", requireKey, async (req, res) => {
  await als.run({ userId: req.userId, apiKey: req.apiKey, bearerToken: req.bearerToken, baseUrl: req.baseUrl }, async () => {
  const sessionId = req.headers["mcp-session-id"];
  const transport = sessionId ? transports[sessionId] : null;
  if (!transport) return res.status(400).send("No valid session ID provided");
  await transport.handleRequest(req, res);
  });
});

// ---------------------------------------------------------------------------
// /live — take over your own browser from your phone.
// A private page (same key gate as the MCP) that shows the calling user's
// own browser live and lets them drive it: tap to click, type, go to a
// URL. Built so a human can sign in to Google THEMSELVES — the password
// never goes through chat or any agent — and the login then stays saved
// in their own private profile, so the agent can use "Sign in with
// Google" on websites afterwards. Each key sees only its own browser.
// ---------------------------------------------------------------------------
const LIVE_PAGE = "<!DOCTYPE html><html><head><meta charset='utf-8'>"
  + "<meta name='viewport' content='width=device-width, initial-scale=1'>"
  + "<title>Your browser — sign in here</title><style>"
  + "body{margin:0;background:#0b0f14;color:#e8eef4;font-family:sans-serif;padding:10px}"
  + "h1{font-size:17px;margin:4px 0 2px} p{font-size:13px;color:#9fb0c0;margin:4px 0 10px}"
  + "#shot{width:100%;border:1px solid #26303c;border-radius:8px;display:block;background:#111}"
  + "#url{font-size:12px;color:#7dd3fc;word-break:break-all;margin:6px 0}"
  + ".row{display:flex;gap:6px;margin:8px 0} input{flex:1;padding:10px;border-radius:8px;border:1px solid #26303c;background:#131a22;color:#fff;font-size:15px}"
  + "button{padding:10px 14px;border-radius:8px;border:0;background:#2563eb;color:#fff;font-size:15px}"
  + "button.alt{background:#1f2937} .hint{font-size:12px;color:#8a9aa8}"
  + "</style></head><body>"
  + "<h1>Your browser — sign in here</h1>"
  + "<p>This is YOUR browser running on the server. Tap the screen to click, type below, or go to a site. Sign in to Google here yourself — your login stays saved in your private profile, and only your key can open this page.</p>"
  + "<img id='shot' alt='browser screen'>"
  + "<div id='url'>…</div>"
  + "<div class='row'><input id='addr' placeholder='Go to a website… e.g. https://accounts.google.com'><button onclick='go()'>Go</button></div>"
  + "<div class='row'><input id='txt' placeholder='Type text here…'><button onclick='typeText()'>Type</button><button class='alt' onclick='pressKey(\"Enter\")'>Enter</button></div>"
  + "<div class='row'><button class='alt' onclick='pressKey(\"Tab\")'>Tab</button><button class='alt' onclick='scrollBy(-500)'>Scroll up</button><button class='alt' onclick='scrollBy(500)'>Scroll down</button><button class='alt' onclick='refresh()'>Refresh</button></div>"
  + "<div class='hint'>Tip: tap a field on the screen first, then type. After signing in to Google, close this page — the agent can now use your Google login on websites.</div>"
  + "<script>"
  + "var q = location.search || '';"
  + "function api(path, body) { return fetch(path + q, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); }"
  + "function refresh() { var img = document.getElementById('shot'); img.src = '/live/shot' + q + (q ? '&t=' : '?t=') + Date.now();"
  + "  api('/live/state').then(function(r){ return r.json(); }).then(function(s){ document.getElementById('url').textContent = s.url || ''; }).catch(function(){}); }"
  + "document.getElementById('shot').addEventListener('click', function(e) { var r = e.target.getBoundingClientRect(); var x = Math.round((e.clientX - r.left) * 1280 / r.width); var y = Math.round((e.clientY - r.top) * 800 / r.height); api('/live/click', { x: x, y: y }).then(function(){ setTimeout(refresh, 400); }); });"
  + "function go() { var u = document.getElementById('addr').value.trim(); if (u) api('/live/navigate', { url: u }).then(function(){ setTimeout(refresh, 1200); }); }"
  + "function typeText() { var t = document.getElementById('txt').value; if (t) api('/live/type', { text: t }).then(function(){ document.getElementById('txt').value = ''; setTimeout(refresh, 400); }); }"
  + "function pressKey(k) { api('/live/key', { key: k }).then(function(){ setTimeout(refresh, 400); }); }"
  + "function scrollBy(d) { api('/live/scroll', { deltaY: d }).then(function(){ setTimeout(refresh, 400); }); }"
  + "refresh(); setInterval(refresh, 1500);"
  + "</script></body></html>";

function liveStore(req) {
  return { userId: req.userId, apiKey: req.apiKey, bearerToken: req.bearerToken, baseUrl: req.baseUrl };
}

app.get("/live", requireKey, (req, res) => {
  res.type("html").send(LIVE_PAGE);
});

app.get("/live/state", requireKey, async (req, res) => {
  await als.run(liveStore(req), async () => {
    try {
      const p = await getPage();
      res.json({ url: p.url(), title: await p.title(), width: 1280, height: 800 });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
});

app.get("/live/shot", requireKey, async (req, res) => {
  await als.run(liveStore(req), async () => {
    try {
      const p = await getPage();
      const buf = await p.screenshot({ timeout: 30000 });
      res.type("png").send(buf);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
});

app.post("/live/click", requireKey, async (req, res) => {
  await als.run(liveStore(req), async () => {
    try {
      const p = await getPage();
      await p.mouse.click(Number(req.body.x) || 0, Number(req.body.y) || 0, { timeout: 15000 });
      res.json({ clicked: { x: req.body.x, y: req.body.y }, url: p.url() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
});

app.post("/live/type", requireKey, async (req, res) => {
  await als.run(liveStore(req), async () => {
    try {
      const p = await getPage();
      await p.keyboard.type(String(req.body.text || ""), { timeout: 15000 });
      res.json({ typed_chars: String(req.body.text || "").length, url: p.url() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
});

app.post("/live/key", requireKey, async (req, res) => {
  await als.run(liveStore(req), async () => {
    try {
      const p = await getPage();
      await p.keyboard.press(String(req.body.key || "Enter"), { timeout: 15000 });
      res.json({ pressed: req.body.key, url: p.url() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
});

app.post("/live/navigate", requireKey, async (req, res) => {
  await als.run(liveStore(req), async () => {
    try {
      const p = await getPage();
      await p.goto(String(req.body.url), { waitUntil: "commit", timeout: 60000 });
      res.json({ url: p.url(), title: await p.title() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
});

app.post("/live/scroll", requireKey, async (req, res) => {
  await als.run(liveStore(req), async () => {
    try {
      const p = await getPage();
      await p.mouse.wheel(0, Number(req.body.deltaY) || 500);
      res.json({ scrolled: req.body.deltaY, url: p.url() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
});

app.get("/health", (req, res) => res.json({ ok: true, tools: TOTAL_TOOLS }));

const httpServer = app.listen(PORT, () => {
  console.log(`Browser MCP listening on http://localhost:${PORT}/api/mcp`);
  console.log(`Headless: ${HEADLESS}. Auth: x-agent-key required.`);
});

async function shutdown() {
  await closeAllBrowsers();
  httpServer.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
