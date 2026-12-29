from __future__ import annotations

import argparse
import json
from pathlib import Path

import torch

from model import Policy


def layer_json(layer: torch.nn.Linear) -> dict:
    return {
        "w": layer.weight.detach().cpu().tolist(),
        "b": layer.bias.detach().cpu().tolist(),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", default="models/model.pt")
    parser.add_argument("--meta", default="models/meta.json")
    parser.add_argument("--out", default="models/policy.json")
    args = parser.parse_args()

    meta = json.loads(Path(args.meta).read_text(encoding="utf-8"))
    model = Policy(meta["obs_dim"], meta["n_acts"], meta.get("hidden", 256))
    state = torch.load(args.checkpoint, map_location="cpu", weights_only=True)
    model.load_state_dict(state)
    model.eval()

    output = {
        "name": "ERV",
        "version": meta.get("version", "unversioned"),
        "obs_dim": int(meta["obs_dim"]),
        "n_acts": meta["n_acts"],
        "hidden": int(meta.get("hidden", 256)),
        "pos_coef": meta.get("pos_coef", [1 / 420, 1 / 200]),
        "goal_x": meta.get("goal_x", 370),
        "trunk0": layer_json(model.trunk0),
        "trunk2": layer_json(model.trunk2),
        "head_x": layer_json(model.head_x),
        "head_y": layer_json(model.head_y),
        "head_k": layer_json(model.head_k),
    }
    target = Path(args.out)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(output, separators=(",", ":")), encoding="utf-8")
    print(f"Exported live policy: {target}")


if __name__ == "__main__":
    main()
