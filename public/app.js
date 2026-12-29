const $ = (id) => document.getElementById(id);

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "No se pudo completar la solicitud.");
  return data;
}

function setMessage(message, bad = false) {
  $("roomMessage").textContent = message || "";
  $("roomMessage").classList.toggle("error", bad);
}

function paintStatus(room) {
  const labels = {
    offline: "Desconectado",
    authenticating: "Preparando conexión…",
    connecting: "Conectando…",
    online: "ERV está en la sala",
    error: "Error de conexión"
  };
  const state = room?.state || "offline";
  $("statusText").textContent = labels[state] || state;
  $("statusDot").className = state === "online" ? "online" : state === "error" ? "error" : "";
  $("joinButton").disabled = state === "connecting" || state === "authenticating";
  $("leaveButton").disabled = state === "offline";
  $("sendButton").disabled = state !== "online";
  $("chatMessage").disabled = state !== "online";
  if (state === "online") {
    const identity = [room.playerName, room.avatar ? "avatar " + room.avatar : "", room.country?.toUpperCase()].filter(Boolean).join(" · ");
    setMessage("Conectado a " + (room.roomName || "la sala") + (identity ? " — " + identity : ""));
  } else if (state === "error" && room.lastError) {
    setMessage(room.lastError, true);
  } else if (state === "connecting" && room.connectionInfo?.name) {
    setMessage("Estado de red: " + room.connectionInfo.name +
      (room.connectionInfo.detail ? " — " + room.connectionInfo.detail : ""));
  }
}

async function refresh() {
  try {
    const data = await api("/api/status");
    paintStatus(data.room);
  } catch {
    $("statusText").textContent = "Servidor no disponible";
    $("statusDot").className = "error";
  }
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

$("joinForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("joinButton");
  button.disabled = true;
  button.textContent = "Conectando…";
  setMessage("Preparando identidad y conexión con HaxBall…");
  try {
    const result = await api("/api/room/join", {
      method: "POST",
      body: JSON.stringify({
        roomLink: $("roomLink").value.trim(),
        name: $("botName").value.trim(),
        avatar: $("botAvatar").value.trim(),
        country: $("botCountry").value,
        password: $("roomPassword").value
      })
    });
    setMessage(result.message || "Solicitud enviada.");
    logMessage("ERV está intentando entrar a la sala.");
    await refresh();
  } catch (error) {
    setMessage(error.message, true);
    logMessage(error.message, true);
  } finally {
    button.textContent = "Entrar con ERV →";
    await refresh();
  }
});

$("leaveButton").addEventListener("click", async () => {
  $("leaveButton").disabled = true;
  try {
    const result = await api("/api/room/leave", { method: "POST", body: "{}" });
    setMessage(result.message);
    logMessage("ERV salió de la sala.");
    await refresh();
  } catch (error) {
    setMessage(error.message, true);
  }
});

$("chatForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("chatMessage");
  const message = input.value.trim();
  if (!message) return;
  $("sendButton").disabled = true;
  try {
    const result = await api("/api/room/chat", {
      method: "POST",
      body: JSON.stringify({ message })
    });
    logMessage("ERV: " + result.text);
    input.value = "";
  } catch (error) {
    logMessage(error.message, true);
  } finally {
    await refresh();
  }
});

refresh();
setInterval(refresh, 3000);
