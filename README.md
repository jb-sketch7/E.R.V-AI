# ERV — HaxBall 1v1 AI

A new, isolated HaxBall 1v1 project. The old ERV bot is not modified.

## Architecture

- **Simulation/training:** HaxballGym (haxballgym) with a native Rust physics engine, PPO, self-play and frozen-opponent snapshots.
- **Live room:** Node.js + node-haxball; one private 1v1 room and one ERV player.
- **Dashboard:** Express web app for room status, training status, model version and metrics.
- **Model registry:** a separate Git branch named model-registry. Training runs publish models/policy.json, models/metrics.json, and models/error-memory.jsonl there. The live room checks for new policies without requiring a web-service redeploy.
- **Training runner:** GitHub Actions, started manually at first. This keeps long CPU jobs out of the public web process.

## What is implemented

- 1v1 only.
- Goal-relative 16-feature observation compatible with HaxballGym's default observation layout.
- Neural policy format with a deterministic JavaScript inference path.
- A fallback predictive-interception / pressure controller when no trained checkpoint is available.
- Pressure behavior: close distance to an opponent controlling the ball, contest the ball and turn a recovery into an attack.
- PPO + GAE, opponent snapshots, scripted baseline evaluation and basic failure-event logging.
- Dashboard and health endpoint.

## Important status

The initial commit is an engineering baseline, not a trained champion. A training workflow must complete and its checkpoint must pass evaluation before it should be called competitive. There is no guarantee of beating every human opponent.

## Run locally

Requires Node.js 20+ and Python 3.12+.

    npm install
    npm start

Open http://localhost:10000.

For a real HaxBall room, set HEADLESS_TOKEN in the environment (never commit it). Generate one from the official HaxBall headless-token page. Optional variables: ROOM_NAME, ROOM_PASS, MODEL_URL, TICK_SKIP.

## Training

    python -m pip install -e .
    python trainer/train.py --iters 400 --envs 32 --stadium classic
    python trainer/export_policy.py --checkpoint models/model.pt --out models/policy.json
    python trainer/evaluate.py --checkpoint models/model.pt --games 256

The GitHub Actions workflow provides the same flow and publishes model artifacts to model-registry.

## License and third-party components

The HaxballGym engine and room bridge are external dependencies. See THIRD_PARTY_NOTICES.md and the upstream project's MIT license. HaxBall itself is a separate game and this project is not affiliated with its creator.
