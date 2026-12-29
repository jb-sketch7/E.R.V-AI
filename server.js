const express = require("express");
const path = require("node:path");
const { WebSocket, WebSocketServer } = require("ws");

const app = express();
const port = Number(process.env.PORT || 10000);
const HAXBALL_ORIGIN = "https://www.haxball.com";
const HAXBALL_SIGNALING = "wss://p2p2.haxball.com/client";

app.disable("x-powered-by");

// Browser-side HaxBall clients use a same-origin HTTP signaling proxy.
// The actual WebRTC peer connection runs inside the visitor's browser.
app.use(
  "/rs",
  express.raw({ type: "*/*", limit: "1mb" }),
  async (req, res) => {
    if (req.path !== "/client" && req.path !== "/client/") {
      return res.status(404).json({ error: "Proxy path not found." });
    }
    if (!["POST", "GET", "HEAD"].includes(req.method)) {
      return res.status(405).json({ error: "Method not allowed." });
    }

    try {
      const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      const upstream = await fetch(HAXBALL_ORIGIN + "/rs/client" + query, {
        method: req.method,
        headers: {
          Origin: HAXBALL_ORIGIN,
          Referer: HAXBALL_ORIGIN + "/",
          "User-Agent": req.get("user-agent") || "Mozilla/5.0",
          ...(req.get("content-type") ? { "Content-Type": req.get("content-type") } : {}),
        },
        body: ["GET", "HEAD"].includes(req.method) ? undefined : (req.body?.length ? req.body : undefined),
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });

      res.status(upstream.status);
      const contentType = upstream.headers.get("content-type");
      if (contentType) res.set("content-type", contentType);
      const cacheControl = upstream.headers.get("cache-control");
      if (cacheControl) res.set("cache-control", cacheControl);
      if (req.method === "HEAD") return res.end();
      return res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) {
      console.error("HaxBall HTTP proxy failed:", error.message || error);
      return res.status(502).json({ error: "No se pudo contactar el servidor de señalización de HaxBall." });
    }
  }
);

app.use(express.json({ limit: "24kb" }));

// Qwen stays server-side: never expose the API key to the browser.
const aiRequestTimes = new Map();
app.get("/api/ai/status", (_req, res) => {
  res.json({
    configured: Boolean(process.env.GROQ_API_KEY),
    provider: "Groq",
    model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
    mode: "live-tactical-observer"
  });
});

app.post("/api/ai/decision", async (req, res) => {
  const apiKey = process.env.GROQ_API_KEY || process.env.QWEN_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "Falta configurar la API Key existente en Render (GROQ_API_KEY o QWEN_API_KEY)." });

  const now = Date.now();
  const clientKey = req.ip || req.socket.remoteAddress || "unknown";
  const previous = aiRequestTimes.get(clientKey) || 0;
  if (now - previous < 850) return res.status(429).json({ error: "AI request rate limited." });
  aiRequestTimes.set(clientKey, now);
  if (aiRequestTimes.size > 500) {
    for (const [key, time] of aiRequestTimes) if (now - time > 60000) aiRequestTimes.delete(key);
  }

  const snapshot = req.body?.snapshot;
  if (!snapshot || typeof snapshot !== "object" || !snapshot.self || !snapshot.ball) {
    return res.status(400).json({ error: "Invalid live game snapshot." });
  }

  const base = (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
  const model = process.env.GROQ_MODEL || "openai/gpt-oss-120b";
  const system = [
    "You are ERV, a specialist tactical decision assistant for HaxBall. Analyze each live snapshot like a replay frame.",
    "Priorities, in order: protect own goal; stay goal-side of the opponent; challenge possession with controlled body positioning; intercept safely; retain close ball control; choose passes/shots only when supported by the snapshot.",
    "Never recommend backing away while sliding, chasing so far that the goal is empty, or risky corner dribbles that lose possession. Do not invent unseen events.",
    "Return ONLY a JSON object with keys: intent (defend|press|intercept|carry|escape|hold), risk (low|medium|high), confidence (number 0..1), reason (short string), coaching (short corrective instruction).",
    "Use defend when goal coverage or goal-side position is the priority. Use press to challenge the carrier without opening the goal. Use intercept for a reachable loose ball. Use carry only when possession is controlled. Use escape only when trapped and a safe close-control exit exists. Use hold when no safe action is clear.",
    "This is tactical guidance, not per-frame motor control. Be conservative and consistent."
  ].join(" ");

  try {
    const response = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { "Authorization": "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: JSON.stringify(snapshot) }
        ],
        temperature: 0.15,
        max_tokens: 220,
        response_format: { type: "json_object" }
      }),
      signal: AbortSignal.timeout(9000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Groq API error:", response.status, JSON.stringify(data).slice(0, 1000));
      return res.status(502).json({ error: "Groq API respondió con HTTP " + response.status + "." });
    }
    const raw = data.choices?.[0]?.message?.content;
    let decision;
    try { decision = JSON.parse(raw); }
    catch { return res.status(502).json({ error: "Groq devolvió una respuesta que no es JSON válido." }); }

    const intents = ["defend", "press", "intercept", "carry", "escape", "hold"];
    if (!intents.includes(decision.intent)) decision.intent = "hold";
    if (!["low", "medium", "high"].includes(decision.risk)) decision.risk = "medium";
    decision.confidence = Math.max(0, Math.min(1, Number(decision.confidence) || 0));
    decision.reason = String(decision.reason || "Análisis táctico recibido.").slice(0, 180);
    decision.coaching = String(decision.coaching || "").slice(0, 180);
    res.json({ ok: true, model, decision, receivedAt: Date.now() });
  } catch (error) {
    console.error("Qwen request failed:", error.message || error);
    res.status(502).json({ error: "No se pudo consultar Qwen: " + (error.name === "TimeoutError" ? "tiempo de espera agotado." : "falló la conexión.") });
  }
});

app.get("/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "erv-haxball-browser-client",
    signalingProxy: true,
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/status", (_req, res) => {
  res.json({
    ok: true,
    service: "ERV 1v1",
    connectionMode: "browser-webrtc",
    note: "La pestaña del navegador mantiene la conexión con la sala.",
  });
});

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`ERV web panel listening on 0.0.0.0:${port}`);
});

// Relay only HaxBall's client-signaling WebSocket. Game data stays peer-to-peer.
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });

server.on("upgrade", (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url, "http://localhost").pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname !== "/client") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => wss.emit("connection", client, req));
});

wss.on("connection", (client) => {
  const upstream = new WebSocket(HAXBALL_SIGNALING, {
    headers: {
      Origin: HAXBALL_ORIGIN,
      Referer: HAXBALL_ORIGIN + "/",
      "User-Agent": "Mozilla/5.0",
    },
    perMessageDeflate: false,
    handshakeTimeout: 15000,
    maxPayload: 1024 * 1024,
  });

  let pending = [];
  let closed = false;

  const closeBoth = (code = 1011, reason = "HaxBall signaling closed") => {
    if (closed) return;
    closed = true;
    const validCode = Number.isInteger(code) && code >= 1000 && code <= 4999 && ![1005, 1006, 1015].includes(code)
      ? code
      : 1000;
    const safeReason = String(reason || "").slice(0, 120);
    try {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        client.close(validCode, safeReason);
      }
    } catch { /* Socket may already be closed. */ }
    try {
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        upstream.close(validCode, safeReason);
      }
    } catch { /* Socket may already be closed. */ }
  };

  client.on("message", (data, isBinary) => {
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary: isBinary });
    } else if (upstream.readyState === WebSocket.CONNECTING) {
      if (pending.length < 100) pending.push({ data, isBinary });
      else closeBoth(1013, "Too many queued signaling messages");
    }
  });

  upstream.on("open", () => {
    for (const item of pending) {
      if (client.readyState === WebSocket.OPEN && upstream.readyState === WebSocket.OPEN) {
        upstream.send(item.data, { binary: item.isBinary });
      }
    }
    pending = [];
    console.log("HaxBall signaling WebSocket connected.");
  });

  upstream.on("message", (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
  });

  upstream.on("error", (error) => {
    console.error("HaxBall signaling upstream error:", error.message || error);
    closeBoth(1011, "No se pudo abrir el canal de señalización de HaxBall");
  });

  upstream.on("close", (code, reason) => closeBoth(code, reason.toString()));

  client.on("error", (error) => {
    console.error("Browser signaling socket error:", error.message || error);
    closeBoth(1011, "Browser WebSocket error");
  });

  client.on("close", () => {
    if (!closed) {
      closed = true;
      pending = [];
      try { upstream.terminate(); } catch { /* Already closed. */ }
    }
  });
});

function shutdown() {
  wss.clients.forEach((client) => {
    try { client.close(1001, "Server restarting"); } catch { /* Ignore. */ }
  });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
