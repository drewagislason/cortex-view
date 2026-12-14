#!/usr/bin/env bash
# examples/horizons.sh - fetch REAL positions from NASA/JPL Horizons and send them to the relay
# as a waypoint path (the viewer interpolates between the waypoints).
#
#   ./examples/horizons.sh [HORIZONS_ID] [object-id] [kind] [START] [STOP] [STEP]
#   ./examples/horizons.sh 499 mars planet 2026-12-11 2027-12-11 "10 d"      # the defaults
#
# Horizons ids: 10 Sun, 199-899 planets (399 Earth, 499 Mars, 599 Jupiter), 301 Moon, 1 Ceres (use "1;").
# Needs: bash, curl, awk. Docs: https://ssd-api.jpl.nasa.gov/doc/horizons.html
#
# Frame: ecliptic of J2000, centred on the Sun (body centre), units AU, which is what the viewer uses.
# Time: sim seconds since the viewer's default epoch 2000-01-01T12:00:00Z (J2000). Horizons returns TDB;
# the ~69 s difference between TDB and UTC is ignored here (irrelevant at this scale).
set -euo pipefail
BASE="${CORTEX:-http://127.0.0.1:8080}"
ID="${1:-499}"; OBJ="${2:-mars}"; KIND="${3:-planet}"
START="${4:-2026-12-11}"; STOP="${5:-2027-12-11}"; STEP="${6:-10 d}"

raw=$(curl -fsS -G "https://ssd.jpl.nasa.gov/api/horizons.api" \
  --data-urlencode "format=text" \
  --data-urlencode "COMMAND='$ID'" --data-urlencode "OBJ_DATA='NO'" --data-urlencode "MAKE_EPHEM='YES'" \
  --data-urlencode "EPHEM_TYPE='VECTORS'" --data-urlencode "CENTER='500@10'" \
  --data-urlencode "START_TIME='$START'" --data-urlencode "STOP_TIME='$STOP'" --data-urlencode "STEP_SIZE='$STEP'" \
  --data-urlencode "VEC_TABLE='1'" --data-urlencode "REF_PLANE='ECLIPTIC'" \
  --data-urlencode "OUT_UNITS='AU-D'" --data-urlencode "CSV_FORMAT='YES'")

# Rows look like:  2461385.5, A.D. 2026-Dec-11 00:00:00.0000, X, Y, Z,
points=$(printf '%s\n' "$raw" | awk -F, '
  /\$\$SOE/ {on=1; next}  /\$\$EOE/ {on=0}
  on { t=($1-2451545.0)*86400; printf "%s{\"t\":%.0f,\"pos\":{\"x\":%.9f,\"y\":%.9f,\"z\":%.9f}}", (n++?",":""), t, $3, $4, $5 }')
[ -n "$points" ] || { echo "No data returned by Horizons. Raw reply:"; printf '%s\n' "$raw" | head -20; exit 1; }
n=$(printf '%s' "$points" | grep -o '"t":' | wc -l | tr -d ' ')

curl -fsS -X PUT "$BASE/api/objects/$OBJ" -H 'Content-Type: application/json' \
  --data-binary "{\"kind\":\"$KIND\",\"name\":\"$OBJ\",\"path\":{\"interp\":\"cubic\",\"points\":[$points]}}"
echo
echo "sent $n Horizons waypoints for '$OBJ' ($START .. $STOP, step $STEP)."
echo "set the clock into that range, e.g.:  curl -X PUT $BASE/api/clock -d '{t:\"$START\", rate:\"1d/s\"}'"
