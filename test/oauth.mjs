// OAuth login test (v1.5.0): full "Sign in with Google" flow against a fake
// Google IdP, then Bearer auth on the MCP. No real Google account needed.
import { spawn } from "node:child_process";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";

const PORT = 3105;
const FAKE_PORT = 3106;
const BASE = `http://localhost:${PORT}`;
const FAKE = `http://localhost:${FAKE_PORT}`;
let pass = 0, fail = 0;
function check(name, ok, extra = "") {
  if (ok) { pass++; console.log("PASS ", name, extra ? "— " + String(extra).slice(0, 160) : ""); }
  else { fail++; console.log("FAIL ", name, extra ? "— " + String(extra).slice(0, 300) : ""); }
}
const b64url = (b) => Buffer.from(b).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Fake Google IdP ---
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, FAKE);
  if (u.pathname === "/auth") {
    // Immediately "approve" and send the user back with a code.
    const cb = new URL(u.searchParams.get("redirect_uri"));
    cb.searchParams.set("code", "fake-google-code");
    cb.searchParams.set("state", u.searchParams.get("state"));
    res.writeHead(302, { Location: cb.toString() }); res.end();
  } else if (u.pathname === "/token" && req.method === "POST") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ access_token: "fake-google-access", refresh_token: "fake-google-refresh", expires_in: 3600, token_type: "Bearer", scope: "openid email profile" }));
  } else if (u.pathname === "/userinfo") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ sub: "999", email: "testuser@example.com", name: "Test User" }));
  } else { res.writeHead(404); res.end(); }
});
await new Promise((r) => fake.listen(FAKE_PORT, r));

// --- MCP server under test ---
const env = {
  ...process.env,
  BROWSER_MCP_KEY: "testkey123",
  PROFILE_DIR: "/tmp/bmcp-v150-test",
  PORT: String(PORT),
  PUBLIC_URL: BASE,
  GOOGLE_OAUTH_CLIENT_ID: "fake-google-id",
  GOOGLE_OAUTH_CLIENT_SECRET: "fake-google-secret",
  GOOGLE_OAUTH_AUTH_URL: FAKE + "/auth",
  GOOGLE_OAUTH_TOKEN_URL: FAKE + "/token",
  GOOGLE_OAUTH_USERINFO_URL: FAKE + "/userinfo",
};
const srv = spawn("node", ["src/server.js"], { env, stdio: "ignore" });
async function waitHealth() {
  for (let i = 0; i < 30; i++) {
    try { const r = await fetch(BASE + "/health"); if (r.ok) return true; } catch {}
    await sleep(1000);
  }
  return false;
}
const j = async (r) => { try { return await r.json(); } catch { return null; } };

try {
  check("server starts", await waitHealth());

  // Discovery
  const pr = await j(await fetch(BASE + "/.well-known/oauth-protected-resource"));
  check("protected-resource metadata", pr && pr.authorization_servers && pr.authorization_servers[0] === BASE, JSON.stringify(pr));
  const as = await j(await fetch(BASE + "/.well-known/oauth-authorization-server"));
  check("authorization-server metadata", as && as.authorization_endpoint === BASE + "/oauth/authorize" && as.token_endpoint === BASE + "/oauth/token" && as.registration_endpoint === BASE + "/oauth/register", JSON.stringify(as));

  // No-auth MCP call: 401 + WWW-Authenticate pointing at OAuth discovery
  const noAuth = await fetch(BASE + "/api/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
  const wa = noAuth.headers.get("www-authenticate") || "";
  check("unauthenticated MCP -> 401 with OAuth discovery", noAuth.status === 401 && wa.includes("oauth-protected-resource"), noAuth.status + " " + wa);

  // Dynamic client registration
  const reg = await j(await fetch(BASE + "/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://localhost:9999/cb"], client_name: "claude-test" }) }));
  check("dynamic client registration", reg && reg.client_id && reg.token_endpoint_auth_method === "none", JSON.stringify(reg));
  const clientId = reg.client_id;

  // Authorize with PKCE (S256)
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const authParams = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "http://localhost:9999/cb", scope: "openid email profile", state: "xyz-state", code_challenge: challenge, code_challenge_method: "S256" });
  const authPage = await fetch(BASE + "/oauth/authorize?" + authParams.toString());
  const html = await authPage.text();
  const href = (html.match(/href='([^']+)'/) || [])[1];
  check("authorize page offers Google sign-in", authPage.status === 200 && href && href.startsWith(FAKE + "/auth"), href);

  // Follow the Google link -> fake IdP -> callback -> client redirect with MCP code
  const toCb = await fetch(href, { redirect: "manual" });
  const cbLoc = toCb.headers.get("location");
  const afterCb = await fetch(cbLoc, { redirect: "manual" });
  const clientLoc = afterCb.headers.get("location");
  const locUrl = new URL(clientLoc);
  const mcpCode = locUrl.searchParams.get("code");
  check("Google callback issues MCP code", afterCb.status === 302 && !!mcpCode && locUrl.searchParams.get("state") === "xyz-state", clientLoc);

  // Wrong PKCE verifier is rejected
  const badTok = await j(await fetch(BASE + "/oauth/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code", code: mcpCode, code_verifier: "wrong-verifier", client_id: clientId, redirect_uri: "http://localhost:9999/cb" }) }));
  check("wrong PKCE verifier rejected", badTok && badTok.error === "invalid_grant", JSON.stringify(badTok));

  // Exchange the code for tokens
  const tok = await j(await fetch(BASE + "/oauth/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code", code: mcpCode, code_verifier: verifier, client_id: clientId, redirect_uri: "http://localhost:9999/cb" }) }));
  check("code exchange returns access + refresh tokens", tok && tok.access_token && tok.refresh_token && tok.token_type === "Bearer", JSON.stringify(tok));
  const access = tok.access_token, refresh = tok.refresh_token;

  // Bearer auth on the MCP
  const init = await fetch(BASE + "/api/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + access }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
  const initText = await init.text();
  check("Bearer token authenticates MCP (v1.5.0)", init.status === 200 && initText.includes("1.5.0"), init.status + " " + initText.slice(0, 120));
  const sid = init.headers.get("mcp-session-id");
  const live = await fetch(BASE + "/api/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + access, "Mcp-Session-Id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "live_url", arguments: {} } }) });
  const liveText = await live.text();
  check("Bearer user gets /live?token= link", liveText.includes("/live?token="), liveText.slice(0, 200));

  // The Google user is isolated: create their profile with a navigate,
  // then user_sessions must show their email-based profile (and no stray
  // files like oauth-store.json as users).
  const nav = await fetch(BASE + "/api/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + access, "Mcp-Session-Id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "navigate", arguments: { url: "https://example.com" } } }) });
  await nav.text();
  const sess = await fetch(BASE + "/api/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + access, "Mcp-Session-Id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "user_sessions", arguments: {} } }) });
  const sessText = await sess.text();
  check("OAuth user isolated by Google email", sessText.includes("testuser_example.com") && !sessText.includes("oauth-store.json"), sessText.slice(0, 200));

  // Refresh-token grant
  const tok2 = await j(await fetch(BASE + "/oauth/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }) }));
  check("refresh token grants new access token", tok2 && tok2.access_token && tok2.access_token !== access, JSON.stringify(tok2));

  // /live with the bearer token, and rejection without one
  const livePage = await fetch(BASE + "/live?token=" + encodeURIComponent(access));
  check("/live opens with Bearer token", livePage.status === 200 && (await livePage.text()).includes("Your browser"), livePage.status);
  const liveBad = await fetch(BASE + "/live?token=wrong");
  check("/live rejects bad token", liveBad.status === 401, liveBad.status);

  // Classic key auth still works
  const keyInit = await fetch(BASE + "/api/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-agent-key": "testkey123" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
  check("x-agent-key auth still works", keyInit.status === 200, keyInit.status);
} finally {
  srv.kill();
  fake.close();
}
console.log(fail === 0 ? "\nALL OAUTH CHECKS PASSED" : `\n${fail} OAUTH CHECK(S) FAILED`);
process.exit(fail === 0 ? 0 : 1);
