# Plex Watch Party for Meta Quest

A small web app for family movie nights on Meta Quest 2 headsets.

- One person picks a movie or TV episode from your Plex library and gets a 4-letter room code.
- Everyone else opens the same web page in the Meta Quest Browser and joins with the code.
- Play, pause, seek and ±10 second steps stay in sync on all headsets.
- Video comes from your Plex server through this app. The Plex token stays on the server.

It runs in a Docker container, so you can deploy it as a stack in Portainer.

## How it works

1. The app talks to your Plex server on the server side (browse libraries, start an HLS stream for each headset).
2. A small web page connects to the app with WebSockets. The server keeps the room state: which video, playing or paused, and where.
3. Each headset plays the video with hls.js (H.264/AAC) and checks its position against the room every second, then corrects small drift.
4. No app install or sideloading is needed. Meta Quest Browser is Chromium-based and runs the page on a large panel in VR.

## What you need

- Docker with Portainer on a server (you have this).
- Your Plex server URL and token.
- 4 Quest 2 headsets on the same network (or VPN) that can reach the app.
- Enough Plex server power for the streams. Each headset opens its own Plex stream. H.264 files are copied cheaply. Other codecs are transcoded to H.264/AAC at up to 1080p / 12 Mbps by default. You can lower this with `VIDEO_RESOLUTION` and `MAX_VIDEO_BITRATE`.

## 1. Get your Plex URL and token

- **Plex URL**: the address of your Plex Media Server as seen from the Docker host, for example `http://192.168.1.50:32400`. If Plex runs on a different machine, use that machine's LAN IP.
- **Plex token**:
  1. Sign in at <https://app.plex.tv>.
  2. Open any movie or episode, click **...** → **Get Info** → **View XML**.
  3. In the new tab, copy the value after `X-Plex-Token=` in the address bar.

Test it from the Docker host:

```bash
curl "http://YOUR-PLEX-IP:32400/library/sections?X-Plex-Token=YOUR-TOKEN"
```

You should get XML with your libraries.

## 2. Deploy with Portainer

### Option A: Portainer builds from the GitHub repository (recommended, easiest)

The code is in a public GitHub repository: <https://github.com/jameyfields/plex-watch-party>. It contains no secrets; you add your Plex token in Portainer.

1. In Portainer: **Stacks** → **Add stack**. Name it `plex-watch-party`.
2. Choose **Repository**, paste `https://github.com/jameyfields/plex-watch-party`, branch `main`, Compose path `docker-compose.yml`.
3. Under **Environment variables**, add:
   - `PLEX_URL` = `http://192.168.1.50:32400`
   - `PLEX_TOKEN` = your token
   - Optional: `MAX_VIDEO_BITRATE` (default `12000`), `VIDEO_RESOLUTION` (default `1920x1080`), `PORT` (default `3000`)
4. Click **Deploy the stack**. Portainer builds the image and starts the container.

To update later, click **Pull and redeploy** in the stack. For automatic updates, turn on **GitOps updates** / automatic updates for the stack and pick **Polling** (check the repo every few minutes) or **Webhook** (copy the URL Portainer shows and add it as a webhook in GitHub: repository → **Settings** → **Webhooks**).

### Option B: Build on the Docker host, then use Portainer

Copy this folder to the server and run:

```bash
docker compose up -d --build
```

The container then shows up in Portainer under Containers (and as the `watch-party` stack).

### Option C: Prebuilt image in Portainer Web editor

Build and push the image to a registry you use (`docker build -t YOURNAME/plex-watch-party:latest .`, `docker push ...`). Then add a stack in Portainer with the Web editor and replace `build: .` by `image: YOURNAME/plex-watch-party:latest`.

## 3. Use it on the Quest 2 headsets

1. Connect each Quest 2 to the same Wi-Fi/VPN as the server.
2. Open **Browser** and go to `http://SERVER-IP:3000` (use the server's LAN IP and the port you picked).
3. **First person**: type your name, pick a library and tap a movie or episode. The room opens and shows a 4-letter code at the top.
4. **Everyone else**: type a name, type the 4-letter code, tap **Join**.
5. Tap **▶** on any headset. All headsets start together. Pause, seek, and ±10 s steps also apply to everyone, from any headset.
6. If a headset shows **Tap to start**, tap the button once. Browsers need one tap before they can play video with sound.

Bookmark the page on each headset so it is easy to find next time.

## Notes and limits

- **No login.** Anyone who can reach the site and knows the room code can join. Keep it on your LAN or VPN. Do not expose it to the internet as is.
- **Rooms are in memory.** A container restart clears rooms. When the last person leaves a room, the room and its Plex transcode sessions are stopped.
- **Subtitles and audio track choice** are not supported.
- **If playback stutters or Plex CPU is high**: lower `MAX_VIDEO_BITRATE` (for example `8000` or `6000`) and `VIDEO_RESOLUTION` (for example `1280x720`), enable hardware transcoding in Plex, and use wired Ethernet for the Plex server.
- **Sync accuracy** is typically within a few tenths of a second on a LAN. Each headset corrects drift every second.
- **VR view**: the Quest Browser shows the page on a large floating screen in VR, or in passthrough. The video is a normal 2D video. 3D/180° VR video is not supported.

## Run without Docker (for development)

```bash
npm install
PLEX_URL=http://127.0.0.1:32400 PLEX_TOKEN=your-token npm start
```

Open <http://localhost:3000>.

Environment variables:

| Name | Default | Meaning |
| --- | --- | --- |
| `PLEX_URL` | (required) | Base URL of your Plex server, no trailing slash |
| `PLEX_TOKEN` | (required) | Plex authentication token |
| `PORT` | `3000` | Port the web app listens on |
| `MAX_VIDEO_BITRATE` | `12000` | Max stream bitrate in kbps |
| `VIDEO_RESOLUTION` | `1920x1080` | Max transcode resolution |
