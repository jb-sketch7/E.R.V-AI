const express = require("express");
const path = require("node:path");
const { RoomController } = require("./src/room-controller");

const app = express();
const port = Number(process.env.PORT || 10000);
const room = new RoomController();

app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, service: "erv-1v1", timestamp: new Date().toISOString() });
});

app.get("/api/status", (_req, res) => {
  res.json({
    ok: true,
    service: "ERV 1v1",
    room: room.status(),
    training: {
      provider: "GitHub Actions",
      workflowUrl: "https://github.com/jb-sketch7/E.R.V-AI/actions/workflows/train.yml",
      modelRegistryUrl: "https://github.com/jb-sketch7/E.R.V-AI/tree/model-registry/models"
    }
  });
});

app.get("/api/training", async (_req, res) => {
  const url = process.env.METRICS_URL ||
    "https://raw.githubusercontent.com/jb-sketch7/E.R.V-AI/model-registry/models/metrics.json";
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), cache: "no-store" });
    if (!response.ok) return res.json({ available: false, reason: "Todavía no hay una evaluación publicada." });
    const metrics = await response.json();
    res.json({ available: true, metrics });
  } catch {
    res.json({ available: false, reason: "Todavía no hay una evaluación publicada." });
  }
});

app.post("/api/room/start", async (_req, res) => {
  try {
    const result = await room.start();
    res.status(result.ok ? 200 : 409).json(result);
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message || "No se pudo iniciar la sala." });
  }
});

app.post("/api/room/stop", (_req, res) => {
  res.json(room.stop());
});

app.post("/api/room/restart", (_req, res) => {
  res.json(room.restart());
});

app.post("/api/room/reload", async (_req, res) => {
  const result = await room.reloadPolicy();
  res.status(result.ok ? 200 : 409).json(result);
});

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`ERV dashboard listening on 0.0.0.0:${port}`);
});

if (process.env.AUTO_START_ROOM === "1") {
  room.start().then((result) => console.log("Room startup:", result.ok ? "requested" : result.error));
}

function shutdown() {
  room.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
