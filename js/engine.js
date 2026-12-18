/*
 * Calm Route engine: pure, provider-agnostic routing logic.
 * No DOM, no network. Works in browsers, Node, and JavaScriptCore,
 * so a future native app can reuse it as-is or port it line by line.
 *
 * Inputs are "normalized routes" (see normalizeValhalla in valhalla.js):
 *   { id, label, variant, timeSec, distM, shape:[[lat,lon]...],
 *     maneuvers:[{kind, side, text, street, idx, endIdx, lengthM, timeSec}],
 *     edges:[{cls, lengthM, timeSec, a:[lat,lon], b:[lat,lon], signal, cross:[cls...]}] | null }
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CalmEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Road classes from busiest to quietest, with a rank used for comparisons.
  var CLASS_RANK = {
    motorway: 7, trunk: 6, primary: 5, secondary: 4, tertiary: 3,
    unclassified: 2, residential: 1, service_other: 0
  };
  function rank(cls) { return CLASS_RANK[cls] != null ? CLASS_RANK[cls] : 1; }

  // How much slower each road class gets in a peak window (rough, tunable).
  var PEAK_SLOWDOWN = {
    motorway: 1.45, trunk: 1.4, primary: 1.35, secondary: 1.25,
    tertiary: 1.12, unclassified: 1.04, residential: 1.03, service_other: 1.0
  };

  // Default "stress prices", in minutes of driving you'd trade to avoid one.
  var DEFAULT_WEIGHTS = {
    leftBusy: 4,      // left with no signal across/onto a busy road
    leftMedium: 1.5,  // left with no signal at a medium road
    leftSignal: 0.8,  // left at a traffic light
    leftEasy: 0.4,    // left between quiet streets
    uturn: 5,
    right: 0.2,
    rightBusy: 0.5,   // right onto a busy road without a light
    merge: 2.5,       // highway on-ramps and merges
    keep: 0.4,        // forks, "keep left/right", exits
    interchange: 1.5, // lane changes between highways
    roundabout: 0.8,
    signal: 0.15,     // each traffic light passed
    highwayKm: 0.15,  // per km on motorway/trunk
    arterialKm: 0.05, // per km on primary/secondary
    peakBusyKm: 0.35  // extra per km on busy roads during peak hours
  };

  // ---------- geometry ----------
  function decodePolyline(str, precision) {
    var factor = Math.pow(10, precision || 6), idx = 0, lat = 0, lon = 0, out = [];
    while (idx < str.length) {
      var shift = 0, result = 0, b;
      do { b = str.charCodeAt(idx++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lat += (result & 1) ? ~(result >> 1) : (result >> 1);
      shift = 0; result = 0;
      do { b = str.charCodeAt(idx++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lon += (result & 1) ? ~(result >> 1) : (result >> 1);
      out.push([lat / factor, lon / factor]);
    }
    return out;
  }

  function distM(a, b) {
    var R = 6371000, toR = Math.PI / 180;
    var dLat = (b[0] - a[0]) * toR, dLon = (b[1] - a[1]) * toR;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  // Circle polygon as [[lon,lat]...] (Valhalla exclude_polygons order).
  function circlePolygon(center, radiusM, n) {
    n = n || 12;
    var pts = [], lat = center[0], lon = center[1];
    var dLat = radiusM / 111320, dLon = radiusM / (111320 * Math.cos(lat * Math.PI / 180));
    for (var i = 0; i <= n; i++) {
      var t = (i % n) / n * 2 * Math.PI;
      pts.push([lon + dLon * Math.cos(t), lat + dLat * Math.sin(t)]);
    }
    return pts;
  }

  // ---------- peak hours ----------
  // window: { days:[0..6] (0=Sun), start:"07:00", end:"09:30", label }
  function minutesOf(hhmm) {
    var p = String(hhmm || '0:0').split(':');
    return (+p[0] || 0) * 60 + (+p[1] || 0);
  }
  function activePeak(windows, date) {
    if (!windows || !date) return null;
    var day = date.getDay(), m = date.getHours() * 60 + date.getMinutes();
    for (var i = 0; i < windows.length; i++) {
      var w = windows[i];
      if (w.enabled === false) continue;
      if (w.days && w.days.indexOf(day) < 0) continue;
      var s = minutesOf(w.start), e = minutesOf(w.end);
      var inside = s <= e ? (m >= s && m < e) : (m >= s || m < e);
      if (inside) return w;
    }
    return null;
  }

  // ---------- route analysis ----------
  function nearestEdgeEndingAt(edges, pt, maxM) {
    var best = -1, bestD = maxM || 25;
    for (var i = 0; i < edges.length; i++) {
      var d = distM(edges[i].b, pt);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  function isTurn(kind) {
    return kind === 'left' || kind === 'right' || kind === 'uturn';
  }

  // Classify every maneuver and collect counts. Returns a stats object.
  function analyze(route, opts) {
    opts = opts || {};
    var edges = route.edges || null;
    var peak = opts.peak || null;
    var s = {
      turns: 0, lefts: 0, rights: 0, uturns: 0,
      leftBusy: 0, leftMedium: 0, leftSignal: 0, leftEasy: 0, leftUnknown: 0,
      rightBusy: 0, merges: 0, keeps: 0, interchanges: 0, roundabouts: 0, signals: 0,
      highwayKm: 0, arterialKm: 0, localKm: 0,
      peakTimeSec: route.timeSec, hasEdgeData: !!(edges && edges.length),
      flagged: [] // maneuvers worth a warning on the map
    };

    if (edges && edges.length) {
      var t = 0, tPeak = 0;
      for (var i = 0; i < edges.length; i++) {
        var e = edges[i], km = e.lengthM / 1000;
        var r = rank(e.cls);
        if (r >= 6) s.highwayKm += km; else if (r >= 4) s.arterialKm += km; else s.localKm += km;
        if (e.signal) s.signals++;
        t += e.timeSec;
        tPeak += e.timeSec * (peak ? (PEAK_SLOWDOWN[e.cls] || 1.05) : 1);
      }
      // Scale the router's own time by the peak slowdown ratio.
      s.peakTimeSec = t > 0 ? route.timeSec * (tPeak / t) : route.timeSec;
    }

    function nodeAt(m) {
      if (!(edges && edges.length && route.shape[m.idx])) return null;
      var ei = nearestEdgeEndingAt(edges, route.shape[m.idx]);
      if (ei < 0) return null;
      return { edge: edges[ei], inCls: edges[ei].cls, outCls: edges[ei + 1] ? edges[ei + 1].cls : null };
    }
    function classifyLeft(m, n) {
      s.lefts++;
      if (!n) { s.leftUnknown++; m.risk = 'left-unknown'; return; }
      var busiest = Math.max(rank(n.inCls), rank(n.outCls));
      n.edge.cross.forEach(function (c) { busiest = Math.max(busiest, rank(c)); });
      if (n.edge.signal) { s.leftSignal++; m.risk = 'left-signal'; }
      else if (busiest >= 4) { s.leftBusy++; m.risk = 'left-busy'; s.flagged.push(m); }
      else if (busiest === 3) { s.leftMedium++; m.risk = 'left-medium'; s.flagged.push(m); }
      else { s.leftEasy++; m.risk = 'left-easy'; }
    }

    route.maneuvers.forEach(function (m) {
      m.risk = null;
      var n;
      if (m.kind === 'merge' || m.kind === 'ramp') {
        s.merges++;
        if (m.kind === 'ramp' && m.side === 'left') { s.turns++; classifyLeft(m, nodeAt(m)); }
        if (!m.risk || m.risk === 'left-easy' || m.risk === 'left-signal') { m.risk = 'merge'; s.flagged.push(m); }
        return;
      }
      if (m.kind === 'keep' || m.kind === 'exit') {
        n = nodeAt(m);
        if (n && rank(n.inCls) >= 6 && m.kind === 'keep') { s.interchanges++; m.risk = 'interchange'; }
        else s.keeps++;
        return;
      }
      if (m.kind === 'roundabout') { s.roundabouts++; return; }
      if (!isTurn(m.kind)) return;
      s.turns++;
      if (m.kind === 'uturn') { s.uturns++; m.risk = 'uturn'; s.flagged.push(m); return; }
      n = nodeAt(m);
      m.signal = n ? !!n.edge.signal : null;
      if (m.kind === 'left') classifyLeft(m, n);
      else {
        s.rights++;
        if (n && !n.edge.signal && rank(n.outCls) >= 4) { s.rightBusy++; m.risk = 'right-busy'; }
        else m.risk = 'right';
      }
    });
    return s;
  }

  // Stress points (minutes-equivalent) from stats and weights.
  function stressOf(s, w, peak) {
    w = w || DEFAULT_WEIGHTS;
    var parts = {
      'Unprotected lefts (busy)': s.leftBusy * w.leftBusy,
      'Unprotected lefts (medium)': s.leftMedium * w.leftMedium + s.leftUnknown * w.leftMedium,
      'Lefts at lights': s.leftSignal * w.leftSignal,
      'Easy lefts': s.leftEasy * w.leftEasy,
      'U-turns': s.uturns * w.uturn,
      'Right turns': (s.rights - s.rightBusy) * w.right + s.rightBusy * w.rightBusy,
      'Merges & ramps': s.merges * w.merge,
      'Forks & exits': s.keeps * w.keep + s.roundabouts * w.roundabout,
      'Highway interchanges': s.interchanges * (w.interchange == null ? 1.5 : w.interchange),
      'Traffic lights': s.signals * w.signal,
      'Highway driving': s.highwayKm * w.highwayKm,
      'Busy roads': s.arterialKm * w.arterialKm,
      'Peak-hour traffic': peak ? (s.highwayKm + s.arterialKm) * w.peakBusyKm : 0
    };
    var total = 0;
    Object.keys(parts).forEach(function (k) { total += parts[k]; });
    return { total: total, parts: parts };
  }

  // Rough "is this the same road" check, so near-identical candidates collapse.
  function signature(route) {
    var pts = route.shape, n = 12, sig = [];
    for (var i = 1; i < n; i++) {
      var p = pts[Math.floor(i * (pts.length - 1) / n)];
      sig.push(p[0].toFixed(3) + ',' + p[1].toFixed(3));
    }
    return sig.join('|');
  }
  function dedupe(routes) {
    var seen = {}, out = [];
    routes.forEach(function (r) {
      var k = signature(r);
      if (seen[k]) {
        if (seen[k].variants.indexOf(r.variant) < 0) seen[k].variants.push(r.variant);
        return;
      }
      r.variants = [r.variant];
      seen[k] = r; out.push(r);
    });
    return out;
  }

  /*
   * Rank analyzed candidates.
   *  calm: 0 (pure fastest) .. 100 (calmest)
   *  maxExtraPct: hard cap on extra time over the fastest, in percent
   * Returns { fastest, calm, ranked }.
   */
  function rank_(routes, cfg) {
    var calm = (cfg.calm == null ? 70 : cfg.calm) / 100;
    var factor = calm * 3; // at 100 a stress point costs 3 real minutes
    var cap = cfg.maxExtraPct == null ? 40 : cfg.maxExtraPct;
    var fastest = null;
    routes.forEach(function (r) {
      r.minutes = r.stats.peakTimeSec / 60;
      if (!fastest || r.minutes < fastest.minutes) fastest = r;
    });
    var limit = fastest.minutes * (1 + cap / 100) + 1;
    routes.forEach(function (r) {
      r.withinCap = r.minutes <= limit;
      r.cost = r.minutes + factor * r.stress.total;
    });
    var ranked = routes.slice().sort(function (a, b) {
      if (a.withinCap !== b.withinCap) return a.withinCap ? -1 : 1;
      return a.cost - b.cost;
    });
    return { fastest: fastest, calm: ranked[0], ranked: ranked, limitMin: limit };
  }

  // Score 0-100 for display: 100 = very calm.
  function calmScore(stressTotal, minutes) {
    var perTen = stressTotal / Math.max(minutes, 5) * 10; // stress per 10 min of driving
    return Math.max(0, Math.min(100, Math.round(100 - perTen * 9)));
  }

  // Points to pin a route in Apple/Google Maps: just after key turns,
  // so the app is nudged down the same streets. Max n points.
  function handoffWaypoints(route, n) {
    n = n || 6;
    var cands = [];
    route.maneuvers.forEach(function (m) {
      if (!(isTurn(m.kind) || m.kind === 'keep' || m.kind === 'exit' || m.kind === 'ramp' || m.kind === 'roundabout')) return;
      // a point ~40% along the street after the turn (never at the junction)
      var a = m.idx, b = Math.max(m.endIdx, m.idx + 1);
      var seg = route.shape.slice(a, b + 1);
      if (seg.length < 2) return;
      var total = 0, i;
      for (i = 1; i < seg.length; i++) total += distM(seg[i - 1], seg[i]);
      if (total < 60) return;
      var target = Math.min(total * 0.4, 400), acc = 0;
      for (i = 1; i < seg.length; i++) {
        var d = distM(seg[i - 1], seg[i]);
        if (acc + d >= target) {
          var f = (target - acc) / d;
          cands.push([seg[i - 1][0] + (seg[i][0] - seg[i - 1][0]) * f, seg[i - 1][1] + (seg[i][1] - seg[i - 1][1]) * f]);
          break;
        }
        acc += d;
      }
    });
    if (cands.length <= n) return cands;
    var out = [];
    for (var k = 0; k < n; k++) out.push(cands[Math.round((k + 0.5) * cands.length / n - 0.5)]);
    return out;
  }

  // Plain-language reasons the calm route beats the fastest.
  function explain(calm, fastest, fmtKm) {
    fmtKm = fmtKm || function (km) { return km.toFixed(1) + ' km'; };
    if (calm === fastest) return ['The fastest route is already the calmest one we found.'];
    var a = calm.stats, b = fastest.stats, out = [];
    var dMin = Math.round(calm.minutes - fastest.minutes);
    out.push(dMin > 0 ? 'Takes about ' + dMin + ' min longer.' : 'Takes about the same time.');
    function diff(one, many, x, y) {
      if (y > x) out.push((y - x) + ' fewer ' + (y - x === 1 ? one : many) + '.');
      else if (x > y) out.push((x - y) + ' more ' + (x - y === 1 ? one : many) + '.');
    }
    diff('unprotected left across a busy road', 'unprotected lefts across busy roads', a.leftBusy, b.leftBusy);
    diff('left turn', 'left turns', a.lefts, b.lefts);
    diff('turn', 'turns', a.turns, b.turns);
    diff('highway on-ramp', 'highway on-ramps', a.merges, b.merges);
    diff('highway interchange', 'highway interchanges', a.interchanges, b.interchanges);
    diff('traffic light', 'traffic lights', a.signals, b.signals);
    var hw = b.highwayKm - a.highwayKm;
    if (hw >= 1) out.push(fmtKm(hw) + ' less highway driving.');
    return out;
  }

  return {
    DEFAULT_WEIGHTS: DEFAULT_WEIGHTS,
    PEAK_SLOWDOWN: PEAK_SLOWDOWN,
    CLASS_RANK: CLASS_RANK,
    decodePolyline: decodePolyline,
    distM: distM,
    circlePolygon: circlePolygon,
    activePeak: activePeak,
    analyze: analyze,
    stressOf: stressOf,
    dedupe: dedupe,
    rank: rank_,
    calmScore: calmScore,
    handoffWaypoints: handoffWaypoints,
    explain: explain
  };
});
