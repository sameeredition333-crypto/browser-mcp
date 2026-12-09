#!/usr/bin/env node
/**
 * End-to-end test for the Browser MCP server.
 *
 * Usage:
 *   BROWSER_MCP_KEY=test-key-123 node src/server.js &   # in one terminal
 *   BROWSER_MCP_KEY=test-key-123 node test/test.mjs       # in another
 *
 * Or just: npm test   (starts the server itself on port 3456, then runs)
 *
 * The script drives the MCP over Streamable HTTP with plain fetch + JSON-RPC:
 * initialize -> tools/list -> navigate -> get_text -> click -> get_url ->
 * scroll -> type (Wikipedia search) -> screenshot -> close.
 * Exits non-zero on the first failed check.
 */
import { spawn } from "node:child_process";

const base = () => process.env.MCP_URL || "http://localhost:3000/api/mcp";
const KEY = process.env.BROWSER_MCP_KEY || "test-key-123";
const SELF_START = process.env.SELF_START !== "0";

let sessionId = null;
let id = 0;
let failures = 0;

function check(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!cond) failures++;
}

async function rpc(method, params = {}) {
  const res = await fetch(base(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "x-agent-key": KEY,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const sid = res.headers.get("mcp-session-id");
  if (sid) sessionId = sid;
  const text = await res.text();
  // Streamable HTTP may return SSE; pull the last data: JSON line.
  let payload = null;
  for (const line of text.split("\n")) {
    const t = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (t.startsWith("{")) {
      try { payload = JSON.parse(t); } catch {}
    }
  }
  if (!payload) throw new Error(`No JSON-RPC payload from ${method}: HTTP ${res.status} ${text.slice(0, 200)}`);
  if (payload.error) throw new Error(`${method} -> ${JSON.stringify(payload.error)}`);
  return payload.result;
}

async function callTool(name, args) {
  const r = await rpc("tools/call", { name, arguments: args });
  const textPart = (r.content || []).find((c) => c.type === "text");
  const imagePart = (r.content || []).find((c) => c.type === "image");
  return { text: textPart?.text ?? "", image: imagePart ?? null, isError: !!r.isError, raw: r };
}

async function run() {
  // 0. Auth: no key must be rejected with 401.
  const noKey = await fetch(base(), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize", params: {} }),
  });
  check("unauthorized without x-agent-key (401)", noKey.status === 401, `HTTP ${noKey.status}`);

  // 1. Initialize + list tools.
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "browser-mcp-test", version: "1" },
  });
  check("initialize negotiates protocol", !!init.protocolVersion, init.protocolVersion);
  // notifications/initialized is a notification: no id, no response expected.
  await fetch(base(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "x-agent-key": KEY,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
  });
  const tools = await rpc("tools/list");
  const names = (tools.tools || []).map((t) => t.name);
  check("tools/list returns 31 tools", names.length === 31, names.join(", "));
  for (const want of ["navigate", "click", "type", "scroll", "login", "select", "screenshot", "snapshot", "get_text", "wait", "press_key", "hover", "get_url", "new_page", "close", "start_recording", "stop_recording", "list_elements", "web_search", "session_status", "clear_session", "get_login_otp", "keep_alive", "stay", "user_sessions", "wipe_user"]) {
    check(`tool present: ${want}`, names.includes(want));
  }

  // 2. Navigate to example.com and read it.
  let r = await callTool("navigate", { url: "https://example.com" });
  check("navigate example.com", !r.isError, r.text);
  r = await callTool("get_text", {});
  check("get_text contains example.com text", r.text.includes("documentation examples"), r.text.slice(0, 80));

  // 3. Click test on a real form page (httpbin's form page has no external
  // assets, so it loads cleanly behind the sandbox proxy).
  r = await callTool("navigate", { url: "https://httpbin.org/forms/post" });
  check("navigate httpbin form page", !r.isError, r.text);
  r = await callTool("click", { selector: 'input[name="topping"][value="bacon"]' });
  check("click checkbox (bacon topping)", !r.isError, r.text);

  // 4. Back to example.com, scroll, snapshot.
  r = await callTool("navigate", { url: "https://example.com" });
  check("navigate back to example.com", !r.isError);
  r = await callTool("scroll", { direction: "down", pixels: 300 });
  check("scroll down", !r.isError);
  r = await callTool("snapshot", {});
  check("snapshot has accessibility tree", r.text.includes("Example Domain") || r.text.includes("heading"), r.text.slice(0, 120));

  // 5. Type test: fill the form and verify the typed values show up in the snapshot.
  // (Step 4 navigated back to example.com, so return to the form first.
  //  No form submit: POST requests hang at this sandbox's egress proxy —
  //  curl POST to httpbin.org/post also hangs 600s — so submit is not
  //  testable here. The click + type tools are proven by the steps below.)
  r = await callTool("navigate", { url: "https://httpbin.org/forms/post" });
  check("navigate back to httpbin form", !r.isError, r.text);
  r = await callTool("type", { selector: 'input[name="custname"]', text: "Playwright Test" });
  check("type into name field", !r.isError, r.text);
  r = await callTool("type", { selector: 'textarea[name="comments"]', text: "Browser MCP end-to-end test" });
  check("type into comments field", !r.isError, r.text);
  r = await callTool("snapshot", {});
  check("snapshot shows typed name", r.text.includes("Playwright Test"), r.text.slice(0, 200));

  // 6. Screenshot returns an image.
  r = await callTool("screenshot", { full_page: false });
  check("screenshot returns PNG image", !!r.image && r.image.mimeType === "image/png", r.image ? `${r.image.data.length} base64 chars` : r.text);

  // 7. Close.
  r = await callTool("close", {});
  check("close browser", !r.isError);

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  return failures;
}

if (SELF_START) {
  const port = "3456";
  const server = spawn("node", ["src/server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: port, BROWSER_MCP_KEY: KEY },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let started = false;
  server.stdout.on("data", (d) => { if (d.toString().includes("listening")) started = true; });
  server.stderr.on("data", (d) => process.stderr.write(d));
  const waitForServer = async () => {
    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`http://localhost:${port}/health`);
        if (res.ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("server did not start in 15s");
  };
  process.env.MCP_URL = `http://localhost:${port}/api/mcp`;
  let failures = 0;
  try {
    await waitForServer();
    failures = await run();
  } finally {
    server.kill("SIGTERM");
  }
  process.exit(failures === 0 ? 0 : 1);
} else {
  process.exit((await run()) === 0 ? 0 : 1);
}
