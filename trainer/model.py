from __future__ import annotations

from collections.abc import Sequence

import torch
from torch import nn
from torch.distributions import Categorical


class Policy(nn.Module):
    """Small actor-critic policy compatible with HaxballGym's discrete 1v1 action space."""

    def __init__(
        self,
        obs_dim: int,
        n_acts: Sequence[int] = (3, 3, 2),
        hidden: int = 256,
    ) -> None:
        super().__init__()
        self.n_acts = tuple(int(x) for x in n_acts)
        self.trunk0 = nn.Linear(obs_dim, hidden)
        self.trunk2 = nn.Linear(hidden, hidden)
        self.head_x = nn.Linear(hidden, self.n_acts[0])
        self.head_y = nn.Linear(hidden, self.n_acts[1])
        self.head_k = nn.Linear(hidden, self.n_acts[2])
        self.value = nn.Linear(hidden, 1)

    def logits_and_value(self, obs: torch.Tensor):
        hidden = torch.tanh(self.trunk0(obs))
        hidden = torch.tanh(self.trunk2(hidden))
        logits = (self.head_x(hidden), self.head_y(hidden), self.head_k(hidden))
        return logits, self.value(hidden).squeeze(-1)

    def act_train(self, obs: torch.Tensor):
        logits, value = self.logits_and_value(obs)
        distributions = [Categorical(logits=item) for item in logits]
        actions = torch.stack([dist.sample() for dist in distributions], dim=-1)
        log_prob = sum(dist.log_prob(actions[:, i]) for i, dist in enumerate(distributions))
        return actions, log_prob, value

    def evaluate(self, obs: torch.Tensor, actions: torch.Tensor):
        logits, value = self.logits_and_value(obs)
        distributions = [Categorical(logits=item) for item in logits]
        log_prob = sum(dist.log_prob(actions[:, i]) for i, dist in enumerate(distributions))
        entropy = sum(dist.entropy() for dist in distributions)
        return log_prob, entropy, value

    @torch.no_grad()
    def act(self, obs: torch.Tensor, greedy: bool = True) -> torch.Tensor:
        logits, _ = self.logits_and_value(obs)
        if greedy:
            return torch.stack([item.argmax(dim=-1) for item in logits], dim=-1)
        return torch.stack([Categorical(logits=item).sample() for item in logits], dim=-1)
