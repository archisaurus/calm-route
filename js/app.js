/* Calm Route web UI. All routing logic lives in engine.js / valhalla.js. */
{
  const E = window.CalmEngine, V = window.CalmValhalla;
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const KEY = 'calmroute.v1';
  const DAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
  const MILES = /^en-(US|GB|LR|MM)/.test(navigator.language || '');

  const DEFAULTS = {
    calm: 70, maxExtra: 35, avoidHighways: false, refine: true,
    weights: { ...E.DEFAULT_WEIGHTS },
    peaks: [
      { label: 'Morning rush', days: [1, 2, 3, 4, 5], start: '07:00', end: '09:30', enabled: true },
      { label: 'Evening rush', days: [1, 2, 3, 4, 5], start: '15:30', end: '18:30', enabled: true }
    ],
    avoid: [], recents: []
  };
  const WEIGHT_UI = [
    ['leftBusy', 'Unprotected left across a busy road', 10],
    ['leftMedium', 'Unprotected left at a medium road', 6],
    ['leftSignal', 'Left turn at a traffic light', 4],
    ['leftEasy', 'Left between quiet streets', 3],
    ['right', 'Right turn', 2],
    ['merge', 'Highway on-ramp or merge', 8],
    ['interchange', 'Switching highways at an interchange', 6],
    ['uturn', 'U-turn', 10],
    ['signal', 'Each traffic light', 2],
    ['highwayKm', 'Each km of highway', 1],
    ['peakBusyKm', 'Each km of busy road at peak hours', 2]
  ];

  let S = load();
  let from = null, to = null;        // {lat, lon, label}; from=null means my location
  let routes = [], pickedId = null, lastPeak = null, lastQuery = null;
  let mode = 'to', abort = null, netDirty = false;

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (s) return { ...structuredClone(DEFAULTS), ...s, weights: { ...E.DEFAULT_WEIGHTS, ...(s.weights || {}) } };
    } catch (e) {}
    return structuredClone(DEFAULTS);
  }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} }

  // ---------- map ----------
  const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([39.5, -98.35], 4);
  L.control.zoom({ position: 'bottomleft' }).addTo(map);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', {
    maxZoom: 19, subdomains: 'abcd',
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>'
  }).addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const markLayer = L.layerGroup().addTo(map);
  const avoidLayer = L.layerGroup().addTo(map);
  const pinLayer = L.layerGroup().addTo(map);
  const pinIcon = cls => L.divIcon({ className: '', html: `<div class="pin ${cls}"></div>`, iconSize: [18, 18], iconAnchor: [9, 9] });

  function drawPins() {
    pinLayer.clearLayers();
    if (from) L.marker([from.lat, from.lon], { icon: pinIcon('start') }).addTo(pinLayer);
    if (to) L.marker([to.lat, to.lon], { icon: pinIcon('end') }).addTo(pinLayer);
  }
  function drawAvoid() {
    avoidLayer.clearLayers();
    S.avoid.forEach(a => L.circle([a.lat, a.lon], {
      radius: a.r, color: '#ff5a47', weight: 2, fillOpacity: .12, className: 'avoid-zone'
    }).bindTooltip(a.peakOnly ? 'Avoid at peak hours' : 'Always avoid').addTo(avoidLayer));
  }

  // ---------- geocoding (Photon) ----------
  let sugFor = null, sugItems = [], sugTimer = 0;
  async function geocode(q) {
    const c = map.getCenter();
    const bias = map.getZoom() > 6 ? `&lat=${c.lat}&lon=${c.lng}` : '';
    const res = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=6${bias}`);
    const data = await res.json();
    return (data.features || []).map(f => {
      const p = f.properties || {};
      const line1 = p.name || [p.housenumber, p.street].filter(Boolean).join(' ') || p.city || 'Place';
      const line2 = [p.name && p.street ? [p.housenumber, p.street].filter(Boolean).join(' ') : '', p.city, p.state, p.country].filter(Boolean).join(', ');
      return { lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], label: line1, sub: line2 };
    });
  }
  function showSuggest(input, items) {
    sugFor = input; sugItems = items;
    const ul = $('suggest');
    if (!items.length) { ul.hidden = true; return; }
    ul.innerHTML = items.map((it, i) => `<li data-i="${i}">${esc(it.label)}<small>${esc(it.sub || '')}</small></li>`).join('');
    ul.hidden = false;
  }
  function recentsFor() {
    return S.recents.slice(0, 5).map(r => ({ ...r, sub: 'Recent' }));
  }
  for (const id of ['from', 'to']) {
    const input = $(id);
    input.addEventListener('focus', () => { if (!input.value) showSuggest(input, recentsFor()); });
    input.addEventListener('input', () => {
      if (id === 'from') from = null; else to = null;
      clearTimeout(sugTimer);
      const q = input.value.trim();
      if (q.length < 3) { showSuggest(input, q ? [] : recentsFor()); return; }
      sugTimer = setTimeout(async () => {
        try { showSuggest(input, await geocode(q)); } catch (e) { setStatus('Search is unavailable right now.', true); }
      }, 300);
    });
    input.addEventListener('blur', () => setTimeout(() => { if (sugFor === input) $('suggest').hidden = true; }, 200));
  }
  $('suggest').addEventListener('mousedown', e => e.preventDefault());
  $('suggest').addEventListener('click', e => {
    const li = e.target.closest('li'); if (!li) return;
    choose(sugFor, sugItems[+li.dataset.i]);
  });
  function choose(input, place) {
    if (!place) return;
    const p = { lat: place.lat, lon: place.lon, label: place.label };
    if (input.id === 'from') from = p; else { to = p; remember(p); }
    input.value = p.label;
    $('suggest').hidden = true;
    drawPins();
    map.setView([p.lat, p.lon], Math.max(map.getZoom(), 13));
    if (to) go();
  }
  function remember(p) {
    S.recents = [p, ...S.recents.filter(r => r.label !== p.label)].slice(0, 8);
    save();
  }

  // ---------- location ----------
  function myLocation() {
    return new Promise((ok, fail) => {
      if (!navigator.geolocation) return fail(new Error('Location is not available in this browser.'));
      navigator.geolocation.getCurrentPosition(
        pos => ok({ lat: pos.coords.latitude, lon: pos.coords.longitude, label: 'My location' }),
        () => fail(new Error('Could not get your location. Type a start address or tap "Set start" on the map.')),
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
    });
  }
  $('useLoc').addEventListener('click', async () => {
    from = null; $('from').value = '';
    try { const p = await myLocation(); map.setView([p.lat, p.lon], 14); } catch (e) { setStatus(e.message, true); }
  });
  $('swap').addEventListener('click', () => {
    [from, to] = [to, from];
    $('from').value = from ? from.label : '';
    $('to').value = to ? to.label : '';
    drawPins();
    if (to) go();
  });

  // ---------- map tools ----------
  $('mapTools').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    mode = b.dataset.mode;
    for (const x of $('mapTools').children) x.classList.toggle('on', x === b);
    if (mode === 'avoid') setStatus('Tap the map where you never want to drive.');
  });
  map.on('click', e => {
    const p = { lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6), label: 'Dropped pin' };
    if (mode === 'avoid') {
      S.avoid.push({ lat: p.lat, lon: p.lon, r: 150, peakOnly: false, name: 'Spot ' + (S.avoid.length + 1) });
      save(); drawAvoid(); renderAvoidList();
      setStatus('Avoid spot added. Manage it in Settings.');
      if (to) go();
      return;
    }
    if (mode === 'from') { from = p; $('from').value = p.label; }
    else { to = p; $('to').value = p.label; }
    drawPins();
    if (to) go();
  });

  // ---------- form ----------
  $('when').addEventListener('change', () => {
    const at = $('whenAt');
    at.hidden = $('when').value !== 'at';
    if (!at.hidden && !at.value) {
      const d = new Date(Date.now() + 30 * 60000);
      d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
      at.value = d.toISOString().slice(0, 16);
    }
    updatePeakBadge();
    if (routes.length) rerank();
  });
  $('whenAt').addEventListener('change', () => { updatePeakBadge(); if (routes.length) rerank(); });
  $('calm').value = S.calm; $('maxExtra').value = String(S.maxExtra);
  const calmWords = v => v < 15 ? 'Fastest' : v < 40 ? 'A bit calmer' : v < 70 ? 'Balanced' : v < 90 ? 'Calm' : 'Calmest';
  $('calmLabel').textContent = calmWords(S.calm);
  $('calm').addEventListener('input', () => {
    S.calm = +$('calm').value; $('calmLabel').textContent = calmWords(S.calm); save();
    pickedId = null; if (routes.length) rerank();
  });
  $('maxExtra').addEventListener('change', () => { S.maxExtra = +$('maxExtra').value; save(); pickedId = null; if (routes.length) rerank(); });
  $('search').addEventListener('submit', e => { e.preventDefault(); go(); });

  function departTime() {
    if ($('when').value === 'at' && $('whenAt').value) return new Date($('whenAt').value);
    return new Date();
  }
  function updatePeakBadge() {
    const p = E.activePeak(S.peaks, departTime());
    const b = $('peakBadge');
    b.hidden = !p;
    if (p) b.textContent = `${p.label || 'Peak hours'} (${p.start} to ${p.end}): busy roads and highways count as slower and more stressful.`;
  }
  function setStatus(t, err) { $('status').textContent = t || ''; $('status').classList.toggle('err', !!err); }

  // ---------- search & routing ----------
  async function go() {
    if (abort) abort.abort();
    abort = new AbortController();
    const signal = abort.signal;
    $('go').disabled = true;
    try {
      if (!to) {
        const q = $('to').value.trim();
        if (!q) throw new Error('Where are you going? Type a destination or tap the map.');
        const r = await geocode(q); if (!r.length) throw new Error('Could not find that destination.');
        to = r[0]; $('to').value = to.label; remember(to);
      }
      let start = from;
      if (!start && $('from').value.trim()) {
        const r = await geocode($('from').value.trim()); if (!r.length) throw new Error('Could not find that start.');
        start = from = r[0]; $('from').value = from.label;
      }
      if (!start) { setStatus('Getting your location'); start = await myLocation(); }
      drawPins();
      const depart = departTime();
      const peak = E.activePeak(S.peaks, depart);
      const excludePolygons = S.avoid.filter(a => !a.peakOnly || peak).map(a => E.circlePolygon([a.lat, a.lon], a.r, 14));
      const opts = { avoidHighways: S.avoidHighways, excludePolygons };
      const a = [start.lat, start.lon], b = [to.lat, to.lon];
      lastQuery = { a, b, opts };
      let list = await V.candidates(a, b, opts, t => setStatus(t), signal);
      analyzeAll(list, peak);
      if (S.refine) {
        const first = E.rank(list, { calm: S.calm, maxExtraPct: S.maxExtra });
        if (first.calm.stats.leftBusy + first.calm.stats.uturns > 0) {
          setStatus('Looking for a way around risky lefts');
          try {
            const extra = await V.refineAroundLefts(a, b, first.calm, opts, signal);
            if (extra) { list = E.dedupe(list.concat(extra)); analyzeAll(list, peak); }
          } catch (e) { if (e.name === 'AbortError') throw e; }
        }
      }
      routes = list; pickedId = null; lastPeak = peak; netDirty = false;
      setStatus('');
      render(true);
    } catch (e) {
      if (e.name === 'AbortError') return;
      setStatus(e.message || 'Something went wrong.', true);
    } finally { $('go').disabled = false; }
  }

  function analyzeAll(list, peak) {
    list.forEach(r => {
      r.stats = E.analyze(r, { peak });
      r.stress = E.stressOf(r.stats, S.weights, peak);
    });
  }
  function rerank() {
    const peak = E.activePeak(S.peaks, departTime());
    lastPeak = peak; updatePeakBadge();
    analyzeAll(routes, peak);
    render(false);
  }

  // ---------- rendering ----------
  const fmtMin = m => m >= 60 ? `${Math.floor(m / 60)} h ${Math.round(m % 60)}` : `${Math.round(m)}`;
  const fmtDist = m => MILES ? `${(m / 1609.34).toFixed(m < 16000 ? 1 : 0)} mi` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
  const fmtKm = km => MILES ? `${(km / 1.609).toFixed(1)} mi` : `${km.toFixed(1)} km`;

  function render(fit) {
    const R = E.rank(routes, { calm: S.calm, maxExtraPct: S.maxExtra });
    const sel = routes.find(r => r.id === pickedId) || R.calm;
    const fast = R.fastest;
    $('results').hidden = false; $('intro').hidden = true;

    // map
    routeLayer.clearLayers(); markLayer.clearLayers();
    routes.forEach(r => {
      if (r === sel || r === fast) return;
      L.polyline(r.shape, { color: '#7d8a93', weight: 4, opacity: .35 }).on('click', () => { pickedId = r.id; render(false); }).addTo(routeLayer);
    });
    if (fast !== sel) L.polyline(fast.shape, { color: '#6f7b85', weight: 6, opacity: .8, dashArray: '8 8' })
      .on('click', () => { pickedId = fast.id; render(false); }).addTo(routeLayer);
    L.polyline(sel.shape, { color: '#ffffff', weight: 10, opacity: .9 }).addTo(routeLayer);
    L.polyline(sel.shape, { color: '#1d7be0', weight: 6 }).addTo(routeLayer);
    sel.stats.flagged.forEach(m => {
      const p = sel.shape[m.idx]; if (!p) return;
      const t = m.risk === 'merge' ? 'M' : m.risk === 'uturn' ? 'U' : 'L';
      L.marker(p, { icon: L.divIcon({ className: '', html: `<div class="mk ${m.risk}">${t}</div>`, iconSize: [20, 20], iconAnchor: [10, 10] }) })
        .bindPopup(esc(m.text) + '<br><b>' + esc(riskText(m)) + '</b>').addTo(markLayer);
    });
    if (fit) map.fitBounds(L.latLngBounds(sel.shape.concat(fast.shape)), { padding: [30, 30] });

    // compare cards
    const card = (r, cls, title) => {
      const s = r.stats;
      return `<div class="card ${cls}"><h3>${title}</h3>
        <div class="big">${fmtMin(r.minutes)} <small>min</small></div>
        <span class="score">Calm score ${E.calmScore(r.stress.total, r.minutes)}</span>
        <dl><dt>Distance</dt><dd>${fmtDist(r.distM)}</dd>
        <dt>Turns</dt><dd>${s.turns}</dd>
        <dt>Left turns</dt><dd>${s.lefts}</dd>
        <dt>Risky lefts</dt><dd>${s.leftBusy + s.uturns}</dd>
        <dt>Merges</dt><dd>${s.merges}</dd>
        <dt>Lights</dt><dd>${s.hasEdgeData ? s.signals : '?'}</dd>
        <dt>Highway</dt><dd>${fmtKm(s.highwayKm)}</dd></dl></div>`;
    };
    $('compare').innerHTML = card(sel, 'calm', sel === R.calm ? 'Calm route' : esc(sel.label)) +
      (fast === sel ? `<div class="card"><h3>Fastest route</h3><p>Same as this one. The quickest way is also the calmest we found.</p></div>` : card(fast, '', 'Fastest'));

    $('why').innerHTML = E.explain(sel, fast).map(t => `<li>${esc(t)}</li>`).join('') +
      (lastPeak ? `<li>Peak-hour times assume busy roads run slower (${esc(lastPeak.label || 'peak')}).</li>` : '') +
      (sel.stats.hasEdgeData ? '' : '<li>Light and road details were unavailable for this route, so lefts are estimated.</li>');

    // breakdown
    const keys = Object.keys(sel.stress.parts).filter(k => sel.stress.parts[k] > 0.05 || fast.stress.parts[k] > 0.05);
    const max = Math.max(1, ...keys.map(k => Math.max(sel.stress.parts[k], fast.stress.parts[k])));
    $('breakdown').innerHTML = `<p class="bars-key">Stress in minutes-equivalent. Blue is the calm route, grey is fastest.</p>` + keys.map(k => {
      const a = sel.stress.parts[k], b = fast.stress.parts[k];
      return `<div class="bar"><span>${esc(k)}</span><div><div class="track"><i class="c" style="width:${a / max * 100}%"></i></div>
        <div class="track" style="margin-top:3px"><i class="f" style="width:${b / max * 100}%"></i></div></div><span class="v">${a.toFixed(1)}<br>${b.toFixed(1)}</span></div>`;
    }).join('');

    // options
    $('options').innerHTML = R.ranked.map(r => {
      const s = r.stats;
      return `<button type="button" class="opt ${r === sel ? 'on' : ''} ${r.withinCap ? '' : 'over'}" data-id="${esc(r.id)}">
        <b>${esc(r === fast ? r.label + ' · fastest' : r.label)}</b><span class="t">${fmtMin(r.minutes)} min</span>
        <span>${s.turns} turns · ${s.lefts} lefts (${s.leftBusy} risky) · ${s.merges} merges</span><span>calm ${E.calmScore(r.stress.total, r.minutes)}</span>
        ${r.withinCap ? '' : '<span>Over your extra-time limit</span><span></span>'}</button>`;
    }).join('');

    // turns
    const shown = sel.maneuvers.filter(m => m.kind !== 'straight' || m.vtype === 1 || m.vtype === 4);
    $('turns').innerHTML = shown.map(m => {
      const ic = { left: 'L', right: 'R', uturn: 'U', merge: 'M', ramp: 'M', keep: 'K', exit: 'X', roundabout: 'O', start: 'A', end: 'B' }[m.kind] || '·';
      const tag = m.risk && m.risk !== 'right' && m.risk !== 'left-unknown' ? `<span class="tag ${m.risk}">${esc(riskText(m))}</span>` : '<span></span>';
      return `<li data-i="${m.idx}"><span class="ic">${ic}</span><span>${esc(m.text)}</span>${tag}</li>`;
    }).join('');

    // handoff
    const wps = E.handoffWaypoints(sel, 6);
    const a = sel.shape[0], b = sel.shape[sel.shape.length - 1];
    const ll = p => `${p[0].toFixed(6)},${p[1].toFixed(6)}`;
    $('toApple').href = `https://maps.apple.com/directions?source=${ll(a)}&destination=${ll(b)}${wps.map(w => '&waypoint=' + ll(w)).join('')}&mode=driving`;
    $('toGoogle').href = `https://www.google.com/maps/dir/?api=1&origin=${ll(a)}&destination=${ll(b)}&travelmode=driving${wps.length ? '&waypoints=' + encodeURIComponent(wps.map(ll).join('|')) : ''}`;
  }

  function riskText(m) {
    return {
      'left-busy': 'Unprotected left, busy road', 'left-medium': 'Unprotected left', 'left-signal': 'Left at a light',
      'left-easy': 'Easy left', 'left-unknown': 'Left turn', 'right-busy': 'Right onto busy road',
      uturn: 'U-turn', merge: 'Highway on-ramp', interchange: 'Highway interchange'
    }[m.risk] || '';
  }

  $('options').addEventListener('click', e => {
    const b = e.target.closest('.opt'); if (!b) return;
    pickedId = b.dataset.id; render(false);
  });
  $('turns').addEventListener('click', e => {
    const li = e.target.closest('li'); if (!li) return;
    const sel = routes.find(r => r.id === pickedId) || E.rank(routes, { calm: S.calm, maxExtraPct: S.maxExtra }).calm;
    const p = sel.shape[+li.dataset.i]; if (p) { map.setView(p, 17); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  });

  // ---------- settings ----------
  const dlg = $('settings');
  $('openSettings').addEventListener('click', () => { renderSettings(); dlg.showModal(); });
  dlg.addEventListener('close', () => {
    if (netDirty && lastQuery) go(); else if (routes.length) rerank();
    updatePeakBadge();
  });

  function renderSettings() {
    $('avoidHighways').checked = S.avoidHighways;
    $('refine').checked = S.refine;
    renderPeaks(); renderWeights(); renderAvoidList();
  }
  function renderPeaks() {
    $('peaks').innerHTML = S.peaks.map((p, i) => `<div class="peak" data-i="${i}">
      <div class="times"><input type="text" class="pl" value="${esc(p.label)}" aria-label="Name" style="flex:1;min-height:44px;border:0;border-radius:10px;background:var(--field);padding:0 10px;font-size:16px">
        <label class="check" style="min-height:auto"><input type="checkbox" class="pe" ${p.enabled !== false ? 'checked' : ''}> On</label></div>
      <div class="days">${DAYS.map((d, k) => `<label><input type="checkbox" class="pd" value="${k}" ${p.days.includes(k) ? 'checked' : ''}>${d}</label>`).join('')}</div>
      <div class="times"><input type="time" class="ps" value="${esc(p.start)}" aria-label="Start"> to <input type="time" class="pt" value="${esc(p.end)}" aria-label="End">
        <button type="button" class="ghost danger pr">Remove</button></div></div>`).join('');
  }
  $('peaks').addEventListener('change', e => {
    const box = e.target.closest('.peak'); if (!box) return;
    const p = S.peaks[+box.dataset.i];
    p.label = box.querySelector('.pl').value;
    p.enabled = box.querySelector('.pe').checked;
    p.days = [...box.querySelectorAll('.pd:checked')].map(x => +x.value);
    p.start = box.querySelector('.ps').value || p.start;
    p.end = box.querySelector('.pt').value || p.end;
    save();
  });
  $('peaks').addEventListener('click', e => {
    if (!e.target.classList.contains('pr')) return;
    S.peaks.splice(+e.target.closest('.peak').dataset.i, 1); save(); renderPeaks();
  });
  $('addPeak').addEventListener('click', () => {
    S.peaks.push({ label: 'Peak window', days: [1, 2, 3, 4, 5], start: '12:00', end: '13:00', enabled: true });
    save(); renderPeaks();
  });
  function renderWeights() {
    $('weights').innerHTML = WEIGHT_UI.map(([k, label, max]) => `<div class="w"><span>${esc(label)}</span><b id="wv-${k}">${S.weights[k]}</b>
      <input type="range" min="0" max="${max}" step="${max <= 2 ? 0.05 : 0.5}" value="${S.weights[k]}" data-k="${k}" aria-label="${esc(label)}"></div>`).join('');
  }
  $('weights').addEventListener('input', e => {
    const k = e.target.dataset.k; if (!k) return;
    S.weights[k] = +e.target.value; $('wv-' + k).textContent = e.target.value; save();
  });
  function renderAvoidList() {
    $('avoidList').innerHTML = S.avoid.length ? S.avoid.map((a, i) => `<li data-i="${i}"><span>${esc(a.name)}</span>
      <label class="check" style="min-height:auto"><input type="checkbox" class="ap" ${a.peakOnly ? 'checked' : ''}> Peak only</label>
      <button type="button" class="ghost danger ad">Remove</button></li>`).join('') : '<li>None yet.</li>';
  }
  $('avoidList').addEventListener('change', e => {
    if (!e.target.classList.contains('ap')) return;
    S.avoid[+e.target.closest('li').dataset.i].peakOnly = e.target.checked; save(); netDirty = true;
  });
  $('avoidList').addEventListener('click', e => {
    if (!e.target.classList.contains('ad')) return;
    S.avoid.splice(+e.target.closest('li').dataset.i, 1); save(); drawAvoid(); renderAvoidList(); netDirty = true;
  });
  $('avoidHighways').addEventListener('change', e => { S.avoidHighways = e.target.checked; save(); netDirty = true; });
  $('refine').addEventListener('change', e => { S.refine = e.target.checked; save(); netDirty = true; });
  $('resetAll').addEventListener('click', () => {
    S = structuredClone(DEFAULTS); save(); renderSettings(); drawAvoid(); netDirty = true;
    $('calm').value = S.calm; $('maxExtra').value = String(S.maxExtra); $('calmLabel').textContent = calmWords(S.calm);
  });

  // ---------- boot ----------
  drawAvoid(); updatePeakBadge();
  if (navigator.geolocation && navigator.permissions) {
    navigator.permissions.query({ name: 'geolocation' }).then(p => {
      if (p.state === 'granted') myLocation().then(l => map.setView([l.lat, l.lon], 13)).catch(() => {});
    }).catch(() => {});
  }
  window.CalmApp = { get routes() { return routes; }, go, setPlaces(a, b) { from = a; to = b; drawPins(); $('from').value = a ? a.label : ''; $('to').value = b ? b.label : ''; } };
}
