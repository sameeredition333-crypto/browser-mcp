// BrowserMCP client — drop-in helper for Cybron (or any web app).
// Usage:
//   const b = new BrowserMCP("http://localhost:3000/api/mcp", "your-x-agent-key");
//   await b.connect();
//   await b.call("navigate", { url: "https://example.com" });
//   const shot = await b.call("screenshot", {}); // image content in result
//   await b.call("close", {});
// The MCP server must be running and reachable from the browser.
// On Sameer's phone that means the server cannot be localhost on this VM —
// it needs a host the phone can reach (same Wi-Fi machine, VPS, or Docker).
class BrowserMCP {
  constructor(url, key) {
    this.url = url;
    this.key = key;
    this.sessionId = null;
    this.id = 0;
  }
  async rpc(method, params = {}) {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "x-agent-key": this.key,
        ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    if (res.status === 401) throw new Error("unauthorized: wrong or missing x-agent-key");
    const text = await res.text();
    let payload = null;
    for (const line of text.split("\n")) {
      const t = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
      if (t.startsWith("{")) { try { payload = JSON.parse(t); } catch {} }
    }
    if (!payload) throw new Error(`no JSON-RPC payload (HTTP ${res.status})`);
    if (payload.error) throw new Error(payload.error.message || JSON.stringify(payload.error));
    return payload.result;
  }
  async connect() {
    await this.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cybron-browser", version: "1" },
    });
    // notifications/initialized — fire and forget, no response expected
    await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "x-agent-key": this.key,
        ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
    }).catch(() => {});
  }
  async listTools() {
    const r = await this.rpc("tools/list");
    return (r.tools || []).map((t) => t.name);
  }
  async call(name, args = {}) {
    const r = await this.rpc("tools/call", { name, arguments: args });
    const textPart = (r.content || []).find((c) => c.type === "text");
    const imagePart = (r.content || []).find((c) => c.type === "image");
    if (r.isError) throw new Error(textPart?.text || `tool ${name} failed`);
    return { text: textPart?.text ?? "", image: imagePart ?? null };
  }
  // Convenience wrappers
  navigate(url) { return this.call("navigate", { url }); }
  click(selector) { return this.call("click", { selector }); }
  type(selector, text, submit) { return this.call("type", { selector, text, submit }); }
  scroll(direction = "down", pixels = 600) { return this.call("scroll", { direction, pixels }); }
  login(url, username_selector, password_selector, username, password, submit_selector) {
    return this.call("login", { url, username_selector, password_selector, username, password, submit_selector });
  }
  select(selector, label, value) { return this.call("select", { selector, label, value }); }
  screenshot(full_page) { return this.call("screenshot", { full_page }); }
  snapshot() { return this.call("snapshot", {}); }
  getText(selector) { return this.call("get_text", { selector }); }
  wait(seconds, selector) { return this.call("wait", { seconds, selector }); }
  pressKey(key) { return this.call("press_key", { key }); }
  hover(selector) { return this.call("hover", { selector }); }
  getUrl() { return this.call("get_url", {}); }
  newPage(url) { return this.call("new_page", { url }); }
  startRecording() { return this.call("start_recording", {}); }
  stopRecording() { return this.call("stop_recording", {}); }
  listElements(limit) { return this.call("list_elements", { limit }); }
  webSearch(query, count) { return this.call("web_search", { query, count }); }
  sessionStatus() { return this.call("session_status", {}); }
  clearSession(confirm) { return this.call("clear_session", { confirm }); }
  getLoginOtp(site, otp) { return this.call("get_login_otp", { site, otp }); }
  keepAlive() { return this.call("keep_alive", {}); }
  stay(minutes) { return this.call("stay", { minutes }); }
  userSessions() { return this.call("user_sessions", {}); }
  wipeUser(user_id, confirm) { return this.call("wipe_user", { user_id, confirm }); }
  close() { return this.call("close", {}); }
}
export default BrowserMCP;
