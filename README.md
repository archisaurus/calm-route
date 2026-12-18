# Calm Route

A prototype low-stress driving route planner. It finds routes with fewer turns, fewer unprotected left turns, fewer highway merges and less peak-hour traffic, even if they take a bit longer, and shows them next to the fastest route.

## How it works

1. **Candidates.** Asks an OpenStreetMap-based [Valhalla](https://github.com/valhalla/valhalla) server (the free FOSSGIS instance) for routes with different "personalities": standard, fewer turns (higher maneuver penalty), calm streets, and no highways, plus their alternates.
2. **Details.** For every distinct route it calls Valhalla `trace_attributes` to get each road segment's class (motorway ... residential), traffic lights, and the cross streets at each intersection.
3. **Scoring** (`js/engine.js`). Each turn is classified: a left at a light, an unprotected left across a busy road, an easy left between quiet streets, highway on-ramps, interchanges, U-turns, and so on. Each kind has a "stress price" in minutes you would drive longer to avoid it (editable in Settings).
4. **Peak hours.** If you leave inside a peak window, busy roads and highways are assumed slower and more stressful.
5. **Dodging risky lefts.** If the best route still has an unprotected left across a busy road, it re-routes with that intersection blocked, and keeps the result if it scores better.
6. **Ranking.** The slider sets how many real minutes one stress point is worth (0 = pure fastest). "Accept up to" caps the extra time.
7. **Handoff.** Apple Maps and Google Maps links include a few stops along the calm route so those apps follow the same streets.

## Files

- `js/engine.js` – pure routing logic (no DOM, no network). Portable to a native app (JavaScriptCore, or port to Swift).
- `js/valhalla.js` – Valhalla provider: candidate generation and per-road details.
- `js/app.js` – the web UI (Leaflet map, settings, local storage).

## Limits

- No live traffic: peak hours are a rule of thumb, not real congestion.
- Turn classification depends on OpenStreetMap data (traffic signals and road classes), which varies by area.
- Uses free public servers (Valhalla by FOSSGIS, Photon search by Komoot, CARTO tiles) that are meant for light use.
