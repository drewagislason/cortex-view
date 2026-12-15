#!/usr/bin/env bash
# examples/demo.sh - build a small Cortex scene through the HTTP relay, using only bash + curl.
#
#   ./examples/demo.sh              build the scene and run the Earth -> Relay A -> Mars hop
#   ./examples/demo.sh tour         ... then also drive the camera through the view API
#
# Environment:
#   CORTEX=http://127.0.0.1:8080   where the relay listens
#   DEMO_UPLOAD=1                  also upload a sprite via POST /api/images and use it for Ceres
#   DEMO_STATE=1                   at the end: save the scene (GET /api/state), reset, and restore it (PUT /api/state)
#
# Needs a relay that implements API.md v0.2 (state, snapshots). Invalid commands are refused by the
# relay with HTTP 400 and an explanation, and this script stops (curl -f) when that happens.
#
# ALL POSITIONS BELOW ARE MADE-UP EXAMPLE ORBITS, NOT REAL EPHEMERIS. They are chosen
# so that Mars sits roughly behind the Sun as seen from Earth, so the direct link is
# blocked and the hop via Relay A is needed. See examples/horizons.sh for real positions.
set -euo pipefail
BASE="${CORTEX:-http://127.0.0.1:8080}"
HERE="$(cd "$(dirname "$0")" && pwd)"

# call METHOD PATH [JSON5 BODY]  -> prints one short line per request
call() {
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    out=$(curl -sS --fail-with-body -X "$method" "$BASE$path" -H 'Content-Type: application/json' --data-binary "$body")
  else
    out=$(curl -sS --fail-with-body -X "$method" "$BASE$path")
  fi
  printf '%-7s %-28s %s\n' "$method" "$path" "$out"
}

curl -fsS "$BASE/api" >/dev/null || { echo "No relay at $BASE (start one, or set CORTEX=http://host:port)"; exit 1; }

echo "== scene"
call POST /api/reset
# Sim time starts at 0 = 2035-03-01 00:00 UTC (an example date). The clock is paused
# while we build the scene; we resume it at the end.
call PUT /api/clock '{"epoch":"2035-03-01T00:00:00Z","t":0,"rate":"100","paused":true}'

# Orbits use made-up circular-ish elements: a [AU], e, i, raan, argp, m0 [deg] at t=0.
call PUT /api/objects/sun   '{"kind":"star","name":"Sun","pos":{"x":0,"y":0,"z":0},"radius_km":695700}'
call PUT /api/objects/earth '{"kind":"planet","name":"Earth","radius_km":6371,"trail":"20d",
  "orbit":{"a":1,"e":0,"period":"365.256d"}}'
call PUT /api/objects/moon  '{"kind":"moon","name":"Moon","radius_km":1737,
  "orbit":{"central":"earth","a":0.00257,"e":0.0549,"i":5.145,"period":"27.32d"}}'

# This one is written as JSON5 on purpose: comments, unquoted keys, single quotes, trailing commas.
call PUT /api/objects/mars "$(cat <<'JSON5'
{
  // Mars: example elements, phased so Mars is almost opposite Earth (behind the Sun)
  kind: 'planet', name: 'Mars', radius_km: 3389.5,
  image: {
    url: 'web/img/mars-simple.svg', size_px: 22,
    lod: [ { min_zoom: 4000, url: 'web/img/mars-detail.svg', size_px: 84 }, ],  // detailed sprite when zoomed in
  },
  orbit: { a: 1.524, e: 0.0934, i: 1.85, raan: 49.56, argp: 286.5, m0: 206.2, period: '686.98d', },
}
JSON5
)"
call PUT /api/objects/ceres    '{"kind":"dwarf","name":"Ceres","radius_km":473,
  "orbit":{"a":2.767,"e":0.0785,"i":10.59,"raan":80.3,"argp":73.6,"m0":200,"period":"1681.6d"}}'
call PUT /api/objects/jupiter  '{"kind":"planet","name":"Jupiter","radius_km":69911,"color":"#d8b48a",
  "orbit":{"a":5.203,"e":0.0489,"i":1.3,"raan":100.5,"argp":273.9,"m0":60,"period":"4332.6d"}}'
call PUT /api/objects/ganymede '{"kind":"moon","name":"Ganymede","radius_km":2634,
  "orbit":{"central":"jupiter","a":0.00716,"e":0.0013,"i":0.2,"period":"7.1546d"}}'

# Two Cortex relays on Earth's orbit, 120 degrees ahead and behind ("ref" = same orbit as earth).
call PUT /api/objects/relay-a '{"kind":"relay","name":"Relay A","orbit":{"ref":"earth","phase_deg":120}}'
call PUT /api/objects/relay-b '{"kind":"relay","name":"Relay B","orbit":{"ref":"earth","phase_deg":-120}}'

# A spacecraft in transit: timestamped waypoints, cubic (Hermite) interpolation.
# Speed is EXAGGERATED for the demo so you can see it move while the clock runs at 100x.
call PUT /api/objects/craft-1 '{"kind":"craft","name":"Craft 1 (demo)","trail":true,
  "path":{"interp":"cubic","points":[
    {"t":0,    "pos":{"x":1.03,"y":0.04,"z":0.000}},
    {"t":1500, "pos":{"x":0.80,"y":-0.38,"z":0.020}},
    {"t":3000, "pos":{"x":0.30,"y":-0.78,"z":0.040}},
    {"t":4500, "pos":{"x":-0.35,"y":-1.02,"z":0.050}}]}}'

echo "== links"
call PUT /api/links/earth-relay-a  '{"from":"earth","to":"relay-a","state":"up"}'
call PUT /api/links/relay-a-mars   '{"from":"relay-a","to":"mars","state":"up"}'
call PUT /api/links/earth-mars     '{"from":"earth","to":"mars","state":"down","label":"blocked by the Sun"}'
call PUT /api/links/earth-relay-b  '{"from":"earth","to":"relay-b","state":"idle"}'
call PUT /api/links/relay-b-mars   '{"from":"relay-b","to":"mars","state":"idle"}'

echo "== transmissions (light-speed pulses; duration is computed from the positions)"
# Hop 1: Earth -> Relay A. Light time is sqrt(3) AU * 499.005 s = ~864 s.
call POST /api/transmissions '{"id":"tx-hop1","from":"earth","to":"relay-a","start_t":300,"bytes":2400000,"label":"bundle 42"}'
# Hop 2 starts after hop 1 arrives plus 60 s of store-and-forward delay. A real simulator
# knows its own light times; here we approximate: 300 + 864.3 + 60.
HOP2=$(awk 'BEGIN{printf "%.1f", 300 + sqrt(3)*499.004784 + 60}')
call POST /api/transmissions "{\"id\":\"tx-hop2\",\"from\":\"relay-a\",\"to\":\"mars\",\"start_t\":$HOP2,\"bytes\":2400000,\"label\":\"bundle 42\"}"

echo "== go"
call PUT /api/ui '{"all":true}'
call PUT /api/view '{"fit":["sun","earth","mars","ceres","relay-a","relay-b","craft-1"],"tilt":0,"rotation":0}'
call POST /api/clock/resume

if [ "${DEMO_UPLOAD:-0}" = "1" ]; then
  echo "== upload a sprite and use it for Ceres"
  curl -sS -X POST "$BASE/api/images?name=ceres.svg" -H 'Content-Type: image/svg+xml' \
    --data-binary '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#9a8f84"/><circle cx="24" cy="26" r="6" fill="#7d736a"/></svg>'; echo
  call PUT /api/objects/ceres '{"image":{"url":"/api/images/ceres.svg","size_px":20}}'
fi

sleep 3
echo "== one-shot link flash (visual only)"
call POST /api/links/earth-mars/flash '{"color":"#ff5d5d","duration_ms":1500,"style":"flash"}'

if [ "${1:-}" = "tour" ]; then
  echo "== camera tour"
  sleep 12
  call PUT /api/view '{tilt:58, rotation:-25}'          # 3D oblique
  sleep 4
  call PUT /api/view '{follow:"earth", zoom:20000}'     # follow Earth, close enough to see the Moon
  sleep 5
  call PUT /api/clock '{rate:"1d/s"}'                   # time-lapse: planets and the Moon move
  sleep 6
  call PUT /api/view '{follow:null, tilt:0, rotation:0, fit:true}'
  call PUT /api/clock '{rate:"100"}'
fi
if [ "${DEMO_STATE:-0}" = "1" ]; then
  sleep 2
  echo "== save the scene, clear it, restore it"
  curl -sS --fail-with-body "$BASE/api/state" > /tmp/cortex-scene.json
  echo "saved $(wc -c < /tmp/cortex-scene.json | tr -d ' ') bytes to /tmp/cortex-scene.json"
  call POST '/api/reset?all=true'
  sleep 2
  curl -sS --fail-with-body -X PUT "$BASE/api/state" -H 'Content-Type: application/json' --data-binary @/tmp/cortex-scene.json; echo
  curl -sS --fail-with-body "$BASE/api/objects" | head -c 200; echo " ..."
fi
echo "done."
