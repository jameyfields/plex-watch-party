(function () {
  'use strict';

  var NAME_KEY = 'pwp-name';
  const $ = (id) => document.getElementById(id);

  const hostName = $('host-name');
  const joinName = $('join-name');
  const savedName = localStorage.getItem(NAME_KEY) || '';
  hostName.value = savedName;
  joinName.value = savedName;

  [hostName, joinName].forEach((el) => {
    el.addEventListener('input', () => {
      localStorage.setItem(NAME_KEY, el.value.trim());
    });
  });

  function showError(el, message) {
    el.textContent = message;
    el.hidden = false;
  }

  // --- Join with a room code ---
  function join() {
    const who = joinName.value.trim();
    const code = $('join-code').value.trim().toUpperCase();
    const err = $('join-error');
    err.hidden = true;
    if (!who) {
      showError(err, 'Enter your name first.');
      return;
    }
    if (!/^[A-Z0-9]{4}$/.test(code)) {
      showError(err, 'Enter the 4-character room code.');
      return;
    }
    localStorage.setItem(NAME_KEY, who);
    location.href = '/watch.html?room=' + encodeURIComponent(code);
  }
  $('join-btn').addEventListener('click', join);
  $('join-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') join();
  });
  $('join-code').addEventListener('input', () => {
    const el = $('join-code');
    el.value = el.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });

  // --- Plex status ---
  async function loadStatus() {
    const pill = $('status');
    try {
      const res = await fetch('/api/status');
      const st = await res.json();
      if (!st.configured) {
        pill.textContent = 'Plex not configured';
        pill.className = 'pill bad';
      } else if (!st.ok) {
        pill.textContent = 'Plex offline';
        pill.className = 'pill bad';
      } else {
        pill.textContent = 'Plex connected';
        pill.className = 'pill ok';
      }
    } catch (e) {
      pill.textContent = 'Server offline';
      pill.className = 'pill bad';
    }
  }

  // --- Browse Plex libraries ---
  const itemsEl = $('items');
  const statusEl = $('browse-status');
  const select = $('library-select');

  async function loadLibraries() {
    statusEl.hidden = false;
    statusEl.textContent = 'Loading libraries…';
    try {
      const res = await fetch('/api/libraries');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Request failed');
      const libs = data.libraries || [];
      select.innerHTML = '';
      if (!libs.length) {
        statusEl.textContent = 'No movie or TV libraries found in Plex.';
        return;
      }
      for (const lib of libs) {
        const opt = document.createElement('option');
        opt.value = lib.key;
        opt.textContent = lib.title + (lib.type === 'show' ? ' (TV)' : ' (Movies)');
        select.appendChild(opt);
      }
      select.hidden = false;
      await loadItems(libs[0].key);
    } catch (e) {
      statusEl.textContent = 'Could not load Plex libraries: ' + e.message;
    }
  }

  async function loadItems(libraryKey) {
    itemsEl.innerHTML = '';
    $('host-error').hidden = true;
    statusEl.hidden = false;
    statusEl.textContent = 'Loading titles…';
    try {
      const res = await fetch('/api/libraries/' + encodeURIComponent(libraryKey) + '/items');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Request failed');
      const items = data.items || [];
      if (!items.length) {
        statusEl.textContent = 'This library has no playable titles.';
        return;
      }
      statusEl.hidden = true;
      const frag = document.createDocumentFragment();
      for (const item of items) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'card-item';

        const img = document.createElement('img');
        img.loading = 'lazy';
        img.alt = '';
        img.src = '/api/thumb/' + encodeURIComponent(item.ratingKey);
        img.addEventListener('error', () => {
          img.style.visibility = 'hidden';
        });

        const cap = document.createElement('span');
        cap.className = 'card-title';
        cap.textContent = item.title;

        card.append(img, cap);
        if (item.year) {
          const meta = document.createElement('span');
          meta.className = 'card-meta';
          meta.textContent = String(item.year);
          card.append(meta);
        }
        card.addEventListener('click', () => startParty(item));
        frag.appendChild(card);
      }
      itemsEl.appendChild(frag);
    } catch (e) {
      statusEl.textContent = 'Could not load titles: ' + e.message;
    }
  }

  select.addEventListener('change', () => loadItems(select.value));

  function startParty(item) {
    const who = hostName.value.trim();
    const err = $('host-error');
    err.hidden = true;
    if (!who) {
      showError(err, 'Enter your name above before you pick a video.');
      hostName.focus();
      return;
    }
    localStorage.setItem(NAME_KEY, who);
    const q = new URLSearchParams({
      create: item.ratingKey,
      title: item.title,
      dur: String(item.duration || 0),
    });
    location.href = '/watch.html?' + q.toString();
  }

  loadStatus();
  loadLibraries();
})();
