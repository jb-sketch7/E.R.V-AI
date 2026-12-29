const { ErvBrain } = require("./brain");

const BOT_ID = 65535;
const RED = 1;
const BLUE = 2;
const SPEC = 0;

class RoomController {
  constructor() {
    this.brain = new ErvBrain();
    this.room = null;
    this.roomLink = null;
    this.state = "offline";
    this.enabled = false;
    this.tick = 0;
    this.lastKey = -1;
    this.lastError = null;
    this.haxball = null;
    this.policyRefresh = null;
  }

  status() {
    return {
      state: this.state,
      enabled: this.enabled,
      roomLink: this.roomLink,
      tokenConfigured: Boolean(process.env.HEADLESS_TOKEN),
      policy: this.brain.getStatus(),
      lastError: this.lastError
    };
  }

  async start() {
    if (this.room) {
      this.enabled = true;
      this.state = "online";
      this.restart();
      return { ok: true, message: "La sala ya existe; ERV fue reactivado." };
    }
    const token = process.env.HEADLESS_TOKEN;
    if (!token) {
      this.state = "needs_token";
      return {
        ok: false,
        error: "Falta HEADLESS_TOKEN. Añádelo como variable secreta en Render para habilitar la sala real."
      };
    }

    await this.brain.loadPolicy();
    try {
      this.haxball = require("node-haxball")();
      const { Room } = this.haxball;
      this.state = "connecting";
      this.lastError = null;

      Room.create(
        {
          name: process.env.ROOM_NAME || "ERV 1v1 · Private Room",
          password: process.env.ROOM_PASS || "erv1v1",
          showInRoomList: false,
          maxPlayerCount: 2,
          token,
          noPlayer: true
        },
        {
          storage: { player_name: "ERV-Host" },
          onOpen: (room) => {
            this.room = room;
            this.enabled = true;
            this.state = "online";
            const after = (fn) => this.haxball.Utils.runAfterGameTick(fn);
            room.fakePlayerJoin(BOT_ID, "ERV", "tr", "🤖", "erv-connection", "erv-auth");
            after(() => room.setPlayerTeam(BOT_ID, RED));
            room.onRoomLink = (link) => {
              this.roomLink = link;
              console.log("ERV private room is ready.");
            };

            room.onPlayerJoin = (player) => {
              after(() => {
                const otherHuman = room.players.some((p) => p.id !== BOT_ID && p.id !== player.id && p.team?.id === BLUE);
                room.setPlayerTeam(player.id, otherHuman ? SPEC : BLUE);
                room.setPlayerAdmin(player.id, true);
                this.startIfReady();
              });
            };

            room.onPlayerLeave = () => {
              const humanPresent = room.players.some((p) => p.id !== BOT_ID && p.team?.id !== SPEC);
              if (!humanPresent && room.gameState) after(() => room.stopGame());
            };

            room.onGameTick = () => this.controlBot();
            room.onTeamGoal = () => this.startIfReady();
            room.onGameEnd = () => setTimeout(() => this.startIfReady(), 1800);

            room.onBeforeOperationReceived = (type, message) => {
              if (type === this.haxball.OperationType.SendChat &&
                  message.byId !== 0 && typeof message.text === "string" &&
                  message.text.startsWith("!")) {
                const cmd = message.text.slice(1).trim().toLowerCase();
                if (cmd === "help") {
                  this.announce("Comandos: !start !stop !restart !reload !who");
                } else if (cmd === "start") {
                  this.enabled = true;
                  this.startIfReady();
                } else if (cmd === "stop") {
                  this.enabled = false;
                  after(() => room.stopGame());
                } else if (cmd === "restart") {
                  this.enabled = true;
                  after(() => { room.stopGame(); room.startGame(); });
                } else if (cmd === "reload") {
                  this.reloadPolicy().then((result) => this.announce(result.message || result.error));
                } else if (cmd === "who") {
                  this.announce("ERV 1v1 · " + this.brain.getStatus().source);
                }
                return false;
              }
              return true;
            };
            console.log("ERV room opened.");
          },
          onClose: (message) => {
            this.room = null;
            this.enabled = false;
            this.state = "error";
            this.lastError = message?.code ? String(message.code) : "La sala se cerró.";
            console.error("ERV room closed:", this.lastError);
          }
        }
      );

      if (this.policyRefresh) clearInterval(this.policyRefresh);
      this.policyRefresh = setInterval(() => this.brain.loadPolicy().catch(() => {}), 60000);
      return { ok: true, message: "Solicitud de creación de sala enviada." };
    } catch (error) {
      this.state = "error";
      this.lastError = error.message || "Error al crear la sala.";
      return { ok: false, error: this.lastError };
    }
  }

  announce(message) {
    if (!this.room) return;
    this.haxball.Utils.runAfterGameTick(() => this.room?.sendAnnouncement(message, null, 0x314d68, "normal", 0));
  }

  startIfReady() {
    if (!this.room || !this.enabled) return;
    const opponent = this.room.players.find((p) => p.id !== BOT_ID && p.team?.id === BLUE);
    if (opponent && !this.room.gameState) {
      this.haxball.Utils.runAfterGameTick(() => this.room?.startGame());
    }
  }

  controlBot() {
    if (!this.enabled || !this.room) return;
    this.tick += 1;
    const tickSkip = Math.max(1, Number(process.env.TICK_SKIP || 8));
    if (this.tick % tickSkip !== 0) return;

    this.room.extrapolate();
    const me = this.room.getPlayer(BOT_ID);
    const self = me?.disc?.ext;
    const ball = this.room.gameState?.physicsState?.discs?.[0];
    const opponent = this.room.players
      .find((p) => p.id !== BOT_ID && p.team?.id !== SPEC)?.disc?.ext;
    if (!self || !ball || !opponent) return;

    const action = this.brain.decide(self, ball, opponent, me.team.id);
    const flipY = process.env.FLIP_Y === "1" ? -1 : 1;
    const mirrorX = me.team.id === RED ? 1 : -1;
    const key = this.haxball.Utils.keyState(mirrorX * action.dx, flipY * action.dy, action.kick);
    this.haxball.Utils.runAfterGameTick(() => {
      if (key !== this.lastKey || action.kick !== me.isKicking) {
        this.room?.fakeSendPlayerInput(key, BOT_ID);
        this.lastKey = key;
      }
    });
  }

  stop() {
    this.enabled = false;
    if (this.room?.gameState) {
      this.haxball.Utils.runAfterGameTick(() => this.room?.stopGame());
    }
    if (this.state !== "needs_token" && this.room) this.state = "paused";
    return { ok: true, message: "ERV quedó pausado." };
  }

  restart() {
    if (!this.room) return { ok: false, error: "Primero hay que crear la sala." };
    this.enabled = true;
    this.haxball.Utils.runAfterGameTick(() => {
      this.room?.stopGame();
      this.room?.startGame();
    });
    return { ok: true, message: "Partida reiniciada." };
  }

  async reloadPolicy() {
    const loaded = await this.brain.loadPolicy();
    return loaded
      ? { ok: true, message: "Nuevo modelo cargado: " + this.brain.getStatus().source }
      : { ok: false, error: "Todavía no hay un modelo entrenado publicado." };
  }
}

module.exports = { RoomController };
