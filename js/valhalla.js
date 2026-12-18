/*
 * Valhalla provider: asks an OpenStreetMap-based Valhalla server for several
 * candidate routes with different "personalities", then fetches per-road
 * details (road class, traffic lights, cross streets) for each one.
 * Output is the engine's normalized route format.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./engine.js'));
  else root.CalmValhalla = factory(root.CalmEngine);
})(typeof self !== 'undefined' ? self : this, function (E) {
  'use strict';

  var BASE = 'https://valhalla1.openstreetmap.de';

  // Valhalla maneuver type -> our kind
  var KIND = {
    1: 'start', 2: 'start', 3: 'start', 4: 'end', 5: 'end', 6: 'end',
    7: 'straight', 8: 'straight', 9: 'keep', 10: 'right', 11: 'right',
    12: 'uturn', 13: 'uturn', 14: 'left', 15: 'left', 16: 'keep',
    17: 'ramp', 18: 'ramp', 19: 'ramp', 20: 'exit', 21: 'exit',
    22: 'straight', 23: 'keep', 24: 'keep', 25: 'merge', 26: 'roundabout',
    27: 'straight', 28: 'straight', 29: 'straight', 37: 'merge', 38: 'merge'
  };

  // Candidate personalities. Each is a Valhalla auto costing tweak.
  var VARIANTS = [
    { id: 'standard', label: 'Standard', costing: {}, alternates: 2, calm: false },
    { id: 'fewer-turns', label: 'Fewer turns', costing: { maneuver_penalty: 45, use_highways: 0.6 }, alternates: 2, calm: true },
    { id: 'calm', label: 'Calm streets', costing: { maneuver_penalty: 90, use_highways: 0.3, use_living_streets: 0.4 }, alternates: 1, calm: true },
    { id: 'no-highway', label: 'No highways', costing: { maneuver_penalty: 30, use_highways: 0 }, alternates: 1, calm: true }
  ];

  var lastCall = 0;
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // POST with a plain-text body: a "simple" CORS request, so no preflight.
  async function call(path, body, signal) {
    for (var attempt = 0; attempt < 4; attempt++) {
      var wait = 250 - (Date.now() - lastCall);
      if (wait > 0) await sleep(wait);
      lastCall = Date.now();
      var res = await fetch(BASE + path, { method: 'POST', body: JSON.stringify(body), signal: signal });
      if (res.status === 429 || res.status >= 502) { await sleep(1200 * (attempt + 1)); continue; }
      var data = await res.json().catch(function () { return null; });
      if (!res.ok) {
        var msg = (data && (data.error || data.status)) || ('HTTP ' + res.status);
        var err = new Error(msg); err.code = data && data.error_code; throw err;
      }
      return data;
    }
    throw new Error('The routing server is busy. Try again in a minute.');
  }

  function normalizeTrip(trip, variant, altIndex) {
    var leg = trip.legs[0];
    var shape = E.decodePolyline(leg.shape, 6);
    var maneuvers = leg.maneuvers.map(function (m) {
      return {
        kind: KIND[m.type] || 'straight',
        side: [3, 6, 13, 14, 15, 16, 19, 21, 24, 38].indexOf(m.type) >= 0 ? 'left' : 'right',
        vtype: m.type,
        text: m.instruction,
        street: (m.street_names || m.begin_street_names || [])[0] || '',
        idx: m.begin_shape_index,
        endIdx: m.end_shape_index,
        lengthM: m.length * 1000,
        timeSec: m.time
      };
    });
    return {
      id: variant.id + (altIndex ? '-alt' + altIndex : ''),
      variant: variant.id,
      label: variant.label + (altIndex ? ' (alt ' + altIndex + ')' : ''),
      timeSec: trip.summary.time,
      distM: trip.summary.length * 1000,
      shape: shape,
      encoded: leg.shape,
      maneuvers: maneuvers,
      edges: null
    };
  }

  async function route(from, to, variant, opts, signal) {
    var costing = Object.assign({}, variant.costing);
    if (opts.avoidHighways && variant.calm) costing.use_highways = 0;
    var body = {
      locations: [{ lat: from[0], lon: from[1] }, { lat: to[0], lon: to[1] }],
      costing: 'auto',
      costing_options: { auto: costing },
      alternates: variant.alternates || 0,
      units: 'kilometers',
      directions_options: { units: 'kilometers' }
    };
    if (variant.calm && opts.excludePolygons && opts.excludePolygons.length) body.exclude_polygons = opts.excludePolygons;
    var data = await call('/route', body, signal);
    var out = [normalizeTrip(data.trip, variant, 0)];
    (data.alternates || []).forEach(function (a, i) { out.push(normalizeTrip(a.trip, variant, i + 1)); });
    return out;
  }

  // Per-edge details along a route (road class, lights, cross streets).
  async function attachEdges(r, signal) {
    var body = {
      encoded_polyline: r.encoded,
      shape_match: 'edge_walk',
      costing: 'auto',
      filters: {
        attributes: ['edge.road_class', 'edge.length', 'edge.speed', 'edge.begin_shape_index',
          'edge.end_shape_index', 'node.traffic_signal', 'node.intersecting_edge.road_class',
          'node.intersecting_edge.driveability', 'shape'],
        action: 'include'
      }
    };
    var data = await call('/trace_attributes', body, signal);
    var shape = E.decodePolyline(data.shape, 6);
    r.edges = (data.edges || []).map(function (e) {
      var node = e.end_node || {};
      var km = e.length || 0, kph = e.speed || 30;
      return {
        cls: e.road_class || 'residential',
        lengthM: km * 1000,
        timeSec: km / Math.max(kph, 5) * 3600,
        a: shape[e.begin_shape_index] || shape[0],
        b: shape[e.end_shape_index] || shape[shape.length - 1],
        signal: !!node.traffic_signal,
        cross: (node.intersecting_edges || [])
          .filter(function (x) { return x.driveability && x.driveability !== 'none'; })
          .map(function (x) { return x.road_class; })
      };
    });
    return r;
  }

  /*
   * Full candidate search. onProgress(text) for UI.
   * opts: { avoidHighways, excludePolygons:[[ [lon,lat]... ]], refineLefts:true }
   */
  async function candidates(from, to, opts, onProgress, signal) {
    onProgress = onProgress || function () {};
    var all = [];
    for (var i = 0; i < VARIANTS.length; i++) {
      onProgress('Finding routes (' + (i + 1) + '/' + VARIANTS.length + ')');
      try { all = all.concat(await route(from, to, VARIANTS[i], opts, signal)); }
      catch (err) { if (i === 0) throw err; }
    }
    var unique = E.dedupe(all);
    for (var j = 0; j < unique.length; j++) {
      onProgress('Checking turns and lights (' + (j + 1) + '/' + unique.length + ')');
      try { await attachEdges(unique[j], signal); } catch (err) { if (err.name === 'AbortError') throw err; }
    }
    return unique;
  }

  // Second pass: block the worst unprotected-left intersections and re-route.
  async function refineAroundLefts(from, to, base, opts, signal) {
    var spots = base.maneuvers.filter(function (m) { return m.risk === 'left-busy' || m.risk === 'uturn'; })
      .slice(0, 5).map(function (m) { return base.shape[m.idx]; });
    if (!spots.length) return null;
    var polys = (opts.excludePolygons || []).concat(spots.map(function (p) { return E.circlePolygon(p, 22, 10); }));
    var variant = { id: 'dodge-lefts', label: 'Dodges risky lefts', costing: { maneuver_penalty: 45, use_highways: 0.5 }, alternates: 0, calm: true };
    var r = (await route(from, to, variant, Object.assign({}, opts, { excludePolygons: polys }), signal))[0];
    await attachEdges(r, signal);
    return r;
  }

  return { BASE: BASE, VARIANTS: VARIANTS, candidates: candidates, refineAroundLefts: refineAroundLefts, attachEdges: attachEdges };
});
