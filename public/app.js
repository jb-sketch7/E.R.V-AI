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
let lastAiRequestAt = 0;
let aiRequestPending = false;
let aiDirective = null;
let aiLastError = "";
let aiTelemetry = { mistakes: 0, saves: 0, decisions: 0, events: [] };
let previousPossession = false;
let previousAiMode = "";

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
  const enemyGoalX = attackDir * 370;
  const ownDistance = distance(self.pos, ball.pos);
  const opponentBallDistance = distance(opponent.pos, ball.pos);
  const opponentHasBall = opponentBallDistance < 58 &&
    opponentBallDistance + 8 < ownDistance;
  const ballThreateningOurHalf = ball.pos.x * attackDir < 105;
  const opponentThreateningOurHalf = opponent.pos.x * attackDir < 65;
  const aiIntent = aiDirective && Date.now() - aiDirective.receivedAt < 6500 ? aiDirective.decision.intent : null;
  const aiForcesDefense = aiIntent === "defend" || aiIntent === "press";
  const shouldProtectGoal = aiForcesDefense || opponentHasBall || ballThreateningOurHalf || opponentThreateningOurHalf;

  let target;
  let kick = false;

  if (shouldProtectGoal) {
    // First priority: occupy the corridor between the ball/carrier and our net.
    // This remains active even when the opponent is not touching the ball,
    // so a quick change of pace cannot pull ERV behind the attacker.
    const threat = opponentHasBall ? {
      x: opponent.pos.x + opponent.speed.x * 1.4,
      y: opponent.pos.y + opponent.speed.y * 1.4
    } : {
      x: ball.pos.x + ball.speed.x * 1.8,
      y: ball.pos.y + ball.speed.y * 1.8
    };
    const gx = ownGoal.x - threat.x;
    const gy = -threat.y;
    const length = Math.max(1, Math.hypot(gx, gy));
    const guardDistance = opponentHasBall ? 26 : 58;
    target = {
      x: clamp(threat.x + gx / length * guardDistance, -350, 350),
      y: clamp(threat.y + gy / length * guardDistance, -165, 165)
    };

    // When close enough, step into the carrier's path to contest possession.
    if (opponentHasBall && distance(self.pos, threat) < 52) {
      const bodyGap = 15;
      target = {
        x: clamp(threat.x + gx / length * bodyGap, -350, 350),
        y: clamp(threat.y + gy / length * bodyGap, -165, 165)
      };
      kick = ownDistance < 36;
    } else if (ownDistance < 34 && !opponentHasBall) {
      // Clear/challenge only if the ball is actually within reach.
      kick = true;
    }
  } else {
    const intercept = predictIntercept(self, ball, opponent);
    if (aiIntent === "hold") {
      target = { x: self.pos.x, y: self.pos.y };
    } else if (aiIntent === "intercept" || ownDistance > 42) {
      target = {
        x: clamp(intercept.x, -355, 355),
        y: clamp(intercept.y, -165, 165)
      };
    } else {
      // AI-approved close control: no wide self-pass detours.
      const forwardX = ball.pos.x - attackDir * (aiIntent === "escape" ? 12 : 15);
      const laneY = clamp(-ball.pos.y * (aiIntent === "escape" ? 0.16 : 0.12), -14, 14);
      target = {
        x: clamp(forwardX, -355, 355),
        y: clamp(ball.pos.y + laneY, -165, 165)
      };
      const ballInFront = (ball.pos.x - self.pos.x) * attackDir > -5;
      const nearBall = ownDistance < (aiIntent === "carry" || aiIntent === "escape" ? 46 : 32);
      const goalAhead = (enemyGoalX - ball.pos.x) * attackDir > 0;
      if (nearBall && ballInFront && goalAhead && aiIntent !== "escape") kick = true;
    }
  }

  // A slightly wider deadzone avoids direction flicker and unnecessary sliding.
  const move = direction(self.pos, target, 8);
  return { dx: move.dx, dy: move.dy, kick };
}
function loadAiTelemetry() {
  try {
    const saved = JSON.parse(localStorage.getItem("erv_ai_learning_v1") || "{}");
    aiTelemetry = {
      mistakes: Number(saved.mistakes) || 0,
      saves: Number(saved.saves) || 0,
      decisions: Number(saved.decisions) || 0,
      events: Array.isArray(saved.events) ? saved.events.slice(-12) : []
    };
  } catch { /* Ignore corrupted local learning data. */ }
}

function recordAiEvent(type, detail) {
  aiTelemetry[type] = (aiTelemetry[type] || 0) + 1;
  aiTelemetry.events.push({ at: Date.now(), type, detail: String(detail || "").slice(0, 100) });
  aiTelemetry.events = aiTelemetry.events.slice(-12);
  try { localStorage.setItem("erv_ai_learning_v1", JSON.stringify(aiTelemetry)); } catch { /* Storage may be unavailable. */ }
  renderAiStatus();
}

function renderAiStatus() {
  const state = $("aiState");
  if (!state) return;
  if (aiDirective && Date.now() - aiDirective.receivedAt < 6500) {
    const d = aiDirective.decision;
    state.textContent = "Qwen activo · " + d.intent + " · " + Math.round(d.confidence * 100) + "%";
    $("aiReason").textContent = d.reason + (d.coaching ? " — " + d.coaching : "");
  } else if (aiLastError) {
    state.textContent = "Qwen sin respuesta · motor local activo";
    $("aiReason").textContent = aiLastError;
  } else {
    state.textContent = "Esperando análisis en vivo…";
    $("aiReason").textContent = "El motor local mantiene el control mientras Qwen analiza la partida.";
  }
  $("aiStats").textContent = "Análisis: " + aiTelemetry.decisions + " · Correcciones registradas: " + aiTelemetry.mistakes + " · Recuperaciones: " + aiTelemetry.saves;
}

async function checkAiStatus() {
  try {
    const r = await fetch("/api/ai/status", { cache: "no-store" });
    const data = await r.json();
    if (!data.configured) {
      aiLastError = "Falta QWEN_API_KEY en las variables de entorno de Render.";
      renderAiStatus();
    } else {
      $("aiModel").textContent = "Modelo: " + data.model;
    }
  } catch {
    aiLastError = "No se pudo comprobar la conexión con el servicio de IA.";
    renderAiStatus();
  }
}

function observeAndAskAI(currentRoom, self, ball, opponent, localAction, teamId) {
  const now = Date.now();
  const hasPossession = distance(self.pos, ball.pos) < 34;
  if (previousPossession && !hasPossession && distance(opponent.pos, ball.pos) < 48) {
    recordAiEvent("mistakes", "Pérdida de posesión bajo presión");
  } else if (!previousPossession && hasPossession) {
    recordAiEvent("saves", "Recuperación de la pelota");
  }
  previousPossession = hasPossession;

  if (aiRequestPending || now - lastAiRequestAt < 1500) return;
  lastAiRequestAt = now;
  aiRequestPending = true;

  const players = (currentRoom.players || []).filter(p => p.team?.id > 0).map(p => {
    const disc = currentRoom.getPlayerDisc(p.id, true);
    return disc?.pos && disc?.speed ? {
      team: p.team.id === teamId ? "ours" : "opponent",
      x: Math.round(disc.pos.x), y: Math.round(disc.pos.y),
      vx: Number(disc.speed.x.toFixed(2)), vy: Number(disc.speed.y.toFixed(2))
    } : null;
  }).filter(Boolean);
  const snapshot = {
    game: "HaxBall 1v1",
    tick: tickCounter,
    side: teamId === RED ? "red" : "blue",
    self: { x: Math.round(self.pos.x), y: Math.round(self.pos.y), vx: Number(self.speed.x.toFixed(2)), vy: Number(self.speed.y.toFixed(2)) },
    ball: { x: Math.round(ball.pos.x), y: Math.round(ball.pos.y), vx: Number(ball.speed.x.toFixed(2)), vy: Number(ball.speed.y.toFixed(2)) },
    opponent: { x: Math.round(opponent.pos.x), y: Math.round(opponent.pos.y), vx: Number(opponent.speed.x.toFixed(2)), vy: Number(opponent.speed.y.toFixed(2)) },
    players,
    localMotor: localAction,
    currentDirective: aiDirective?.decision?.intent || "none",
    recentLearning: { mistakes: aiTelemetry.mistakes, saves: aiTelemetry.saves, events: aiTelemetry.events.slice(-6) }
  };

  fetch("/api/ai/decision", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ snapshot }),
    signal: AbortSignal.timeout(10500)
  }).then(async response => {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Qwen HTTP " + response.status);
    aiDirective = { decision: data.decision, receivedAt: Date.now() };
    aiLastError = "";
    aiTelemetry.decisions += 1;
    try { localStorage.setItem("erv_ai_learning_v1", JSON.stringify(aiTelemetry)); } catch { /* Ignore. */ }
    if (previousAiMode && previousAiMode !== data.decision.intent) {
      recordAiEvent("mistakes", "Cambio táctico: " + previousAiMode + " → " + data.decision.intent);
    }
    previousAiMode = data.decision.intent;
    renderAiStatus();
  }).catch(error => {
    aiLastError = error.message || "Qwen no respondió.";
    renderAiStatus();
  }).finally(() => {
    aiRequestPending = false;
  });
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
    if (!self?.pos || !self?.speed || !ball?.pos || !ball?.speed || !enemy) return;

    const opponent = currentRoom.getPlayerDisc(enemy.id, true);
    if (!opponent?.pos || !opponent?.speed) return;

    const action = decide(self, ball, opponent, me.team.id);
    observeAndAskAI(currentRoom, self, ball, opponent, action, me.team.id);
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
          joinedRoom.onGameTick = () => controlBot(joinedRoom);\n          aiDirective = null;\n          aiLastError = "";\n          renderAiStatus();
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

  // Match the previously working ERV browser client: wake the public
  // node-haxball relay before creating the browser-side HaxBall API.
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

loadAiTelemetry();\ncheckAiStatus();\nsetInterval(renderAiStatus, 2000);\n$("joinForm").addEventListener("submit", joinRoom);
$("leaveButton").addEventListener("click", leaveRoom);
$("chatForm").addEventListener("submit", sendChat);
initializeHaxBall();
