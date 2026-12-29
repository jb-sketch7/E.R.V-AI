# ERV — HaxBall 1v1 AI

A separate HaxBall 1v1 project. The old ERV bot and ERV-APP are not modified.

## Web panel

Open the deployed Render page, paste an existing HaxBall room link, and configure the bot's name, avatar, country flag, and optional room password.

Press **Entrar con ERV** to join. The chat box sends the text you enter as ERV's chat message. **Salir de la sala** disconnects the bot.

The link must be a HaxBall URL containing the room code in its `c=` query parameter.

**Keep the browser tab open while ERV is connected.** The bot's HaxBall client, WebRTC connection, movement and chat run in the browser. Render serves the page; the browser connects to the HaxBall signaling proxy and establishes the WebRTC session itself.

Use ERV only in private or practice rooms where the host allows it. Do not use it in public ranked rooms.

## Architecture

- **Browser client:** the official node-haxball browser API handles room joining, identity, WebRTC, player input and chat.
- **Signaling proxy:** the browser connects through the node-haxball public proxy (`node-haxball.onrender.com`), which is awakened before each first connection attempt.
- **Movement:** a lightweight predictive-interception and pressure baseline runs on browser game ticks.
- **Training code:** the repository includes a separate PPO/self-play training experiment; its weights are not currently wired into this browser controller.

## Current limitations

- The browser client has been deployed with the same external node-haxball signaling proxy and Cloudflare STUN configuration used by the previous working ERV browser client. A successful join to a real room must still be confirmed with a user-owned private test room.
- Some rooms may reject automated clients, require CAPTCHA, be full, be password-protected, or be unreachable due to host/network WebRTC restrictions.
- The current browser movement logic is a baseline, not a verified competitive model. No win-rate or champion claim is made.

## Local run

Requires Node.js 20+.

    npm install
    npm start

Open http://localhost:10000.
