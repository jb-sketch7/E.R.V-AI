const { ErvBrain } = require("./brain");

const RED = 1;
const BLUE = 2;

function extractRoomId(roomLink) {
  let parsed;
  try {
    parsed = new URL(String(roomLink || "").trim());
  } catch {
    throw new Error("Pegá un enlace válido de HaxBall.");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "haxball.com" && host !== "www.haxball.com") {
    throw new Error("El enlace debe ser de haxball.com.");
  }
  const id = parsed.searchParams.get("c");
  if (!id || !/^[A-Za-z0-9_-]{5,40}$/.test(id)) {
    throw new Error("No encontré el código de sala (?c=...) en ese enlace.");
  }
  return id;
}

function describeError(error) {
  if (error === null || error === undefined) return null;
  if (typeof error === "string") return error.trim() || null;
  if (typeof error === "number" || typeof error === "boolean") return String(error);
  const fields = ["message", "reason", "code", "name", "description"];
  const values = fields
    .map((key) => error?.[key])
    .filter((value) => value !== undefined && value !== null && String(value).trim() !== "")
    .map((value) => String(value));
  if (values.length) return values.join(" · ");
  try {
    const json = JSON.stringify(error);
    if (json && json !== "{}") return json;
  } catch { /* Some library errors are circular. */ }
  try {
    return Object.prototype.toString.call(error);
  } catch {
    return "Error de conexión sin detalles.";
  }
}

function getConnectionStateName(api, state) {
  const entries = Object.entries(api.ConnectionState || {});
  const found = entries.find(([, value]) => value === state);
  return found?.[0] || String(state);
}

class RoomController {
  constructor() {
    this.brain = new ErvBrain();
    this.haxball = require("node-haxball")();
    this.room = null;
    this.joinHandle = null;
    this.joinTimer = null;
    this.roomLink = null;
    this.state = "offline";
    this.enabled = false;
    this.lastError = null;
    this.connectionInfo = null;
    this.session = 0;
    this.lastChatAt = 0;
    this.settings = { name: "ERV", avatar: "17", country: "ar" };
    this.tick = 0;
    this.lastKey = -1;
  }

  clearJoinTimer() {
    if (this.joinTimer) clearTimeout(this.joinTimer);
    this.joinTimer = null;
  }

  status() {
    return {
      state: this.state,
      enabled: this.enabled,
      roomLink: this.roomLink,
      roomName: this.room?.name || null,
      playerName: this.settings.name,
      avatar: this.settings.avatar,
      country: this.settings.country,
      players: this.room?.players?.length ?? 0,
      connectionInfo: this.connectionInfo,
      policy: this.brain.getStatus(),
      lastError: this.lastError
    };
  }

  async join(input = {}) {
    let id;
    try {
      id = extractRoomId(input.roomLink);
    } catch (error) {
      return { ok: false, error: describeError(error) || "Enlace de sala no válido." };
    }

    const name = String(input.name || "ERV").trim().slice(0, 25) || "ERV";
    const avatar = String(input.avatar || "").trim().slice(0, 3);
    const country = String(input.country || "ar").trim().toLowerCase();
    if (!/^[a-z]{2}$/.test(country)) {
      return { ok: false, error: "Elegí una bandera válida." };
    }
    const password = String(input.password || "").slice(0, 80);

    if (this.room || this.joinHandle || this.state === "connecting" || this.state === "authenticating") {
      this.leave();
    }

    const session = ++this.session;
    this.clearJoinTimer();
    this.state = "authenticating";
    this.enabled = true;
    this.lastError = null;
    this.connectionInfo = null;
    this.roomLink = String(input.roomLink).trim();
    this.settings = { name, avatar, country };

    try {
      await this.brain.loadPolicy();
      const [, authObj] = await this.haxball.Utils.generateAuth();
      if (session !== this.session) return { ok: false, error: "La solicitud fue cancelada." };

      this.state = "connecting";
      const handle = this.haxball.Room.join(
        { id, password: password || null, authObj },
        {
          storage: {
            player_name: name,
            avatar: avatar || null,
            geo: { flag: country }
          },
          onOpen: (room) => {
            if (session !== this.session) {
              room.leave();
              return;
            }
            this.clearJoinTimer();
            this.joinHandle = null;
            this.room = room;
            this.state = "online";
            this.enabled = true;
            this.lastError = null;
            this.roomLink = room.link || this.roomLink;
            room.onGameTick = () => this.controlBot(room);
            console.log("ERV joined HaxBall room:", room.name);
          },
          onClose: (error) => {
            if (session !== this.session) return;
            this.clearJoinTimer();
            this.room = null;
            this.joinHandle = null;
            this.enabled = false;
            const detail = describeError(error);
            const connectionFailure = this.connectionInfo?.name === "ConnectionFailed";
            this.state = "error";
            this.lastError = detail ||
              (connectionFailure
                ? "HaxBall rechazó o no pudo completar la conexión. Revisá el estado de conexión."
                : "HaxBall cerró la conexión antes de completar la entrada.");
            console.error("ERV room connection closed:", {
              error: detail,
              connection: this.connectionInfo
            });
          },
          onConnInfo: (state, extraInfo) => {
            if (session !== this.session) return;
            const name = getConnectionStateName(this.haxball, state);
            const detail = describeError(extraInfo);
            this.connectionInfo = { code: state, name, detail };
            console.log("ERV HaxBall connection:", name, detail || "");
            if (name === "ConnectionFailed") {
              this.lastError = detail || "HaxBall indicó ConnectionFailed sin explicar el motivo.";
            }
          }
        }
      );

      this.joinHandle = handle && typeof handle.cancel === "function" ? handle : null;
      this.joinTimer = setTimeout(() => {
        if (session !== this.session || this.room || this.state !== "connecting") return;
        this.state = "error";
        this.enabled = false;
        this.lastError = this.lastError ||
          "La conexión tardó demasiado y HaxBall no confirmó la entrada. Último estado: " +
          (this.connectionInfo?.name || "sin respuesta");
        try { this.joinHandle?.cancel?.(); } catch { /* Join may already be closed. */ }
        this.joinHandle = null;
        console.error("ERV room join timeout:", this.lastError);
      }, 40000);

      return { ok: true, message: "Conectando ERV a la sala…" };
    } catch (error) {
      this.clearJoinTimer();
      if (session === this.session) {
        this.state = "error";
        this.enabled = false;
        this.joinHandle = null;
        this.lastError = describeError(error) || "No se pudo conectar con HaxBall.";
      }
      console.error("ERV room join error:", describeError(error) || "Sin detalles");
      return { ok: false, error: this.lastError || "No se pudo conectar." };
    }
  }

  controlBot(room) {
    if (!this.enabled || this.room !== room || !room.gameState) return;
    this.tick += 1;
    const tickSkip = Math.max(1, Number(process.env.TICK_SKIP || 2));
    if (this.tick % tickSkip !== 0) return;

    try {
      const me = room.currentPlayer;
      const myId = room.currentPlayerId;
      const teamId = me?.team?.id;
      if (teamId !== RED && teamId !== BLUE) return;

      const self = room.getPlayerDisc(myId, true);
      const ball = room.getBall(true);
      const players = room.players || [];
      const opponentPlayer =
        players.find((p) => p.id !== myId && p.team?.id > 0 && p.team.id !== teamId) ||
        players.find((p) => p.id !== myId && p.team?.id > 0);
      if (!self?.pos || !self?.speed || !ball?.pos || !ball?.speed || !opponentPlayer) return;

      const opponent = room.getPlayerDisc(opponentPlayer.id, true);
      if (!opponent?.pos || !opponent?.speed) return;

      const action = this.brain.decide(self, ball, opponent, teamId);
      const relativeX = action.relativeX === true;
      const dx = relativeX && teamId === BLUE ? -action.dx : action.dx;
      const flipY = process.env.FLIP_Y === "1" ? -1 : 1;
      const key = this.haxball.Utils.keyState(dx, flipY * action.dy, action.kick);
      if (key !== this.lastKey) {
        room.setKeyState(key, true);
        this.lastKey = key;
      }
    } catch (error) {
      this.lastError = "Error de control: " + (describeError(error) || "sin detalles");
      console.error(this.lastError);
    }
  }

  sendChat(message) {
    if (!this.room || this.state !== "online") {
      return { ok: false, error: "Primero conectá ERV a una sala." };
    }
    const text = String(message || "").trim();
    if (!text) return { ok: false, error: "Escribí un mensaje." };
    if (text.length > 140) return { ok: false, error: "El chat admite hasta 140 caracteres." };
    const now = Date.now();
    if (now - this.lastChatAt < 900) {
      return { ok: false, error: "Esperá un momento antes de enviar otro mensaje." };
    }
    try {
      this.room.sendChat(text);
      this.lastChatAt = now;
      return { ok: true, message: "Mensaje enviado por ERV.", text };
    } catch (error) {
      return { ok: false, error: describeError(error) || "No se pudo enviar el mensaje." };
    }
  }

  leave() {
    this.session += 1;
    this.clearJoinTimer();
    this.enabled = false;
    this.lastKey = -1;
    const room = this.room;
    const joinHandle = this.joinHandle;
    this.room = null;
    this.joinHandle = null;
    if (room?.leave) {
      try { room.leave(); } catch { /* Connection may already be closed. */ }
    } else if (joinHandle?.cancel) {
      try { joinHandle.cancel(); } catch { /* Join may already be closed. */ }
    }
    this.state = "offline";
    this.roomLink = null;
    this.connectionInfo = null;
    this.lastError = null;
    return { ok: true, message: "ERV salió de la sala." };
  }

  stop() {
    return this.leave();
  }
}

module.exports = { RoomController };
