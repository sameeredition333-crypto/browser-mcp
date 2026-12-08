#!/usr/bin/env node
// Tests for the challenge / human-help tools (v1.2.0): check_challenge,
// request_human_help, wait_for_challenge_solved.
// Spawns the server on port 3459 under a temp profile dir that is wiped
// at the end. Exits non-zero on any failed check.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = "3459";
const BASE = `http://localhost:${PORT}/api/mcp`;
const KEY = "challenge-key";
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
    await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "challenge-test", version: "1" } });
  }
}

const tmp = await mkdtemp(join(tmpdir(), "browser-mcp-challenge-"));
const server = spawn("node", ["src/server.js"], {
  cwd: new URL("..", import.meta.url).pathname,
  env: { ...process.env, PORT, BROWSER_MCP_KEY: KEY, PROFILE_DIR: join(tmp, "profiles"), SCREENSHOT_DIR: join(tmp, "screenshots") },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stderr.on("data", (d) => process.stderr.write(d));

try {
  for (let i = 0; i < 30; i++) { try { const r = await fetch(`http://localhost:${PORT}/health`); if (r.ok) break; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  const h = await fetch(`http://localhost:${PORT}/health`).then((r) => r.json());
  check("health reports 30 tools", h.ok === true && h.tools === 30, JSON.stringify(h));

  const me = new Client(KEY);
  await me.init();

  let r = await me.call("navigate", { url: "https://example.com" });
  check("navigate example.com", !r.isError, r.text);
  r = await me.call("check_challenge", {});
  let c = null;
  try { c = JSON.parse(r.text); } catch {}
  check("check_challenge: no challenge on example.com", !r.isError && c && c.challenge_present === false && c.needs_human === false, r.text.slice(0, 200));

  const captchaPage = "data:text/html," + encodeURIComponent('<html><body><div class="g-recaptcha" data-sitekey="test"></div><p>Verify you are human</p></body></html>');
  r = await me.call("navigate", { url: captchaPage });
  check("navigate to fake captcha page", !r.isError, r.text);
  r = await me.call("check_challenge", {});
  try { c = JSON.parse(r.text); } catch {}
  check("check_challenge: detects recaptcha", !r.isError && c && c.challenge_present === true && c.types.includes("recaptcha"), r.text.slice(0, 300));

  r = await me.call("request_human_help", { reason: "test sign-in" });
  const hasImage = (r.raw.content || []).some((x) => x.type === "image");
  let hh = null;
  try { hh = JSON.parse((r.raw.content || []).find((x) => x.type === "text")?.text || "{}"); } catch {}
  check("request_human_help: returns screenshot + needs_human", !r.isError && hasImage && hh && hh.needs_human === true, r.text.slice(0, 200));
  check("request_human_help: tells agent not to auto-solve", !!hh && /do not use a paid|must not auto-solve|do not auto-solve/i.test(hh.instruction || ""), hh?.instruction?.slice(0, 160));

  r = await me.call("wait_for_challenge_solved", { timeout_seconds: 5 }, 30000);
  let w = null;
  try { w = JSON.parse(r.text); } catch {}
  check("wait_for_challenge_solved: still blocked while captcha present", !r.isError && w && w.solved === false, r.text.slice(0, 200));

  const otpPage = "data:text/html," + encodeURIComponent('<html><body><p>Enter the verification code</p><input autocomplete="one-time-code"></body></html>');
  r = await me.call("navigate", { url: otpPage });
  r = await me.call("check_challenge", {});
  try { c = JSON.parse(r.text); } catch {}
  check("check_challenge: detects otp_or_2fa", !r.isError && c && c.challenge_present === true && c.types.includes("otp_or_2fa"), r.text.slice(0, 300));

  r = await me.call("navigate", { url: "https://example.com" });
  r = await me.call("wait_for_challenge_solved", { timeout_seconds: 5 }, 30000);
  try { w = JSON.parse(r.text); } catch {}
  check("wait_for_challenge_solved: solved=true on a clean page", !r.isError && w && w.solved === true, r.text.slice(0, 200));

  // --- heavy-site / light mode ---
  r = await me.call("set_light_mode", { enabled: true });
  let lm = null;
  try { lm = JSON.parse(r.text); } catch {}
  check("set_light_mode on", !r.isError && lm && lm.light_mode === true, r.text.slice(0, 120));
  r = await me.call("navigate", { url: "https://example.com", light: true });
  check("navigate with light=true", !r.isError && r.text.includes("example.com"), r.text.slice(0, 160));
  // Real heavy site: Higgsfield crashed repeatedly in normal mode.
  // In light mode (video/audio/fonts blocked) it should load and stay alive.
  r = await me.call("navigate", { url: "https://higgsfield.ai", light: true }, 120000);
  let hv = null;
  try { hv = JSON.parse(r.text); } catch {}
  check("navigate heavy site Higgsfield in light mode", !r.isError && hv && /higgsfield\.ai/.test(hv.url || ""), r.text.slice(0, 200));
  await me.call("wait", { seconds: 5 }, 30000);
  r = await me.call("get_text", {}, 60000);
  check("get_text on heavy site in light mode (page alive)", !r.isError && /higgsfield/i.test(r.text), r.text.slice(0, 200));
  r = await me.call("set_light_mode", { enabled: false });
  try { lm = JSON.parse(r.text); } catch {}
  check("set_light_mode off", !r.isError && lm && lm.light_mode === false, r.text.slice(0, 120));

  r = await me.call("close", {});
  check("close browser", !r.isError, r.text);
} finally {
  server.kill("SIGTERM");
  await rm(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "\nALL CHALLENGE-TOOL CHECKS PASSED" : `\n${failures} CHALLENGE-TOOL CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
