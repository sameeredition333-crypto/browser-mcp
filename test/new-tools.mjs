#!/usr/bin/env node
// Tests for the new Browser MCP tools (v1.1.0): screen recording,
// list_elements, web_search, persistent sessions, keep_alive/stay,
// mail-assisted OTP, and per-user isolation.
// Spawns the server on port 3458 with two named users (alice, bob) plus
// the default key, all under a temp profile/recordings dir that is wiped
// at the end. Exits non-zero on the first failed check group (all checks
// run, failures counted).
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = "3458";
const BASE = `http://localhost:${PORT}/api/mcp`;
const DEFAULT_KEY = "newtools-key";
const ALICE_KEY = "alice-key-1";
const BOB_KEY = "bob-key-2";
let failures = 0;

function check(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? " — " + String(detail).slice(0, 200) : ""}`);
  if (!cond) failures++;
}

class Client {
  constructor(key) { this.key = key; this.sessionId = null; this.id = 0; }
  async rpc(method, params = {}, timeoutMs = 60000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(BASE, {
        method: "POST", signal: ctrl.signal,
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-agent-key": this.key, ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}), "MCP-Protocol-Version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      const text = await res.text();
      let payload = null;
      for (const line of text.split("\n")) { const s = line.startsWith("data:") ? line.slice(5).trim() : line.trim(); if (s.startsWith("{")) { try { payload = JSON.parse(s); } catch {} } }
      if (!payload) throw new Error(`no payload HTTP ${res.status}`);
      if (payload.error) throw new Error(JSON.stringify(payload.error));
      return payload.result;
    } finally { clearTimeout(t); }
  }
  async call(name, args = {}, timeoutMs) {
    const r = await this.rpc("tools/call", { name, arguments: args }, timeoutMs);
    const textPart = (r.content || []).find((c) => c.type === "text");
    return { text: textPart?.text ?? "", isError: !!r.isError, raw: r };
  }
  async init() {
    await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "newtools-test", version: "1" } });
  }
}

const tmp = await mkdtemp(join(tmpdir(), "browser-mcp-newtools-"));
const server = spawn("node", ["src/server.js"], {
  cwd: new URL("..", import.meta.url).pathname,
  env: {
    ...process.env, PORT, BROWSER_MCP_KEY: DEFAULT_KEY,
    BROWSER_MCP_KEYS: `alice=${ALICE_KEY},bob=${BOB_KEY}`,
    PROFILE_DIR: join(tmp, "profiles"),
    RECORDING_DIR: join(tmp, "recordings"),
    SCREENSHOT_DIR: join(tmp, "screenshots"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stderr.on("data", (d) => process.stderr.write(d));

try {
  for (let i = 0; i < 30; i++) { try { const r = await fetch(`http://localhost:${PORT}/health`); if (r.ok) break; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  const h = await fetch(`http://localhost:${PORT}/health`).then((r) => r.json());
  check("health reports 30 tools", h.ok === true && h.tools === 30, JSON.stringify(h));

  const me = new Client(DEFAULT_KEY);
  await me.init();
  check("initialize (default user)", true);

  // --- list_elements ---
  let r = await me.call("navigate", { url: "https://example.com" });
  check("navigate example.com", !r.isError, r.text);
  r = await me.call("list_elements", { limit: 50 });
  let els = null;
  try { els = JSON.parse(r.text); } catch {}
  check("list_elements returns elements", !r.isError && els && els.count >= 1, r.text.slice(0, 160));
  check("list_elements has a link element", !!els && els.elements.some((e) => e.tag === "a"), JSON.stringify(els?.elements?.slice(0, 3)));

  // --- web_search ---
  r = await me.call("web_search", { query: "example domain", count: 3 }, 180000);
  let sr = null;
  try { sr = JSON.parse(r.text); } catch {}
  check("web_search returns results", !r.isError && sr && sr.count >= 1 && sr.results[0].title && sr.results[0].url, r.text.slice(0, 200));

  // --- persistent session + keep_alive ---
  r = await me.call("session_status", {});
  let st = null;
  try { st = JSON.parse(r.text); } catch {}
  check("session_status: profile dir exists on disk", !r.isError && st && st.profile_exists === true && st.session_saved === true, r.text.slice(0, 200));
  check("session_status: profile is the default user dir", !!st && st.profile_dir.endsWith("/default"), st?.profile_dir);
  r = await me.call("keep_alive", {});
  check("keep_alive says alive", !r.isError && r.text.includes('"alive":true'), r.text.slice(0, 120));

  // --- screen recording ---
  r = await me.call("start_recording", {});
  check("start_recording starts", !r.isError && r.text.includes('"recording":true'), r.text.slice(0, 120));
  await new Promise((res) => setTimeout(res, 3000));
  r = await me.call("navigate", { url: "https://example.com" });
  await new Promise((res) => setTimeout(res, 2000));
  r = await me.call("stop_recording", {}, 120000);
  let rec = null;
  try { rec = JSON.parse(r.text); } catch {}
  check("stop_recording returns an mp4 path", !r.isError && rec && rec.path && rec.path.endsWith(".mp4") && rec.bytes > 0, r.text.slice(0, 200));
  if (rec?.path) {
    const info = await stat(rec.path).catch(() => null);
    check("recording mp4 file exists on disk", !!info && info.size > 0, rec.path);
  }

  // --- stay (short) ---
  r = await me.call("stay", { minutes: 0.05 }, 30000);
  check("stay 0.05 min keeps session alive", !r.isError && r.text.includes('"alive":true'), r.text.slice(0, 120));

  // --- mail-assisted OTP ---
  r = await me.call("get_login_otp", { site: "testsite", otp: "123456" });
  let otp = null;
  try { otp = JSON.parse(r.text); } catch {}
  check("get_login_otp mode (b): agent-supplied code accepted", !r.isError && otp && otp.code === "123456", r.text.slice(0, 120));
  r = await me.call("get_login_otp", { site: "testsite", otp: "abc" });
  check("get_login_otp rejects non-numeric code", r.isError, r.text.slice(0, 120));
  r = await me.call("get_login_otp", { site: "zzzz-no-such-site-otp" }, 60000);
  check("get_login_otp mode (a): Gmail CLI runs, no fake OTP invented", r.isError && /no OTP email found|Gmail CLI not available/i.test(r.text), r.text.slice(0, 160));

  // --- clear_session guard ---
  r = await me.call("clear_session", { confirm: false });
  check("clear_session without confirm=true is refused", r.isError, r.text.slice(0, 120));

  // --- per-user isolation ---
  const alice = new Client(ALICE_KEY);
  await alice.init();
  r = await alice.call("session_status", {});
  let ast = null;
  try { ast = JSON.parse(r.text); } catch {}
  check("alice session_status: own profile dir", !r.isError && ast && ast.profile_dir.endsWith("/alice"), ast?.profile_dir);
  const bob = new Client(BOB_KEY);
  await bob.init();
  r = await bob.call("session_status", {});
  let bst = null;
  try { bst = JSON.parse(r.text); } catch {}
  check("bob session_status: own profile dir, different from alice", !r.isError && bst && bst.profile_dir.endsWith("/bob") && bst.profile_dir !== ast?.profile_dir, bst?.profile_dir);
  r = await me.call("user_sessions", {});
  let us = null;
  try { us = JSON.parse(r.text); } catch {}
  const ids = (us?.users || []).map((u) => u.user_id);
  check("user_sessions lists all three isolated users", ids.includes("default") && ids.includes("alice") && ids.includes("bob"), ids.join(","));
  check("user_sessions: no profile dir shared between users", new Set((us?.users || []).map((u) => u.profile_dir)).size === (us?.users || []).length, JSON.stringify(us?.users?.map((u) => u.profile_dir)));

  // Wrong key still rejected for a named user.
  const bad = new Client("wrong-key");
  try {
    await bad.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bad", version: "1" } });
    check("wrong key rejected (401)", false, "initialize succeeded with wrong key");
  } catch (e) {
    check("wrong key rejected (401)", /401|unauthorized/i.test(String(e)), String(e).slice(0, 120));
  }

  // --- close ---
  r = await me.call("close", {});
  check("close browser", !r.isError, r.text);
} finally {
  server.kill("SIGTERM");
  await rm(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "\nALL NEW-TOOL CHECKS PASSED" : `\n${failures} NEW-TOOL CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
