const express = require("express");
const path = require("node:path");
const { RoomController } = require("./src/room-controller");

const app = express();
const port = Number(process.env.PORT || 10000);
const room = new RoomController();

app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, service: "erv-1v1-client", timestamp: new Date().toISOString() });
});

app.get("/api/status", (_req, res) => {
  res.json({ ok: true, service: "ERV 1v1", room: room.status() });
});

app.post("/api/room/join", async (req, res) => {
  const result = await room.join(req.body || {});
  res.status(result.ok ? 200 : 400).json(result);
});

app.post("/api/room/leave", (_req, res) => {
  res.json(room.leave());
});

app.post("/api/room/chat", (req, res) => {
  const result = room.sendChat(req.body?.message);
  res.status(result.ok ? 200 : 400).json(result);
});

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`ERV dashboard listening on 0.0.0.0:${port}`);
});

function shutdown() {
  room.leave();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
