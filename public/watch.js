(function () {
  'use strict';

  var NAME_KEY = 'pwp-name';
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const video = $('video');
  const seek = $('seek');

  const socket = io({ reconnectionDelayMax: 3000 });
  let roomCode = (params.get('room') || '').toUpperCase();
  const createKey = params.get('create');
  const createTitle = params.get('title') || 'Video';
  const createDur = Number(params.get('dur') || 0);

  let state = null;          // latest snapshot from the server
  let serverOffset = 0;      // server clock minus local clock, in ms
  let joined = false;
  let hls = null;
  let hlsRecoveries = 0;
  let loadedRatingKey = null;
  let duration = createDur > 0 ? createDur / 1000 : 0;
  let dragging = false;
  let unlocked = false;
  let endedShown = false;

  function getName() {
    return (localStorage.getItem(NAME_KEY) || '').trim();
  }
  function saveName(v) {
    localStorage.setItem(NAME_KEY, v);
  }
  function fmt(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  }
  function setConn(text, cls) {
    const el = $('conn');
    el.textContent = text;
    el.className = 'conn' + (cls ? ' ' + cls : '');
  }
  function joinError(msg) {
    const el = $('join-error');
    el.textContent = msg;
    el.hidden = false;
  }

  // -------------------------------------------------------------------------
  // Join / create flow
  // -------------------------------------------------------------------------

  function askForName(buttonLabel, onSubmit) {
    const overlay = $('join-overlay');
    overlay.hidden = false;
    $('join-btn').textContent = buttonLabel;
    const input = $('join-name');
    input.value = getName();
    $('join-error').hidden = true;
    const submit = () => {
      const v = input.value.trim() || 'Guest';
      saveName(v);
      $('join-error').hidden = true;
      onSubmit(v);
    };
    $('join-btn').onclick = submit;
    input.onkeydown = (e) => {
      if (e.key === 'Enter') submit();
    };
    setTimeout(() => input.focus(), 60);
  }

  function beginJoin() {
    const who = getName();
    if (who) doJoin(who);
    else askForName('Join', doJoin);
  }

  function doJoin(who) {
    socket.emit('join-room', { code: roomCode, name: who }, (res) => {
      if (!res || res.error) {
        askForName('Try again', doJoin);
        joinError((res && res.error) || 'Could not join the room.');
        return;
      }
      joined = true;
      $('join-overlay').hidden = true;
      applyState(res.state, true);
    });
  }

  function beginCreate() {
    const who = getName();
    if (who) doCreate(who);
    else askForName('Start watching', doCreate);
  }

  function doCreate(who) {
    const media = {
      ratingKey: createKey,
      title: createTitle,
      durationMs: createDur > 0 ? createDur : null,
    };
    socket.emit('create-room', { name: who, media: media }, (res) => {
      if (!res || res.error) {
        askForName('Try again', doCreate);
        joinError((res && res.error) || 'Could not create the room.');
        return;
      }
      roomCode = res.code;
      joined = true;
      history.replaceState(null, '', '/watch.html?room=' + res.code);
      $('join-overlay').hidden = true;
      applyState(res.state, true);
    });
  }

  function rejoin() {
    socket.emit('join-room', { code: roomCode, name: getName() || 'Guest' }, (res) => {
      if (res && res.state) {
        applyState(res.state, false);
        setConn('Connected', 'ok');
      } else {
        setConn('Room closed', 'bad');
      }
    });
  }

  socket.on('connect', () => {
    setConn('Connected', 'ok');
    if (joined && roomCode) {
      rejoin();
    } else if (roomCode) {
      beginJoin();
    } else if (createKey) {
      beginCreate();
    } else {
      showError('No room code was given. Go back to the library and start again.');
    }
  });

  socket.on('disconnect', () => setConn('Reconnecting…', 'bad'));

  socket.on('sync', (snap) => applyState(snap, false));

  socket.on('members', (members) => {
    if (state) state.members = members;
    renderMembers(members);
  });

  // -------------------------------------------------------------------------
  // Playback synchronization
  // -------------------------------------------------------------------------

  function updateOffset(serverTime) {
    if (typeof serverTime === 'number') serverOffset = serverTime - Date.now();
  }

  function expectedPosition(st) {
    if (!st) return 0;
    const now = Date.now() + serverOffset;
    const raw = st.playing ? st.position + (now - st.baseTime) / 1000 : st.position;
    return Math.max(0, Math.min(raw, duration || raw));
  }

  function applyState(st, full) {
    if (!st) return;
    state = st;
    updateOffset(st.serverTime);
    $('title').textContent = st.media.title;
    $('room-code').textContent = st.code;
    renderMembers(st.members);
    renderPlayButton();

    if (full || loadedRatingKey !== st.media.ratingKey) {
      if (st.media.durationMs) duration = st.media.durationMs / 1000;
      loadMedia(st.media);
    } else {
      if (expectedPosition(state) < duration - 1.5) hideEnded();
      syncNow(true);
    }
  }

  async function loadMedia(media) {
    loadedRatingKey = media.ratingKey;
    $('error-overlay').hidden = true;
    hideEnded();
    setConn('Starting the Plex stream…');
    try {
      if (hls) {
        hls.destroy();
        hls = null;
      }
      hlsRecoveries = 0;
      const res = await fetch('/api/stream/' + encodeURIComponent(media.ratingKey));
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) {
        throw new Error(data.error || 'Could not start the Plex stream (HTTP ' + res.status + ').');
      }
      if (data.session) socket.emit('transcode-start', { session: data.session });
      const url = data.url;

      if (window.Hls && window.Hls.isSupported()) {
        hls = new Hls({
          enableWorker: true,
          backBufferLength: 30,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          fragLoadingMaxRetry: 6,
          manifestLoadingMaxRetry: 3,
        });
        hls.on(Hls.Events.ERROR, (_evt, d) => {
          if (!d.fatal) return;
          if (d.type === Hls.ErrorTypes.NETWORK_ERROR && hlsRecoveries < 4) {
            hlsRecoveries++;
            hls.startLoad();
            return;
          }
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR && hlsRecoveries < 4) {
            hlsRecoveries++;
            hls.recoverMediaError();
            return;
          }
          showError('Playback failed: ' + d.details);
        });
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          setConn('Connected', 'ok');
          syncNow(true);
        });
        hls.loadSource(url);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url;
        video.addEventListener(
          'loadedmetadata',
          () => {
            setConn('Connected', 'ok');
            syncNow(true);
          },
          { once: true }
        );
      } else {
        throw new Error('This browser cannot play HLS video.');
      }
    } catch (e) {
      showError((e && e.message) || String(e));
    }
  }

  function syncNow(force) {
    if (!state || dragging) return;
    if (video.readyState < 1) return;
    const target = expectedPosition(state);

    if (state.playing) {
      if (video.ended && Math.abs(duration - target) < 1.5) return;
      const drift = video.currentTime - target;
      if (force || Math.abs(drift) > 1.0) {
        try {
          video.currentTime = target;
        } catch (_) {
          /* not seekable yet */
        }
      }
      if (video.paused) {
        const p = video.play();
        if (p && p.catch) {
          p.catch(() => {
            if (!unlocked) $('start-overlay').hidden = false;
          });
        }
      }
    } else {
      if (!video.paused) video.pause();
      const drift = video.currentTime - target;
      if (force || Math.abs(drift) > 0.4) {
        try {
          video.currentTime = target;
        } catch (_) {
          /* not seekable yet */
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // UI
  // -------------------------------------------------------------------------

  function renderPlayButton() {
    $('play-btn').textContent = state && state.playing ? '⏸' : '▶';
  }
  function renderMembers(members) {
    $('members').textContent = Array.isArray(members) ? members.join(' · ') : '';
  }
  function renderTime() {
    const cur = dragging ? Number(seek.value) : video.currentTime || 0;
    const dur = duration || 0;
    $('time').textContent = fmt(cur) + ' / ' + fmt(dur);
    if (!dragging) {
      const max = dur > 0 ? dur : 0;
      seek.max = String(max || 1);
      seek.value = String(Math.min(cur, max || 1));
    }
  }
  function showError(msg) {
    $('error-msg').textContent = msg;
    $('error-overlay').hidden = false;
    setConn('Stream error', 'bad');
  }
  function showEnded() {
    endedShown = true;
    $('ended-overlay').hidden = false;
  }
  function hideEnded() {
    if (endedShown || !$('ended-overlay').hidden) {
      endedShown = false;
      $('ended-overlay').hidden = true;
    }
  }

  $('play-btn').addEventListener('click', () => {
    if (!state) return;
    unlocked = true;
    if (state.playing) socket.emit('pause');
    else socket.emit('play');
  });

  function nudge(delta) {
    if (!state) return;
    const base = dragging ? Number(seek.value) : expectedPosition(state);
    const max = duration || base;
    const pos = Math.max(0, Math.min(base + delta, max));
    hideEnded();
    socket.emit('seek', { position: pos });
  }
  $('back-btn').addEventListener('click', () => nudge(-10));
  $('fwd-btn').addEventListener('click', () => nudge(10));

  seek.addEventListener('input', () => {
    dragging = true;
    renderTime();
  });
  seek.addEventListener('change', () => {
    const pos = Number(seek.value);
    dragging = false;
    if (state) {
      hideEnded();
      socket.emit('seek', { position: pos });
    }
  });

  $('full-btn').addEventListener('click', () => {
    const el = document.documentElement;
    if (!document.fullscreenElement) {
      if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    } else if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  });

  $('start-btn').addEventListener('click', () => {
    unlocked = true;
    $('start-overlay').hidden = true;
    syncNow(true);
  });

  $('retry-btn').addEventListener('click', () => {
    if (state) loadMedia(state.media);
  });

  $('replay-btn').addEventListener('click', () => {
    hideEnded();
    socket.emit('seek', { position: 0 });
    socket.emit('play');
  });

  video.addEventListener('timeupdate', () => {
    if (!dragging) renderTime();
  });
  video.addEventListener('durationchange', () => {
    if (isFinite(video.duration) && video.duration > 0) {
      duration = video.duration;
      renderTime();
    }
  });
  video.addEventListener('ended', () => {
    if (state && state.playing) socket.emit('pause');
    showEnded();
  });

  setInterval(() => {
    if (state && !dragging) syncNow(false);
  }, 1000);
})();
