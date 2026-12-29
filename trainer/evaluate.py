from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch
from haxballgym import BLUE, RED, make_default_env

from model import Policy


def chase_actions(state, player_index: int) -> np.ndarray:
    ball = state.ball_pos
    player = state.player_pos[:, player_index, :]
    delta = ball - player
    dx = np.where(delta[:, 0] > 0.33, 2, np.where(delta[:, 0] < -0.33, 0, 1))
    dy = np.where(delta[:, 1] > 0.33, 2, np.where(delta[:, 1] < -0.33, 0, 1))
    near = (np.linalg.norm(delta, axis=-1) < 34).astype(np.int64)
    return np.stack([dx, dy, near], axis=-1).astype(np.int64)


@torch.no_grad()
def evaluate(checkpoint: str, games: int, steps: int, stadium: str | None, meta_path: str) -> dict:
    meta = json.loads(Path(meta_path).read_text(encoding="utf-8"))
    model = Policy(meta["obs_dim"], meta["n_acts"], meta.get("hidden", 256))
    model.load_state_dict(torch.load(checkpoint, map_location="cpu", weights_only=True))
    model.eval()

    env = make_default_env(games, 1, 1, stadium=stadium)
    obs = env.reset()
    red_goals = np.zeros(games, dtype=np.int32)
    blue_goals = np.zeros(games, dtype=np.int32)
    red_index = np.arange(games) * 2
    blue_index = red_index + 1

    for _ in range(steps):
        flat = obs.reshape(games * 2, obs.shape[-1])
        red_obs = torch.as_tensor(flat[red_index], dtype=torch.float32)
        red_action = model.act(red_obs, greedy=True).cpu().numpy()
        actions = np.empty((games * 2, 3), dtype=np.int64)
        actions[red_index] = red_action
        actions[blue_index] = chase_actions(env.prev_state, 1)
        obs, _reward, _term, _trunc = env.step(actions.reshape(games, 2, 3))
        scored = env.prev_state.scored
        red_goals += (scored == BLUE).astype(np.int32)
        blue_goals += (scored == RED).astype(np.int32)

    wins = int((red_goals > blue_goals).sum())
    losses = int((red_goals < blue_goals).sum())
    draws = games - wins - losses
    return {
        "games": games,
        "wins": wins,
        "losses": losses,
        "draws": draws,
        "win_rate": wins / max(1, games),
        "net_goals": int(red_goals.sum() - blue_goals.sum()),
        "goals_for": int(red_goals.sum()),
        "goals_against": int(blue_goals.sum()),
        "stadium": stadium or "classic",
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", default="models/model.pt")
    parser.add_argument("--games", type=int, default=128)
    parser.add_argument("--steps", type=int, default=400)
    parser.add_argument("--stadium", default="classic")
    parser.add_argument("--out", default="models/evaluation.json")
    parser.add_argument("--meta", default="models/meta.json")
    args = parser.parse_args()
    result = evaluate(args.checkpoint, args.games, args.steps, args.stadium, args.meta)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
