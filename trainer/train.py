from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import numpy as np
import torch
from torch import nn

from haxballgym import BLUE, RED, make_default_env
from model import Policy


ROLLOUT_STEPS = 64
PPO_EPOCHS = 4
MINIBATCHES = 4
CLIP_COEF = 0.2
VALUE_COEF = 0.5
ENTROPY_COEF = 0.01
MAX_GRAD_NORM = 0.5
GAE_LAMBDA = 0.95
LEARNING_RATE = 3e-4
SNAPSHOT_EVERY = 10
SNAPSHOT_LIMIT = 24
SNAPSHOT_PROBABILITY = 0.55
CHASE_PROBABILITY = 0.20


def chase_actions(state, player_index: int) -> np.ndarray:
    """Simple, deliberately limited reference opponent. This is not ERV's policy."""
    delta = state.ball_pos - state.player_pos[:, player_index, :]
    dx = np.where(delta[:, 0] > 0.33, 2, np.where(delta[:, 0] < -0.33, 0, 1))
    dy = np.where(delta[:, 1] > 0.33, 2, np.where(delta[:, 1] < -0.33, 0, 1))
    kick = (np.linalg.norm(delta, axis=-1) < 34).astype(np.int64)
    return np.stack((dx, dy, kick), axis=-1).astype(np.int64)


def dist(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    return np.linalg.norm(a - b, axis=-1)


def copy_state(state) -> dict[str, np.ndarray]:
    return {
        "ball_pos": np.array(state.ball_pos, copy=True),
        "ball_vel": np.array(state.ball_vel, copy=True),
        "player_pos": np.array(state.player_pos, copy=True),
        "player_vel": np.array(state.player_vel, copy=True),
    }


def pressure_and_control_shaping(previous: dict[str, np.ndarray], current) -> np.ndarray:
    """Small dense terms: reward effective pressure and close control without replacing goal reward."""
    own_before = dist(previous["player_pos"][:, 0], previous["ball_pos"])
    own_now = dist(current.player_pos[:, 0], current.ball_pos)
    opp_before = dist(previous["player_pos"][:, 1], previous["ball_pos"])
    opp_now = dist(current.player_pos[:, 1], current.ball_pos)

    gap_before = dist(previous["player_pos"][:, 0], previous["player_pos"][:, 1])
    gap_now = dist(current.player_pos[:, 0], current.player_pos[:, 1])

    opponent_has_ball = opp_now < 48
    pressure_progress = np.clip(gap_before - gap_now, -12.0, 12.0)
    pressure = np.where(opponent_has_ball, 0.0015 * pressure_progress, 0.0)
    contest_bonus = np.where(opponent_has_ball & (gap_now < 28), 0.004, 0.0)

    own_control = np.clip((34.0 - own_now) / 34.0, 0.0, 1.0) * 0.003
    possession_edge = np.clip((opp_now - own_now) / 100.0, -0.25, 0.25) * 0.002
    lost_close_ball = (own_before < 35) & (own_now > 55) & (own_now > own_before)
    loss_penalty = np.where(lost_close_ball, -0.012, 0.0)

    # Do not reward simply standing near the rival: pressure is useful only when
    # it progresses and the opponent is close enough to the ball to be a threat.
    ball_progress = np.clip(own_before - own_now, -10.0, 10.0) * 0.001
    return (pressure + contest_bonus + own_control + possession_edge + loss_penalty + ball_progress).astype(np.float32)


def save_error_events(path: Path, old: dict[str, np.ndarray], scored: np.ndarray, iteration: int, limit: int = 16) -> int:
    """Persist representative states immediately before ERV concedes; these are diagnostic records."""
    indices = np.flatnonzero(np.asarray(scored).reshape(-1) == RED)[:limit]
    if indices.size == 0:
        return 0
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        for index in indices:
            record = {
                "iteration": int(iteration),
                "event": "goal_conceded",
                "ball_pos": old["ball_pos"][index].round(3).tolist(),
                "ball_vel": old["ball_vel"][index].round(3).tolist(),
                "erv_pos": old["player_pos"][index, 0].round(3).tolist(),
                "erv_vel": old["player_vel"][index, 0].round(3).tolist(),
                "opponent_pos": old["player_pos"][index, 1].round(3).tolist(),
                "opponent_vel": old["player_vel"][index, 1].round(3).tolist(),
                "erv_ball_distance": round(float(dist(old["player_pos"][index, 0], old["ball_pos"][index])), 3),
                "opponent_ball_distance": round(float(dist(old["player_pos"][index, 1], old["ball_pos"][index])), 3),
            }
            handle.write(json.dumps(record, separators=(",", ":")) + "\n")
    return int(indices.size)


def evaluate_checkpoint(model: Policy, device: torch.device, n_envs: int, stadium: str, tick_skip: int) -> dict:
    """Evaluate ERV against a simple chase baseline; goals are counted from the simulator state."""
    model.eval()
    env = make_default_env(n_envs, 1, 1, stadium=stadium, tick_skip=tick_skip)
    obs = env.reset()
    red_goals = np.zeros(n_envs, dtype=np.int32)
    blue_goals = np.zeros(n_envs, dtype=np.int32)
    for _ in range(400):
        flat = obs.reshape(n_envs * 2, obs.shape[-1])
        red_obs = torch.as_tensor(flat[0::2], dtype=torch.float32, device=device)
        with torch.no_grad():
            red_actions = model.act(red_obs, greedy=True).cpu().numpy()
        actions = np.empty((n_envs * 2, 3), dtype=np.int64)
        actions[0::2] = red_actions
        actions[1::2] = chase_actions(env.prev_state, 1)
        obs, _reward, _term, _trunc = env.step(actions.reshape(n_envs, 2, 3))
        scored = env.prev_state.scored
        red_goals += (scored == BLUE).astype(np.int32)
        blue_goals += (scored == RED).astype(np.int32)
    model.train()
    return {
        "games": int(n_envs),
        "wins": int((red_goals > blue_goals).sum()),
        "losses": int((red_goals < blue_goals).sum()),
        "draws": int((red_goals == blue_goals).sum()),
        "goals_for": int(red_goals.sum()),
        "goals_against": int(blue_goals.sum()),
        "net_goals": int(red_goals.sum() - blue_goals.sum()),
        "win_rate": float((red_goals > blue_goals).mean()),
        "stadium": stadium,
        "opponent": "scripted_chase_reference",
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Train ERV exclusively for HaxBall 1v1.")
    parser.add_argument("--iters", type=int, default=400)
    parser.add_argument("--envs", type=int, default=64)
    parser.add_argument("--stadium", default="classic")
    parser.add_argument("--tick-skip", type=int, default=8)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--out", default="models")
    parser.add_argument("--eval-games", type=int, default=128)
    parser.add_argument("--eval-every", type=int, default=100)
    args = parser.parse_args()

    if args.iters < 1 or args.envs < 1 or args.eval_games < 1:
        raise SystemExit("--iters, --envs y --eval-games deben ser mayores que cero.")

    torch.set_num_threads(2)
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    rng = np.random.default_rng(args.seed)
    device = torch.device(args.device)
    output = Path(args.out)
    output.mkdir(parents=True, exist_ok=True)
    error_path = output / "error-memory.jsonl"
    metrics_path = output / "metrics.json"

    env = make_default_env(args.envs, 1, 1, stadium=args.stadium, tick_skip=args.tick_skip)
    obs = env.reset()
    obs_dim = int(obs.shape[-1])
    n_acts = tuple(int(x) for x in env.action_space)
    model = Policy(obs_dim, n_acts).to(device)
    opponent = Policy(obs_dim, n_acts).to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=LEARNING_RATE)
    snapshots: list[dict[str, torch.Tensor]] = []

    batch_size = args.envs
    gamma = math.exp(math.log(0.5) / ((60 / args.tick_skip) * 5.0))
    obs_buf = torch.zeros((ROLLOUT_STEPS, batch_size, obs_dim), device=device)
    act_buf = torch.zeros((ROLLOUT_STEPS, batch_size, 3), dtype=torch.long, device=device)
    logp_buf = torch.zeros((ROLLOUT_STEPS, batch_size), device=device)
    value_buf = torch.zeros((ROLLOUT_STEPS, batch_size), device=device)
    reward_buf = torch.zeros((ROLLOUT_STEPS, batch_size), device=device)
    done_buf = torch.zeros((ROLLOUT_STEPS, batch_size), device=device)
    best_net_goals = -10**9
    errors_recorded = 0
    started = time.perf_counter()

    print(
        f"ERV PPO self-play | 1v1 | stadium={args.stadium} envs={args.envs} "
        f"iters={args.iters} obs={obs_dim} actions={n_acts} device={device}",
        flush=True,
    )

    for iteration in range(1, args.iters + 1):
        fraction = (iteration - 1) / max(1, args.iters - 1)
        for group in optimizer.param_groups:
            group["lr"] = LEARNING_RATE * (1.0 - fraction) + (LEARNING_RATE / 3.0) * fraction

        if snapshots and rng.random() < SNAPSHOT_PROBABILITY:
            opponent.load_state_dict(snapshots[int(rng.integers(len(snapshots)))])
        else:
            opponent.load_state_dict({key: value.detach().clone() for key, value in model.state_dict().items()})
        opponent.eval()
        use_chase = rng.random() < CHASE_PROBABILITY

        for step in range(ROLLOUT_STEPS):
            flat = obs.reshape(args.envs * 2, obs_dim)
            red_obs_np = flat[0::2]
            red_obs = torch.as_tensor(red_obs_np, dtype=torch.float32, device=device)
            blue_obs = torch.as_tensor(flat[1::2], dtype=torch.float32, device=device)

            with torch.no_grad():
                red_actions, log_prob, value = model.act_train(red_obs)
                if use_chase:
                    blue_actions = chase_actions(env.prev_state, 1)
                else:
                    blue_actions = opponent.act(blue_obs, greedy=False).cpu().numpy()

            old_state = copy_state(env.prev_state)
            full_actions = np.empty((args.envs * 2, 3), dtype=np.int64)
            full_actions[0::2] = red_actions.cpu().numpy()
            full_actions[1::2] = blue_actions

            next_obs, base_reward, terminated, truncated = env.step(full_actions.reshape(args.envs, 2, 3))
            state = env.prev_state
            shaping = pressure_and_control_shaping(old_state, state)
            red_rewards = np.asarray(base_reward).reshape(args.envs, 2)[:, 0] + shaping
            errors_recorded += save_error_events(error_path, old_state, state.scored, iteration)

            obs_buf[step] = red_obs
            act_buf[step] = red_actions
            logp_buf[step] = log_prob
            value_buf[step] = value
            reward_buf[step] = torch.as_tensor(red_rewards, dtype=torch.float32, device=device)
            done_raw = np.asarray(terminated | truncated)
            done = done_raw.reshape(args.envs) if done_raw.size == args.envs else done_raw.reshape(args.envs, 2)[:, 0]
            done_buf[step] = torch.as_tensor(done, dtype=torch.float32, device=device)
            obs = next_obs

        with torch.no_grad():
            last_red_obs = torch.as_tensor(obs.reshape(args.envs * 2, obs_dim)[0::2], dtype=torch.float32, device=device)
            _last_logits, last_value = model.logits_and_value(last_red_obs)

        advantages = torch.zeros_like(reward_buf)
        gae = torch.zeros(batch_size, device=device)
        for step in reversed(range(ROLLOUT_STEPS)):
            nonterminal = 1.0 - done_buf[step]
            next_value = last_value if step == ROLLOUT_STEPS - 1 else value_buf[step + 1]
            delta = reward_buf[step] + gamma * next_value * nonterminal - value_buf[step]
            gae = delta + gamma * GAE_LAMBDA * nonterminal * gae
            advantages[step] = gae
        returns = advantages + value_buf

        flat_obs = obs_buf.reshape(-1, obs_dim)
        flat_actions = act_buf.reshape(-1, 3)
        flat_logp = logp_buf.reshape(-1)
        flat_advantages = advantages.reshape(-1)
        flat_returns = returns.reshape(-1)
        flat_advantages = (flat_advantages - flat_advantages.mean()) / (flat_advantages.std() + 1e-8)
        indices = np.arange(ROLLOUT_STEPS * batch_size)
        minibatch_size = max(1, len(indices) // MINIBATCHES)

        model.train()
        for _epoch in range(PPO_EPOCHS):
            rng.shuffle(indices)
            for start in range(0, len(indices), minibatch_size):
                minibatch = torch.as_tensor(indices[start:start + minibatch_size], device=device)
                log_prob, entropy, value = model.evaluate(flat_obs[minibatch], flat_actions[minibatch])
                ratio = (log_prob - flat_logp[minibatch]).exp()
                adv = flat_advantages[minibatch]
                policy_loss = -torch.min(
                    ratio * adv,
                    torch.clamp(ratio, 1.0 - CLIP_COEF, 1.0 + CLIP_COEF) * adv,
                ).mean()
                value_loss = 0.5 * (value - flat_returns[minibatch]).pow(2).mean()
                loss = policy_loss + VALUE_COEF * value_loss - ENTROPY_COEF * entropy.mean()
                optimizer.zero_grad(set_to_none=True)
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), MAX_GRAD_NORM)
                optimizer.step()

        if iteration % SNAPSHOT_EVERY == 0:
            snapshots.append({key: value.detach().cpu().clone() for key, value in model.state_dict().items()})
            if len(snapshots) > SNAPSHOT_LIMIT:
                snapshots.pop(0)

        if iteration == 1 or iteration % args.eval_every == 0 or iteration == args.iters:
            result = evaluate_checkpoint(model, device, args.eval_games, args.stadium, args.tick_skip)
            result.update({
                "version": f"erv-1v1-{iteration}",
                "iterations": iteration,
                "errors_recorded": errors_recorded,
                "training_mode": "ppo_self_play_snapshot_pool",
                "elapsed_seconds": round(time.perf_counter() - started, 2),
            })
            (output / "evaluation-latest.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
            print(
                f"iter={iteration} vs_chase net_goals={result['net_goals']} "
                f"goals={result['goals_for']}:{result['goals_against']} errors={errors_recorded}",
                flush=True,
            )
            if result["net_goals"] > best_net_goals or not (output / "model.pt").exists():
                best_net_goals = result["net_goals"]
                torch.save(model.state_dict(), output / "model.pt")
                metrics_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
                meta = {
                    "version": result["version"],
                    "obs_dim": obs_dim,
                    "n_acts": list(n_acts),
                    "hidden": 256,
                    "pos_coef": [1 / 420, 1 / 200],
                    "goal_x": 370,
                    "stadium": args.stadium,
                    "training_mode": "ppo_self_play_snapshot_pool",
                }
                (output / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    if not (output / "model.pt").exists():
        torch.save(model.state_dict(), output / "model.pt")
        meta = {
            "version": f"erv-1v1-{args.iters}",
            "obs_dim": obs_dim,
            "n_acts": list(n_acts),
            "hidden": 256,
            "pos_coef": [1 / 420, 1 / 200],
            "goal_x": 370,
            "stadium": args.stadium,
            "training_mode": "ppo_self_play_snapshot_pool",
        }
        (output / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    print(f"Training finished. Best net goals vs chase: {best_net_goals}", flush=True)


if __name__ == "__main__":
    main()
