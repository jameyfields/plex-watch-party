import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = Number(process.env.PORT || 3000);
const PLEX_URL = (process.env.PLEX_URL || '').replace(/\/+$/, '');
const PLEX_TOKEN = process.env.PLEX_TOKEN || '';
const CLIENT_ID = process.env.PLEX_CLIENT_ID || 'plex-watch-party-quest-1';
const MAX_VIDEO_BITRATE = process.env.MAX_VIDEO_BITRATE ?? '12000';
const VIDEO_RESOLUTION = process.env.VIDEO_RESOLUTION ?? '1920x1080';
const PLEX_PRODUCT = 'Plex Watch Party';

// Ask Plex for an HLS (MPEG-TS) stream with H.264 video and AAC audio.
// Quest 2 browsers decode H.264/AAC well. Plex will transcode only what it must.
const PROFILE_EXTRA =
  'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac)';

function plexHeaders(extra = {}) {
  return {
    'X-Plex-Token': PLEX_TOKEN,
    'X-Plex-Product': PLEX_PRODUCT,
    'X-Plex-Version': '1.0.0',
    'X-Plex-Client-Identifier': CLIENT_ID,
    'X-Plex-Platform': 'Chrome',
    'X-Plex-Client-Profile-Extra': PROFILE_EXTRA,
    Accept: 'application/json',
    ...extra,
  };
}

function plexUrl(pathname, query) {
  const url = new URL(PLEX_URL + pathname);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
    }
  }
  url.searchParams.set('X-Plex-Token', PLEX_TOKEN);
  return url;
}

async function plexJson(pathname, query) {
  const res = await fetch(plexUrl(pathname, query), {
    headers: plexHeaders(),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Plex returned HTTP ${res.status} for ${pathname}`);
  const data = await res.json();
  return data.MediaContainer ?? data;
}

function requirePlex(req, res, next) {
  if (!PLEX_URL || !PLEX_TOKEN) {
    res.status(503).json({
      error:
        'PLEX_URL and PLEX_TOKEN are not set. Add them in the stack environment variables and restart the container.',
    });
    return;
  }
  next();
}

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer);

// ---------------------------------------------------------------------------
// Plex API (server side only, so the token never reaches the headset)
// ---------------------------------------------------------------------------

app.get('/api/status', async (req, res) => {
  if (!PLEX_URL || !PLEX_TOKEN) {
    res.json({ configured: false, ok: false });
    return;
  }
  try {
    const r = await fetch(plexUrl('/library/sections'), {
      headers: plexHeaders(),
      signal: AbortSignal.timeout(5000),
    });
    res.json({ configured: true, ok: r.ok, status: r.status });
  } catch (e) {
    res.json({ configured: true, ok: false, error: e.message });
  }
});

app.get('/api/libraries', requirePlex, async (req, res) => {
  try {
    const mc = await plexJson('/library/sections');
    const libraries = (mc.Directory || [])
      .filter((d) => d.type === 'movie' || d.type === 'show')
      .map((d) => ({ key: String(d.key), title: d.title, type: d.type }));
    res.json({ libraries });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/libraries/:key/items', requirePlex, async (req, res) => {
  try {
    const key = encodeURIComponent(req.params.key);
    const section = await plexJson(`/library/sections/${key}`);
    const type = section.type === 'show' ? 'show' : 'movie';
    const mc = await plexJson(`/library/sections/${key}/all`, {
      type: type === 'show' ? 4 : 1,
    });
    const items = (mc.Metadata || []).map((m) => {
      let title = m.title || 'Untitled';
      if (type === 'show') {
        const se = [
          m.parentIndex != null ? 'S' + String(m.parentIndex).padStart(2, '0') : '',
          m.index != null ? 'E' + String(m.index).padStart(2, '0') : '',
        ].join('');
        title = `${m.grandparentTitle || 'Show'} ${se}${se ? ' · ' : ''}${m.title || ''}`.trim();
      }
      return {
        ratingKey: String(m.ratingKey),
        title,
        year: m.year || null,
        duration: m.duration || null,
      };
    });
    res.json({
      library: { key: String(section.key), title: section.title, type },
      items,
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/thumb/:ratingKey', requirePlex, async (req, res) => {
  try {
    const ratingKey = encodeURIComponent(req.params.ratingKey);
    const url = plexUrl(`/library/metadata/${ratingKey}/thumb`);
    const upstream = await fetch(url, {
      headers: plexHeaders({ Accept: 'image/*' }),
      signal: AbortSignal.timeout(15000),
    });
    if (!upstream.ok || !upstream.body) {
      res.status(404).end();
      return;
    }
    res.set('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=3600');
    Readable.fromWeb(upstream.body).pipe(res);
  } catch {
    res.status(404).end();
  }
});

// Creates a Plex HLS transcode session for one headset and returns the URL
// of the master playlist through our /plex proxy.
app.get('/api/stream/:ratingKey', requirePlex, async (req, res) => {
  try {
    const ratingKey = String(req.params.ratingKey || '').replace(/[^0-9A-Za-z-]/g, '');
    if (!ratingKey) {
      res.status(400).json({ error: 'Bad rating key.' });
      return;
    }
    const session = crypto.randomUUID();
    const q = {
      path: `/library/metadata/${ratingKey}`,
      mediaIndex: '0',
      partIndex: '0',
      protocol: 'hls',
      directPlay: '0',
      directStream: '1',
      videoCodec: 'h264',
      audioCodec: 'aac',
      maxVideoBitrate: MAX_VIDEO_BITRATE,
      videoResolution: VIDEO_RESOLUTION,
      fastSeek: '1',
      session,
    };
    const decisionUrl = plexUrl('/video/:/transcode/universal/decision', q);
    const decision = await fetch(decisionUrl, {
      headers: plexHeaders({ 'X-Plex-Session-Identifier': session }),
      signal: AbortSignal.timeout(20000),
    });
    if (!decision.ok) {
      const text = await decision.text().catch(() => '');
      throw new Error(
        `Plex could not start the stream (HTTP ${decision.status}). ${text.slice(0, 200)}`
      );
    }
    const query = new URLSearchParams(q).toString();
    res.json({
      url: `/plex/video/:/transcode/universal/start.m3u8?${query}`,
      session,
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Generic read-only proxy to Plex. The HLS master playlist, media playlists
// and video segments all use paths relative to this prefix, so no rewriting
// is needed. The token is added here.
app.all('/plex/*', requirePlex, async (req, res) => {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  try {
    const rest = req.params[0] || '';
    const rawQuery = req.originalUrl.includes('?')
      ? req.originalUrl.slice(req.originalUrl.indexOf('?') + 1)
      : '';
    const incoming = new URLSearchParams(rawQuery);
    const target = new URL(`${PLEX_URL}/${rest}`);
    for (const [k, v] of incoming) target.searchParams.append(k, v);
    target.searchParams.set('X-Plex-Token', PLEX_TOKEN);

    const headers = plexHeaders({
      'X-Plex-Session-Identifier': incoming.get('session') || CLIENT_ID,
    });
    delete headers.Accept;
    if (req.headers.range) headers.Range = req.headers.range;

    const upstream = await fetch(target, { headers, signal: controller.signal });
    res.status(upstream.status);
    for (const h of ['content-type', 'accept-ranges', 'content-range', 'cache-control']) {
      const v = upstream.headers.get(h);
      if (v) res.set(h, v);
    }
    if (!upstream.body) {
      res.end();
      return;
    }
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ error: 'Plex stream request failed.' });
    else res.end();
  }
});

// hls.js is served from node_modules so the headset needs no internet access.
app.get('/vendor/hls.min.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js'));
});

app.use(express.static(PUBLIC_DIR));

// ---------------------------------------------------------------------------
// Rooms and synchronized playback
// ---------------------------------------------------------------------------

/** @type {Map<string, {code:string, media:{ratingKey:string,title:string,durationMs:number|null}, playing:boolean, position:number, baseTime:number, members:Map<string,string>}>} */
const rooms = new Map();

function generateCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from(
      { length: 4 },
      () => alphabet[crypto.randomInt(alphabet.length)]
    ).join('');
  } while (rooms.has(code));
  return code;
}

function cleanText(value, max) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function maxPosition(room) {
  const ms = room.media.durationMs;
  return ms && ms > 0 ? Math.max(0, ms / 1000 - 0.25) : Infinity;
}

function clampPosition(room, pos) {
  const p = Number(pos);
  return Math.max(0, Math.min(Number.isFinite(p) ? p : 0, maxPosition(room)));
}

function currentPosition(room) {
  const raw = room.playing
    ? room.position + (Date.now() - room.baseTime) / 1000
    : room.position;
  return clampPosition(room, raw);
}

function snapshot(room) {
  return {
    code: room.code,
    media: room.media,
    playing: room.playing,
    position: room.position,
    baseTime: room.baseTime,
    serverTime: Date.now(),
    members: [...room.members.values()],
  };
}

async function stopTranscode(session) {
  if (!PLEX_URL || !PLEX_TOKEN || !session) return;
  try {
    await fetch(plexUrl('/video/:/transcode/universal/stop', { session }), {
      headers: plexHeaders({ 'X-Plex-Session-Identifier': session }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    /* best effort */
  }
}

function getRoomForSocket(socket) {
  const code = socket.data.roomCode;
  if (!code) return null;
  const room = rooms.get(code);
  if (!room || room.members.get(socket.id) === undefined) return null;
  return room;
}

io.on('connection', (socket) => {
  socket.data.sessions = new Set();

  socket.on('create-room', (payload, ack) => {
    if (typeof ack !== 'function') ack = () => {};
    const p = payload || {};
    const media = p.media || {};
    const ratingKey = cleanText(media.ratingKey, 40).replace(/[^0-9A-Za-z-]/g, '');
    if (!ratingKey) {
      ack({ error: 'Missing video.' });
      return;
    }
    const name = cleanText(p.name, 24) || 'Guest';
    const durationMs =
      Number.isFinite(Number(media.durationMs)) && Number(media.durationMs) > 0
        ? Number(media.durationMs)
        : null;
    const code = generateCode();
    const room = {
      code,
      media: { ratingKey, title: cleanText(media.title, 140) || 'Video', durationMs },
      playing: false,
      position: 0,
      baseTime: Date.now(),
      members: new Map([[socket.id, name]]),
    };
    rooms.set(code, room);
    socket.data.roomCode = code;
    socket.join(code);
    ack({ ok: true, code, state: snapshot(room) });
  });

  socket.on('join-room', (payload, ack) => {
    if (typeof ack !== 'function') ack = () => {};
    const p = payload || {};
    const code = cleanText(p.code, 8).toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      ack({ error: 'Room not found. Check the code and try again.' });
      return;
    }
    const name = cleanText(p.name, 24) || 'Guest';
    // Leave any previous room first.
    const previous = getRoomForSocket(socket);
    if (previous && previous.code !== code) {
      previous.members.delete(socket.id);
      socket.leave(previous.code);
      if (previous.members.size === 0) rooms.delete(previous.code);
      else io.to(previous.code).emit('members', [...previous.members.values()]);
    }
    room.members.set(socket.id, name);
    socket.data.roomCode = code;
    socket.join(code);
    ack({ ok: true, state: snapshot(room) });
    io.to(code).emit('members', [...room.members.values()]);
  });

  socket.on('transcode-start', (payload) => {
    const session = cleanText((payload || {}).session, 80);
    if (session) socket.data.sessions.add(session);
  });

  socket.on('play', () => {
    const room = getRoomForSocket(socket);
    if (!room) return;
    if (!room.playing) {
      room.position = currentPosition(room);
      room.playing = true;
      room.baseTime = Date.now();
    }
    io.to(room.code).emit('sync', snapshot(room));
  });

  socket.on('pause', () => {
    const room = getRoomForSocket(socket);
    if (!room) return;
    if (room.playing) {
      room.position = currentPosition(room);
      room.playing = false;
      room.baseTime = Date.now();
    }
    io.to(room.code).emit('sync', snapshot(room));
  });

  socket.on('seek', (payload) => {
    const room = getRoomForSocket(socket);
    if (!room) return;
    room.position = clampPosition(room, (payload || {}).position);
    room.baseTime = Date.now();
    io.to(room.code).emit('sync', snapshot(room));
  });

  socket.on('disconnect', () => {
    for (const session of socket.data.sessions) stopTranscode(session);
    const room = getRoomForSocket(socket);
    if (!room) return;
    room.members.delete(socket.id);
    if (room.members.size === 0) {
      rooms.delete(room.code);
    } else {
      io.to(room.code).emit('members', [...room.members.values()]);
    }
  });
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Plex Watch Party is running on http://0.0.0.0:${PORT}`);
  if (!PLEX_URL || !PLEX_TOKEN) {
    console.warn('PLEX_URL and PLEX_TOKEN are not set. Browsing is disabled until they are set.');
  }
});
