const $ = (id) => document.getElementById(id);
const RED = 1;
const BLUE = 2;

let API = null;
let room = null;
let joinHandle = null;
let sessionId = 0;
let tickCounter = 0;
let lastKey = -1;
let lastChatAt = 0;

const DEMO_MEMORY_KEY = "erv-positive-demonstrations-v1";
let demoBuffer = [];
let demoMemory = [];
let previousDemoBallSpeed = null;
let demoLastSaveAt = 0;
let demoPending = [];
let demoLastCaptureTick = -99;
let demoStats = { positive: 0, negative: 0 };

function loadDemoMemory() {
  try {
    const saved = JSON.parse(localStorage.getItem(DEMO_MEMORY_KEY) || "[]");
    demoMemory = Array.isArray(saved) ? saved.slice(-12000) : [];
  } catch { demoMemory = []; }
  updateDemoStatus();
}

function persistDemoMemory() {
  try {
    localStorage.setItem(DEMO_MEMORY_KEY, JSON.stringify(demoMemory.slice(-12000)));
    updateDemoStatus();
    return true;
  } catch (error) {
    setDemoMessage("No se pudo guardar la memoria local: " + (error.message || "almacenamiento lleno"), true);
    return false;
  }
}

function setDemoMessage(message, bad = false) {
  const node = $("demoMessage");
  if (!node) return;
  node.textContent = message;
  node.classList.toggle("error", bad);
}

function updateDemoStatus() {
  const count = $("demoCount");
  const state = $("demoState");
  const positive = demoMemory.filter(x => (x.label ?? 1) > 0).length;
  const negative = demoMemory.filter(x => x.label < 0).length;
  if (count) count.textContent = positive.toLocaleString("es-AR") + " aciertos · " + negative.toLocaleString("es-AR") + " errores analizados";
  if (state) state.textContent = room ? "Aprendiendo en vivo" : "Aprendizaje en espera";
  const start = $("demoStart");
  const save = $("demoSave");
  const discard = $("demoDiscard");
  if (start) start.disabled = true;
  if (save) save.disabled = true;
  if (discard) discard.disabled = !demoBuffer.length;
}

function demoObservation(human, ball, bot, humanTeam) {
  const attack = humanTeam === RED ? 1 : -1;
  return [
    attack * human.pos.x / 420, human.pos.y / 200,
    attack * human.speed.x / 10, human.speed.y / 10,
    attack * (ball.pos.x - human.pos.x) / 420, (ball.pos.y - human.pos.y) / 200,
    attack * ball.speed.x / 10, ball.speed.y / 10,
    attack * (bot.pos.x - human.pos.x) / 420, (bot.pos.y - human.pos.y) / 200,
    attack * bot.speed.x / 10, bot.speed.y / 10
  ];
}

function captureHumanDemo(currentRoom, bot, ball, enemy) {
  if (!enemy) return;
  const human = currentRoom.getPlayerDisc(enemy.id, true);
  if (!human?.pos || !human?.speed) return;
  const speedChange = previousDemoBallSpeed
    ? Math.hypot(ball.speed.x - previousDemoBallSpeed.x, ball.speed.y - previousDemoBallSpeed.y) : 0;
  previousDemoBallSpeed = { x: ball.speed.x, y: ball.speed.y };
  if (tickCounter % 6 === 0 && tickCounter !== demoLastCaptureTick) {
    demoLastCaptureTick = tickCounter;
    const attack = enemy.team.id === RED ? 1 : -1;
    demoPending.push({
      o: demoObservation(human, ball, bot, enemy.team.id),
      a: [Math.abs(human.speed.x) > .65 ? Math.sign(human.speed.x) : 0,
          Math.abs(human.speed.y) > .65 ? Math.sign(human.speed.y) : 0,
          distance(human.pos, ball.pos) < 38 && speedChange > 1.05 ? 1 : 0],
      bx: ball.pos.x, by: ball.pos.y, attack, due: tickCounter + 18
    });
  }
  const remaining = [];
  for (const sample of demoPending) {
    if (tickCounter < sample.due) { remaining.push(sample); continue; }
    const progress = (ball.pos.x - sample.bx) * sample.attack;
    const towardGoal = ball.speed.x * sample.attack;
    const closeToBall = Math.hypot(sample.o[4], sample.o[5]) < .11;
    let label = 0;
    if (progress > 24 || (closeToBall && towardGoal > 2.2)) label = 1;
    else if (progress < -24 || (closeToBall && towardGoal < -2.2)) label = -1;
    if (label) {
      demoMemory.push({ o: sample.o, a: sample.a, label, t: Date.now() });
      demoStats[label > 0 ? "positive" : "negative"]++;
      if (demoMemory.length > 12000) demoMemory.shift();
      demoBuffer.push({ o: sample.o, a: sample.a, label, t: Date.now() });
    }
  }
  demoPending = remaining;
  if (tickCounter % 60 === 0 && demoMemory.length && Date.now() - demoLastSaveAt > 4000) {
    persistDemoMemory();
    demoLastSaveAt = Date.now();
  }
  if (tickCounter % 30 === 0) updateDemoStatus();
}

function startDemoRecording() {
  setDemoMessage("El aprendizaje se realiza automáticamente durante el partido.");
}
function savePositiveDemo() {
  setDemoMessage("No hace falta guardar manualmente: los resultados se clasifican y guardan automáticamente.");
}
function discardDemo() {
  demoBuffer = [];
  setDemoMessage("Se limpió el registro temporal; la memoria ya aprendida se conserva.");
}

function learnedDemoAction(observation) {
  if (demoMemory.length < 24) return null;
  const nearest = [];
  for (let i = Math.max(0, demoMemory.length - 5000); i < demoMemory.length; i += 1) {
    const sample = demoMemory[i];
    if (!Array.isArray(sample.o) || sample.o.length !== observation.length) continue;
    let d = 0;
    for (let j = 0; j < observation.length; j++) {
      const delta = observation[j] - sample.o[j];
      d += delta * delta * (j < 4 ? 1.3 : 1);
    }
    if (d > 1.7) continue;
    nearest.push({ d, a: sample.a, label: sample.label ?? 1 });
    nearest.sort((a, b) => a.d - b.d);
    if (nearest.length > 9) nearest.pop();
  }
  const good = nearest.filter(x => x.label > 0);
  const bad = nearest.filter(x => x.label < 0);
  if (!good.length) return null;
  const score = list => list.reduce((sum, x) => sum + 1 / (.025 + x.d), 0);
  const goodScore = score(good), badScore = score(bad);
  if (badScore > goodScore * .72) return null;
  const weights = good.map(x => 1 / (.025 + x.d));
  const total = weights.reduce((a, b) => a + b, 0);
  const vote = [0, 0, 0];
  good.forEach((item, i) => item.a.forEach((v, j) => vote[j] += v * weights[i]));
  return {
    dx: Math.abs(vote[0] / total) < .35 ? 0 : Math.sign(vote[0]),
    dy: Math.abs(vote[1] / total) < .35 ? 0 : Math.sign(vote[1]),
    kick: vote[2] / total > .38
  };
}

function importDemoMemory(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(String(reader.result || "{}"));
      const incoming = Array.isArray(parsed) ? parsed : parsed.samples;
      if (!Array.isArray(incoming) || incoming.some(x => !Array.isArray(x.o) || x.o.length !== 12 || !Array.isArray(x.a) || x.a.length !== 3)) {
        throw new Error("El archivo no contiene una memoria ERV válida.");
      }
      demoMemory = [...demoMemory, ...incoming].slice(-12000);
      if (persistDemoMemory()) setDemoMessage("Memoria importada. Total: " + demoMemory.length + " ejemplos positivos.");
    } catch (error) {
      setDemoMessage(error.message || "No se pudo importar la memoria.", true);
    }
    $("demoImportFile").value = "";
  };
  reader.readAsText(file);
}

function exportDemoMemory() {
  const blob = new Blob([JSON.stringify({version:1,createdAt:new Date().toISOString(),samples:demoMemory})], {type:"application/json"});
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "erv-memoria-jugadas-positivas.json";
  link.click();
  URL.revokeObjectURL(url);
  setDemoMessage("Exportación de respaldo preparada.");
}
let botMemory = {
  stuckTicks: 0, cornerTicks: 0, cornerSide: 1, cornerPhase: 0,
  lastX: 0, lastY: 0, lastKickTick: -99, lastMode: "start"
};

function setMessage(message, bad = false) {
  $("roomMessage").textContent = message || "";
  $("roomMessage").classList.toggle("error", bad);
}

function setStatus(label, kind = "") {
  $("statusText").textContent = label;
  $("statusDot").className = kind;
  const active = Boolean(room);
  const busy = ["authenticating", "connecting"].includes(kind);
  $("joinButton").disabled = busy;
  $("leaveButton").disabled = !active && !joinHandle;
  $("sendButton").disabled = !active;
  $("chatMessage").disabled = !active;
}

function logMessage(text, error = false) {
  const row = document.createElement("div");
  row.className = "chat-line" + (error ? " chat-error" : "");
  const time = document.createElement("time");
  time.textContent = new Date().toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" });
  const body = document.createElement("span");
  body.textContent = text;
  row.append(time, body);
  const log = $("chatLog");
  if (log.querySelector(".muted")) log.replaceChildren();
  log.append(row);
  log.scrollTop = log.scrollHeight;
}

function roomIdFromLink(value) {
  let url;
  try { url = new URL(value.trim()); }
  catch { throw new Error("Pegá un enlace válido de HaxBall."); }
  if (!["haxball.com", "www.haxball.com"].includes(url.hostname.toLowerCase())) {
    throw new Error("El enlace debe pertenecer a haxball.com.");
  }
  const id = url.searchParams.get("c");
  if (!id || !/^[A-Za-z0-9_-]{5,40}$/.test(id)) {
    throw new Error("El enlace no contiene un código de sala válido (?c=...).");
  }
  return id;
}

function describeHBError(error) {
  if (error == null) return "";
  const code = error.code ?? error;
  const errorCodes = API?.Errors?.ErrorCodes || {};
  const name = Object.keys(errorCodes).find((key) => errorCodes[key] === code);
  if (name === "FailedHost" || Number(code) === 8) {
    return "HaxBall no pudo conectar con el anfitrión de esa sala (error 8). Probá otra sala privada: el host puede tener un problema de conexión WebRTC.";
  }
  if (name === "WrongPassword" || Number(code) === 5) return "La contraseña de la sala es incorrecta.";
  if (name === "RoomFull" || Number(code) === 4) return "La sala está llena.";
  if (name === "RoomClosed" || Number(code) === 3) return "La sala se cerró o el enlace ya no está activo.";
  if (name === "IncompatibleVersion" || Number(code) === 7) return "La versión de HaxBall de la sala no es compatible.";
  if (typeof error === "string" && error.trim()) return error;
  if (error.message) return error.message;
  if (error.toString && error.toString() !== "[object Object]") return error.toString();
  return "HaxBall cerró la conexión sin dar más detalles.";
}

function connectionName(state) {
  const found = Object.entries(API?.ConnectionState || {}).find(([, value]) => value === state);
  return found?.[0] || String(state);
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function direction(from, to, deadzone = 9) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  return {
    dx: Math.abs(dx) < deadzone ? 0 : Math.sign(dx),
    dy: Math.abs(dy) < deadzone ? 0 : Math.sign(dy)
  };
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function predictBall(ball, ticks, bounds = { x: 390, y: 180 }) {
  // Short-horizon prediction with wall reflections and HaxBall-like drag.
  let x = ball.pos.x;
  let y = ball.pos.y;
  let vx = ball.speed.x;
  let vy = ball.speed.y;
  for (let i = 0; i < ticks; i += 1) {
    x += vx;
    y += vy;
    if (Math.abs(y) > bounds.y) {
      y = Math.sign(y) * bounds.y;
      vy *= -0.82;
    }
    if (Math.abs(x) > bounds.x) {
      x = Math.sign(x) * bounds.x;
      vx *= -0.82;
    }
    vx *= 0.985;
    vy *= 0.985;
  }
  return { x, y };
}

function predictIntercept(self, ball, opponent) {
  const horizons = [1, 2, 3, 4, 6, 8, 10, 13, 16];
  const playerSpeed = 5.2;
  let best = { x: ball.pos.x, y: ball.pos.y };
  let bestCost = Infinity;

  for (const ticks of horizons) {
    const point = predictBall(ball, ticks);
    const selfDistance = distance(self.pos, point);
    const opponentDistance = distance(opponent.pos, point);
    const reachable = playerSpeed * ticks + Math.min(18, distance(self.pos, ball.pos) * 0.06);
    const reachGap = Math.max(0, selfDistance - reachable);
    const racePenalty = opponentDistance < selfDistance
      ? (selfDistance - opponentDistance) * 0.34
      : 0;
    const velocityPenalty = Math.max(0, (self.speed.x * (self.pos.x - point.x) +
      self.speed.y * (self.pos.y - point.y)) * 0.035);
    const cost = reachGap + racePenalty + velocityPenalty + ticks * 0.06;
    if (cost < bestCost) {
      bestCost = cost;
      best = point;
    }
  }
  return best;
}

function decide(self, ball, opponent, teamId) {
  const attackDir = teamId === RED ? 1 : -1;
  const ownGoal = { x: -attackDir * 370, y: 0 };
  const opponentPos = opponent?.pos || { x: -attackDir * 180, y: 0 };
  const ballDist = distance(self.pos, ball.pos);
  const opponentBallDist = distance(opponentPos, ball.pos);
  const opponentSelfDist = distance(self.pos, opponentPos);
  const opponentHasBall = Boolean(opponent) &&
    opponentBallDist < 76 && opponentBallDist + 10 < ballDist;
  const inAttackCorner = ball.pos.x * attackDir > 300 &&
    Math.abs(ball.pos.y) > 105;
  const inOwnCorner = ball.pos.x * attackDir < -300 &&
    Math.abs(ball.pos.y) > 105;

  const moved = Math.hypot(self.pos.x - botMemory.lastX, self.pos.y - botMemory.lastY);
  if (moved < 0.8 && ballDist > 25) botMemory.stuckTicks += 1;
  else botMemory.stuckTicks = Math.max(0, botMemory.stuckTicks - 4);
  botMemory.lastX = self.pos.x;
  botMemory.lastY = self.pos.y;

  let target;
  let kick = false;
  let mode = "intercept";

  const centreRestart = distance(ball.pos, { x: 0, y: 0 }) < 30 &&
    Math.hypot(ball.speed.x, ball.speed.y) < 0.9;
  if (centreRestart) {
    target = { x: ball.pos.x - attackDir * 12, y: ball.pos.y };
    mode = "kickoff";
    if (ballDist < 34 && tickCounter - botMemory.lastKickTick >= 5) {
      kick = true;
      botMemory.lastKickTick = tickCounter;
    }
  } else if (opponentHasBall) {
    // Stay between the opponent and our goal; close the lane before tackling.
    mode = "press-goal-side";
    const gx = ownGoal.x - opponentPos.x;
    const gy = -opponentPos.y;
    const gl = Math.max(1, Math.hypot(gx, gy));
    const gap = opponentSelfDist < 38 ? 13 : 25;
    target = {
      x: clamp(opponentPos.x + gx / gl * gap, -355, 355),
      y: clamp(opponentPos.y + gy / gl * gap, -166, 166)
    };
    if (ballDist < 36 && tickCounter - botMemory.lastKickTick >= 5) {
      kick = true;
      botMemory.lastKickTick = tickCounter;
    }
  } else {
    const intercept = predictIntercept(self, ball, opponent || {
      pos: { x: -attackDir * 300, y: 0 }, speed: { x: 0, y: 0 }
    });

    if (ballDist > 36) {
      // Approach from behind the ball relative to the opponent goal.
      target = {
        x: clamp(intercept.x - attackDir * 19, -355, 355),
        y: clamp(intercept.y, -166, 166)
      };
      mode = inOwnCorner ? "defensive-corner-intercept" : "intercept";
    } else {
      // Keep the body behind the ball and drive through it toward goal.
      const centreward = Math.abs(ball.pos.y) < 18
        ? (opponentPos.y >= ball.pos.y ? -1 : 1)
        : -Math.sign(ball.pos.y);
      const sideStep = inAttackCorner ? 5 : (opponentSelfDist < 58 ? 11 : 3);
      target = {
        x: clamp(ball.pos.x - attackDir * 19, -350, 350),
        y: clamp(ball.pos.y + centreward * sideStep, -158, 158)
      };
      mode = inAttackCorner ? "corner-wall-exit" : "carry-to-goal";

      const opponentBlocks = opponent &&
        distance(opponentPos, { x: ball.pos.x + attackDir * 35, y: ball.pos.y }) < 54;
      // In the corner, first move the ball back toward the field; do not camp beside it.
      if (ballDist < (inAttackCorner ? 34 : 31) &&
          (!opponentBlocks || inAttackCorner) &&
          tickCounter - botMemory.lastKickTick >= 5) {
        kick = true;
        botMemory.lastKickTick = tickCounter;
      }
      if (opponentBlocks && !inAttackCorner) {
        target.y = clamp(ball.pos.y + centreward * 18, -155, 155);
        mode = "shield-and-turn";
      }
    }
  }

  // A stalled bot must rejoin the play, never select a corner as a recovery target.
  if (botMemory.stuckTicks > 10 && ballDist > 28) {
    const recovery = predictIntercept(self, ball, opponent || {
      pos: { x: -attackDir * 300, y: 0 }, speed: { x: 0, y: 0 }
    });
    target = {
      x: clamp(recovery.x - attackDir * 8, -350, 350),
      y: clamp(recovery.y, -160, 160)
    };
    mode = "unstick-to-ball";
  }

  const move = direction(self.pos, target, 2.2);
  let finalAction = { dx: move.dx, dy: move.dy, kick, mode };
  if (opponent && ballDist < 105 && demoMemory.length >= 12) {
    const learned = learnedDemoAction(demoObservation(opponent, ball, self, teamId === RED ? BLUE : RED));
    if (learned) {
      finalAction = { dx: -learned.dx, dy: learned.dy, kick: learned.kick || kick, mode: "validated-demo-imitation" };
    }
  }
  botMemory.lastMode = finalAction.mode;
  return finalAction;
}
function chooseTeamForBot(currentRoom) {
  const myId = currentRoom.currentPlayerId;
  const otherPlayers = (currentRoom.players || []).filter((p) => p.id !== myId && p.team?.id > 0);
  return otherPlayers.some((p) => p.team.id === RED) ? BLUE : RED;
}

function tryAssignTeam(currentRoom) {
  if (room !== currentRoom || currentRoom.gameState) return;
  const me = currentRoom.currentPlayer;
  if (me?.team?.id === 0) {
    try {
      currentRoom.setPlayerTeam(currentRoom.currentPlayerId, chooseTeamForBot(currentRoom));
    } catch (error) {
      console.warn("ERV could not choose a team:", error?.message || error);
    }
  }
}

function controlBot(currentRoom) {
  if (room !== currentRoom) return;

  try {
    const me = currentRoom.currentPlayer;
    if (!me) return;

    if (me.team?.id === 0) {
      if (!currentRoom.gameState) tryAssignTeam(currentRoom);
      return;
    }

    if (me.team?.id !== RED && me.team?.id !== BLUE) return;
    if (!currentRoom.gameState) {
      if (lastKey !== 0) {
        currentRoom.setKeyState(0);
        lastKey = 0;
      }
      return;
    }

    tickCounter += 1;
    currentRoom.extrapolate(12);
    const self = currentRoom.getPlayerDisc(currentRoom.currentPlayerId, true);
    const ball = currentRoom.getBall(true);
    const enemy = (currentRoom.players || []).find((p) =>
      p.id !== currentRoom.currentPlayerId && p.team?.id > 0 && p.team.id !== me.team.id
    );
    if (!self?.pos || !self?.speed || !ball?.pos || !ball?.speed) return;

    const opponentDisc = enemy ? currentRoom.getPlayerDisc(enemy.id, true) : null;
    const opponent = opponentDisc?.pos && opponentDisc?.speed ? opponentDisc : null;
    if (opponent) {
      const enemyPlayer = enemy;
      if (demoRecording) captureHumanDemo(currentRoom, self, ball, enemyPlayer);
    }
    const action = decide(self, ball, opponent, me.team.id);
    const key = API.Utils.keyState(action.dx, action.dy, action.kick);
    if (key !== lastKey) {
      currentRoom.setKeyState(key);
      lastKey = key;
    }
  } catch (error) {
    console.error("ERV browser bot control error:", error);
    setMessage("Error del control de ERV: " + (error.message || "sin detalles"), true);
  }
}

function leaveRoom() {
  sessionId += 1;
  const oldRoom = room;
  const oldHandle = joinHandle;
  room = null;
  joinHandle = null;
  lastKey = -1;
  if (oldRoom?.leave) {
    try { oldRoom.leave(); } catch { /* Already disconnected. */ }
  } else if (oldHandle?.cancel) {
    try { oldHandle.cancel(); } catch { /* Join already ended. */ }
  }
  setStatus("Desconectado");
  setMessage("ERV salió de la sala.");
}

async function joinRoom(event) {
  event.preventDefault();
  let id;
  try { id = roomIdFromLink($("roomLink").value); }
  catch (error) {
    setMessage(error.message, true);
    return;
  }

  leaveRoom();
  const thisSession = ++sessionId;
  const name = $("botName").value.trim().slice(0, 25) || "ERV";
  const avatar = $("botAvatar").value.trim().slice(0, 3);
  const country = $("botCountry").value;
  const password = $("roomPassword").value.slice(0, 80);

  setStatus("Preparando identidad…", "authenticating");
  setMessage("Generando identidad del jugador desde este navegador…");

  try {
    await initializeHaxBall();
    if (thisSession !== sessionId) return;
    const [, authObj] = await API.Utils.generateAuth();
    if (thisSession !== sessionId) return;

    setStatus("Conectando a HaxBall…", "connecting");
    const handle = API.Room.join(
      { id, password: password || null, authObj },
      {
        storage: {
          crappy_router: true,
          player_name: name,
          avatar: avatar || null,
          geo: { flag: country }
        },
        onConnInfo: (state, extraInfo) => {
          if (thisSession !== sessionId) return;
          const label = connectionName(state);
          if (state === API.ConnectionState.ConnectionFailed) {
            const detail = describeHBError(extraInfo) || "HaxBall no pudo completar la conexión.";
            setMessage(detail, true);
            setStatus("Conexión fallida", "error");
            logMessage(detail, true);
          } else {
            const labels = {
              TryingReverseConnection: "Probando ruta alternativa…",
              ConnectingToMaster: "Conectando con HaxBall…",
              ConnectingToPeer: "Conectando con el anfitrión…",
              AwaitingState: "Recibiendo estado de la sala…",
              Active: "Conexión WebRTC activa"
            };
            setMessage(labels[label] || "Estado de conexión: " + label);
          }
        },
        onOpen: (joinedRoom) => {
          if (thisSession !== sessionId) {
            joinedRoom.leave();
            return;
          }
          room = joinedRoom;
          joinHandle = null;
          tickCounter = 0;
          lastKey = -1;
          demoRecording = false;
          demoBuffer = [];
          updateDemoStatus();
          botMemory = { stuckTicks: 0, cornerTicks: 0, cornerSide: 1, cornerPhase: 0, lastX: 0, lastY: 0, lastKickTick: -99, lastMode: "start" };
          joinedRoom.onGameTick = () => controlBot(joinedRoom);
          setStatus("Conectado a la sala", "online");
          setMessage("ERV entró en " + (joinedRoom.name || "la sala") + ". Dejá esta pestaña abierta mientras juega.");
          logMessage("ERV se unió a " + (joinedRoom.name || "la sala") + ".");
          setTimeout(() => tryAssignTeam(joinedRoom), 700);
        },
        onClose: (error) => {
          if (thisSession !== sessionId) return;
          room = null;
          joinHandle = null;
          lastKey = -1;
          const detail = describeHBError(error);
          if (error != null) {
            setStatus("Conexión cerrada", "error");
            setMessage(detail, true);
            logMessage(detail, true);
          } else {
            setStatus("Desconectado");
            setMessage("ERV salió de la sala.");
          }
        }
      }
    );

    if (thisSession === sessionId) {
      joinHandle = handle && typeof handle.cancel === "function" ? handle : null;
      $("leaveButton").disabled = false;
      setMessage("Se inició la conexión. Esperando respuesta del anfitrión…");
    }
  } catch (error) {
    if (thisSession !== sessionId) return;
    const detail = error?.message || String(error) || "No se pudo conectar.";
    setStatus("Error de conexión", "error");
    setMessage(detail, true);
    logMessage(detail, true);
  }
}

function sendChat(event) {
  event.preventDefault();
  if (!room) {
    setMessage("Primero conectá ERV a una sala.", true);
    return;
  }
  const input = $("chatMessage");
  const message = input.value.trim();
  if (!message) return;
  if (message.length > 140) {
    logMessage("El mensaje supera los 140 caracteres.", true);
    return;
  }
  const now = Date.now();
  if (now - lastChatAt < 900) {
    logMessage("Esperá un momento antes de enviar otro mensaje.", true);
    return;
  }
  try {
    room.sendChat(message);
    lastChatAt = now;
    logMessage("ERV: " + message);
    input.value = "";
  } catch (error) {
    logMessage(error?.message || "No se pudo enviar el mensaje.", true);
  }
}

async function initializeHaxBall() {
  if (API?.Room && API?.Utils) return API;
  if (typeof window.abcHaxballAPI !== "function") {
    throw new Error("No cargó la biblioteca de HaxBall (API). Recargá la página.");
  }

  // Restore the previously working public node-haxball relay.
  // HaxBall's browser client needs both the WebSocket and HTTP relay endpoints.
  setMessage("Activando el servicio de conexión de HaxBall…");
  const wakeController = new AbortController();
  const wakeTimer = setTimeout(() => wakeController.abort(), 70000);
  try {
    await fetch("https://node-haxball.onrender.com/status", {
      method: "GET",
      mode: "no-cors",
      cache: "no-store",
      signal: wakeController.signal
    });
  } catch {
    throw new Error("El servicio de conexión de HaxBall no respondió. Puede estar iniciándose; esperá un minuto y probá otra vez.");
  } finally {
    clearTimeout(wakeTimer);
  }

  API = window.abcHaxballAPI(window, {
    proxy: {
      WebSocketUrl: "wss://node-haxball.onrender.com/",
      HttpUrl: "https://node-haxball.onrender.com/rs/"
    },
    stunServer: "stun:stun.cloudflare.com:3478"
  });
  return API;
}

$("joinForm").addEventListener("submit", joinRoom);
$("leaveButton").addEventListener("click", leaveRoom);
$("chatForm").addEventListener("submit", sendChat);
$("demoStart").addEventListener("click", startDemoRecording);
$("demoSave").addEventListener("click", savePositiveDemo);
$("demoDiscard").addEventListener("click", discardDemo);
$("demoExport").addEventListener("click", exportDemoMemory);
$("demoImport").addEventListener("click", () => $("demoImportFile").click());
$("demoImportFile").addEventListener("change", event => importDemoMemory(event.target.files?.[0]));
loadDemoMemory();
initializeHaxBall();