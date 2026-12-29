const fs = require("node:fs/promises");
const path = require("node:path");

const RED = 1;
const BLUE = 2;
const POLICY_PATH = path.join(__dirname, "..", "models", "policy.json");
const DEFAULT_MODEL_URL = "https://raw.githubusercontent.com/jb-sketch7/E.R.V-AI/model-registry/models/policy.json";

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function vectorToAction(from, to, deadzone = 10) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  return {
    dx: Math.abs(dx) < deadzone ? 0 : Math.sign(dx),
    dy: Math.abs(dy) < deadzone ? 0 : Math.sign(dy)
  };
}

function linear(input, layer) {
  const output = new Array(layer.b.length);
  for (let i = 0; i < output.length; i += 1) {
    let value = layer.b[i];
    const weights = layer.w[i];
    for (let j = 0; j < input.length; j += 1) value += weights[j] * input[j];
    output[i] = value;
  }
  return output;
}

function argmax(values) {
  let best = 0;
  for (let i = 1; i < values.length; i += 1) if (values[i] > values[best]) best = i;
  return best;
}

function neuralAction(observation, policy) {
  if (!policy || !policy.trunk0 || !policy.trunk2) return null;
  let hidden = linear(observation, policy.trunk0).map(Math.tanh);
  hidden = linear(hidden, policy.trunk2).map(Math.tanh);
  const x = argmax(linear(hidden, policy.head_x)) - 1;
  const y = argmax(linear(hidden, policy.head_y)) - 1;
  const kickIndex = argmax(linear(hidden, policy.head_k));
  return { dx: x, dy: y, kick: kickIndex > 0, source: "neural" };
}

function buildObservation(self, ball, opponent, team, policy) {
  const fy = process.env.FLIP_Y === "1" ? -1 : 1;
  const sx = team === RED ? 1 : -1;
  const goalX = Number(policy?.goal_x || 370);
  const posCoef = policy?.pos_coef || [1 / 420, 1 / 200];
  const px = Number(posCoef[0]);
  const py = Number(posCoef[1]);
  const velocityScale = 1 / 10;
  const targetX = team === RED ? goalX : -goalX;
  return [
    sx * self.pos.x * px, self.pos.y * fy * py,
    sx * self.speed.x * velocityScale, self.speed.y * fy * velocityScale,
    sx * (ball.pos.x - self.pos.x) * px, (ball.pos.y - self.pos.y) * fy * py,
    sx * ball.speed.x * velocityScale, ball.speed.y * fy * velocityScale,
    sx * (targetX - self.pos.x) * px, -self.pos.y * fy * py,
    sx * (-targetX - self.pos.x) * px, -self.pos.y * fy * py,
    sx * (opponent.pos.x - self.pos.x) * px, (opponent.pos.y - self.pos.y) * fy * py,
    sx * opponent.speed.x * velocityScale, opponent.speed.y * fy * velocityScale
  ];
}

/*
 * Lightweight online interception controller. It leads the ball instead of
 * steering at its current coordinates. The horizons are candidate physics
 * ticks, not a claim of perfect long-range collision simulation; the trained
 * HaxballGym policy remains the primary decision-maker once available.
 */
function predictIntercept(self, ball, opponent) {
  const horizons = [2, 4, 6, 8, 10, 12, 16, 20];
  const playerSpeedPerTick = 5.0;
  let best = { x: ball.pos.x, y: ball.pos.y };
  let bestCost = Number.POSITIVE_INFINITY;

  for (const ticks of horizons) {
    const point = {
      x: ball.pos.x + ball.speed.x * ticks,
      y: ball.pos.y + ball.speed.y * ticks
    };
    const selfDistance = distance(self.pos, point);
    const opponentDistance = opponent ? distance(opponent.pos, point) : selfDistance + 100;
    const reachGap = Math.max(0, selfDistance - playerSpeedPerTick * ticks);
    const racePenalty = opponentDistance < selfDistance ? (selfDistance - opponentDistance) * 0.18 : 0;
    const cost = reachGap + racePenalty + ticks * 0.12;
    if (cost < bestCost) {
      bestCost = cost;
      best = point;
    }
  }
  return best;
}

function pressureTarget(self, ball, opponent) {
  const ownBallDistance = distance(self.pos, ball.pos);
  const opponentBallDistance = distance(opponent.pos, ball.pos);

  // If the opponent is carrying or contesting the ball, attack their predicted
  // position to win the physical duel instead of retreating to the goal line.
  if (opponentBallDistance < 48 && ownBallDistance > opponentBallDistance + 6) {
    return {
      x: opponent.pos.x + opponent.speed.x * 3,
      y: opponent.pos.y + opponent.speed.y * 3
    };
  }
  return predictIntercept(self, ball, opponent);
}

class ErvBrain {
  constructor() {
    this.policy = null;
    this.policySource = "heuristic baseline";
    this.policyUpdatedAt = null;
  }

  async loadPolicy() {
    try {
      const local = await fs.readFile(POLICY_PATH, "utf8");
      this.policy = JSON.parse(local);
      this.policySource = "local checkpoint";
      this.policyUpdatedAt = new Date().toISOString();
      return true;
    } catch {
      // First deployment has no trained weights yet. Try the model registry.
    }

    const url = process.env.MODEL_URL || DEFAULT_MODEL_URL;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(6000), cache: "no-store" });
      if (!response.ok) return false;
      const policy = await response.json();
      if (!policy.trunk0 || !policy.trunk2 || !policy.head_x || !policy.head_y || !policy.head_k) return false;
      await fs.mkdir(path.dirname(POLICY_PATH), { recursive: true });
      await fs.writeFile(POLICY_PATH, JSON.stringify(policy));
      this.policy = policy;
      this.policySource = "model-registry";
      this.policyUpdatedAt = new Date().toISOString();
      return true;
    } catch {
      return false;
    }
  }

  decide(self, ball, opponent, team) {
    const ballDistance = distance(self.pos, ball.pos);
    const pressurePoint = pressureTarget(self, ball, opponent);
    const observation = buildObservation(self, ball, opponent, team, this.policy);
    const learned = neuralAction(observation, this.policy);

    // Use the predictive controller for urgent interception and close pressure.
    // On open play, the neural policy chooses the movement when a checkpoint exists.
    let movement;
    if (ballDistance > 72 || distance(opponent.pos, ball.pos) < 48) {
      movement = vectorToAction(self.pos, pressurePoint);
    } else if (learned) {
      movement = { dx: learned.dx, dy: learned.dy };
    } else {
      movement = vectorToAction(self.pos, pressurePoint);
    }

    const kick = ballDistance < 34 && (learned ? learned.kick : true);
    return {
      dx: clamp(movement.dx, -1, 1),
      dy: clamp(movement.dy, -1, 1),
      kick,
      source: learned ? "neural + interception" : "predictive baseline"
    };
  }

  getStatus() {
    return {
      ready: Boolean(this.policy),
      source: this.policySource,
      updatedAt: this.policyUpdatedAt
    };
  }
}

module.exports = { ErvBrain };
