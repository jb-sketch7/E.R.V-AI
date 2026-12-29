# ERV — HaxBall 1v1 AI

A separate HaxBall 1v1 bot project. The old ERV bot and ERV-APP are not modified.

## Web panel

Open the deployed Render page, paste an existing HaxBall room link, and configure:
- Bot display name
- Avatar
- Country flag
- Optional room password

Press **Entrar con ERV** to connect. The chat box sends the exact text entered from ERV into the connected HaxBall room. **Salir de la sala** disconnects it.

The room link must be a HaxBall URL containing a room code in the `c=` query parameter. The service uses node-haxball's client-room API; joining an existing room does not require a room-host token. CAPTCHA-protected rooms may still require a client token and are not automatically bypassed.

Use the bot only in private or practice rooms with the host's permission. Do not use it in public ranked rooms.

## Architecture

- **Live room:** Node.js + node-haxball client connection; ERV joins an existing room as a player.
- **Dashboard:** Express app with room join/leave and chat controls.
- **Brain:** Predictive interception fallback and optional policy inference from the model registry.
- **Training:** GitHub Actions PPO/self-play workflow, separate from the live web process.

## Current limitations

- This initial client integration is a baseline; it needs a real-room test for WebRTC connectivity, room-specific behavior, and control orientation.
- Some rooms may reject bots, require a CAPTCHA token, or block automated clients.
- A published training checkpoint is not currently guaranteed to exist. The page reports neither a champion status nor a guaranteed win rate.

## Local run

Requires Node.js 20+.

    npm install
    npm start

Open http://localhost:10000.
