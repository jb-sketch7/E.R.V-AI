const byId = (id) => document.getElementById(id);
const setText = (id, value) => { const node = byId(id); if (node) node.textContent = value; };

async function requestJSON(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok && !data.error) data.error = "La solicitud no se pudo completar.";
  return data;
}

function paintStatus(room) {
  const dot = byId("statusDot");
  const state = room?.state || "offline";
  const labels = {
    online: "Sala conectada",
    connecting: "Conectando sala",
    paused: "ERV pausado",
    needs_token: "Falta configurar el token",
    error: "Error de conexión",
    offline: "Sala sin iniciar"
  };
  setText("statusText", labels[state] || state);
  dot.classList.toggle("ok", state === "online");
  dot.classList.toggle("bad", state === "error" || state === "needs_token");
  setText("modelState", room?.policy?.ready ? "Checkpoint listo" : "Sin checkpoint");
  setText("modelSource", room?.policy?.source || "Controlador predictivo inicial");
  setText("neuralStatus", room?.policy?.ready ? "ACTIVO" : "PENDIENTE");
  const message = room?.lastError || (room?.tokenConfigured ? "" : "Añade HEADLESS_TOKEN en Render para habilitar la sala.");
  if (message) setText("roomMessage", message);
  else if (room?.roomLink) {
    const node = byId("roomMessage");
    node.replaceChildren();
    const anchor = document.createElement("a");
    anchor.href = room.roomLink;
    anchor.target = "_blank";
    anchor.rel = "noreferrer";
    anchor.textContent = "Abrir sala privada de ERV ↗";
    anchor.style.color = "#d6eafa";
    node.append(anchor);
  } else {
    setText("roomMessage", "");
  }
}

async function refresh() {
  try {
    const data = await requestJSON("/api/status");
    paintStatus(data.room);
  } catch {
    setText("statusText", "No se pudo consultar el servidor");
    byId("statusDot").classList.add("bad");
  }
  try {
    const data = await requestJSON("/api/training");
    if (data.available) {
      const metrics = data.metrics || {};
      setText("iterations", Number(metrics.iterations || 0).toLocaleString("es-AR"));
      if (Number.isFinite(metrics.win_rate)) setText("winRate", (metrics.win_rate * 100).toFixed(1) + "%");
      else if (Number.isFinite(metrics.net_goals)) setText("winRate", (metrics.net_goals > 0 ? "+" : "") + metrics.net_goals + " goles");
      if (Number.isFinite(metrics.errors_recorded)) setText("errorCount", metrics.errors_recorded.toLocaleString("es-AR"));
      setText("trainingState", "Evaluación publicada");
      setText("trainingDetail", "Versión " + (metrics.version || "sin versión") + " · " + (metrics.stadium || "Classic") + " · 1v1");
    }
  } catch { /* Training is optional until its first workflow run. */ }
}

async function act(buttonId, endpoint, pending, fallback) {
  const button = byId(buttonId);
  button.disabled = true;
  const old = button.textContent;
  button.textContent = pending;
  try {
    const result = await requestJSON(endpoint, { method: "POST", body: "{}" });
    setText("roomMessage", result.message || result.error || fallback);
    await refresh();
  } catch (error) {
    setText("roomMessage", error.message || fallback);
  } finally {
    button.disabled = false;
    button.textContent = old;
  }
}

byId("startRoom").addEventListener("click", () => act("startRoom", "/api/room/start", "Iniciando…", "No se pudo iniciar."));
byId("stopRoom").addEventListener("click", () => act("stopRoom", "/api/room/stop", "Pausando…", "No se pudo pausar."));
setInterval(refresh, 15000);
refresh();
