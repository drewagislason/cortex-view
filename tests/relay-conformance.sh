#!/usr/bin/env bash
# Copyright (c) 2026 Drew Gislason
#
# First milestone (Node 18+, curl):
#   tests/relay-conformance.sh --objects [http://127.0.0.1:9171]
#   tests/relay-conformance.sh --loopback
#
# Broader legacy checks:
# tests/relay-conformance.sh - checks that an HTTP relay follows API.md v0.2. bash + curl only.
#
#   tests/relay-conformance.sh [http://127.0.0.1:9171]
#
# Run it against a FRESH relay (it adds objects named conf-* and ends by restoring the state it saved). Exit code 0 = all passed.
case "${1:-}" in
  --objects|--loopback)
    DIR="$(cd "$(dirname "$0")" && pwd)"
    exec node "$DIR/objects-conformance.js" "$@"
    ;;
esac
BASE="${1:-http://127.0.0.1:9171}"
pass=0; fail=0
# Legacy checks belong to the broader API; identify object checks where possible.
tag() {
  case "$1" in
    *delete*|*DELETE*) printf '[CV-API-6,CV-UI-15] ';;
    *PUT\ object*|*object*) printf '[CV-API-6,CV-OBJ-1] ';;
    *) printf '[CV-RLY-1] ';;
  esac
}
ok()   { pass=$((pass+1)); printf '  ok    %s%s\n' "$(tag "$1")" "$1"; }
bad()  { fail=$((fail+1)); printf '  FAIL  %s%s\n        %s\n' "$(tag "$1")" "$1" "${2:-}"; }
check() { # check "name" "actual" "expected-substring"
  case "$2" in *"$3"*) ok "$1";; *) bad "$1" "expected to contain: $3 / got: $2";; esac
}
body() { tr -d ' \n' < /tmp/conf.body; }   # response body with whitespace removed (JSON spacing is up to the relay)
req() { curl -sS -o /tmp/conf.body -w '%{http_code}' "$@"; }

echo "relay at $BASE"
code=$(req "$BASE/api"); check "GET /api -> 200" "$code" 200; check "GET /api has api_version" "$(cat /tmp/conf.body)" '"api_version"'

# --- JSON5 bodies are accepted and become strict JSON
code=$(req -X PUT "$BASE/api/objects/conf-json5" --data-binary "{
  // comment
  kind: 'planet',            /* single quotes, unquoted keys */
  name: \"JSON5 test\",
  pos: { x: 0x10, y: .5, z: +1, },   // hex, leading dot, plus sign, trailing comma
}")
check "PUT object with JSON5 body -> 202" "$code" 202
check "response says ok + seq" "$(body)" '"ok":true'
code=$(req -X PUT "$BASE/api/objects/conf-strict" -H 'Content-Type: application/json' -d '{"kind":"planet","pos":{"x":1,"y":2}}')
check "PUT object with strict JSON -> 202" "$code" 202

log=$(curl -sS "$BASE/api/log")
line=$(printf '%s\n' "$log" | grep '"id":"conf-json5"' | head -1)
check "log line is the object.put command" "$line" '"type":"object.put"'
check "log line has hex converted to 16" "$line" '"x":16'
case "$line" in *"//"*|*"/*"*|*"'"*) bad "log line is strict JSON (no comments/single quotes)" "$line";; *) ok "log line is strict JSON (no comments/single quotes)";; esac
check "log line carries seq, wall, wall_ms" "$line" '"wall_ms"'
check "log line carries data.id from the URL" "$line" '"id":"conf-json5"'

# --- errors
code=$(req -X PUT "$BASE/api/objects/conf-bad" -d '{kind: ')
check "broken JSON5 -> 400" "$code" 400; check "error body has code invalid_body" "$(body)" '"invalid_body"'
code=$(req -X PUT "$BASE/api/objects/conf-bad" -d '[1,2]'); check "non-object body -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/objects/conf-bad" -d ''); check "empty body -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/objects/bad%20id" -d '{}'); check "bad id -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/objects/conf-a" -d '{"id":"other","kind":"planet","pos":{"x":0,"y":0}}'); check "body id != URL id -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/objects/conf-bad" -d '{kind:"planet", psos:{x:1,y:2}}')
check "unknown field (typo) -> 400" "$code" 400; check "typo error names the field" "$(body)" '"field":"psos"'
code=$(req -X PUT "$BASE/api/objects/conf-bad" -d '{pos:{x:1,y:2}}'); check "new object without kind -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/objects/conf-bad" -d '{kind:"planet"}'); check "new object without motion -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/objects/conf-bad" -d '{kind:"planet",orbit:{a:1,e:1.5}}'); check "eccentricity out of range -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/objects/conf-bad" -d '{kind:"moon",orbit:{central:"conf-nobody",a:1,period:"1d"}}'); check "orbit around unknown object -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/links/conf-badl" -d '{from:"conf-nobody",to:"conf-json5"}'); check "link to unknown object -> 400" "$code" 400
code=$(req -X DELETE "$BASE/api/objects/conf-nobody"); check "delete unknown object -> 404" "$code" 404
code=$(req -X POST "$BASE/api/clock/step" -d '{dt:"soon"}'); check "bad duration -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/clock" -d '{rate:"fast please"}'); check "bad rate -> 400" "$code" 400
code=$(req -X PUT "$BASE/api/view" -d '{tilt:120}'); check "tilt out of range -> 400" "$code" 400
seqnow=$(curl -sS "$BASE/api/state" | tr -d ' \n' | sed 's/.*"seq":\([0-9]*\).*/\1/')
curl -sS -o /dev/null -X PUT "$BASE/api/objects/conf-bad" -d '{kind:"planet", psos:{x:1}}'
seqafter=$(curl -sS "$BASE/api/state" | tr -d ' \n' | sed 's/.*"seq":\([0-9]*\).*/\1/')
[ "$seqnow" = "$seqafter" ] && ok "a rejected write does not change seq ($seqnow)" || bad "a rejected write does not change seq" "$seqnow -> $seqafter"
code=$(req "$BASE/api/nope"); check "unknown endpoint -> 404" "$code" 404; check "404 body is JSON error" "$(cat /tmp/conf.body)" '"error"'

# --- other commands map to the right types
req -X PUT "$BASE/api/links/conf-l" -d "{from:'conf-json5', to:'conf-strict', state:'up'}" >/dev/null
req -X POST "$BASE/api/links/conf-l/flash" -d '{color:"#ff0000"}' >/dev/null
req -X POST "$BASE/api/links/conf-l/flash" >/dev/null     # body optional
code=$(req -X POST "$BASE/api/transmissions" -d '{from:"conf-json5", to:"conf-strict"}')
check "POST transmission without id -> 202" "$code" 202; check "relay assigned an id tx-*" "$(body)" '"id":"tx-'
req -X PUT "$BASE/api/clock" -d "{rate:'1h/s', paused:true}" >/dev/null
req -X POST "$BASE/api/clock/step" -d '{dt:"10min"}' >/dev/null
req -X POST "$BASE/api/clock/pause" >/dev/null; req -X POST "$BASE/api/clock/resume" >/dev/null
req -X PUT "$BASE/api/view" -d '{tilt:30,}' >/dev/null
req -X PUT "$BASE/api/ui" -d '{legend:false}' >/dev/null
req -X DELETE "$BASE/api/links/conf-l" >/dev/null
log=$(curl -sS "$BASE/api/log")
for t in link.put link.flash transmission.start clock.set clock.step view.set ui.set link.delete; do
  check "log has a $t command" "$log" "\"type\":\"$t\""
done
check "clock.set keeps the friendly rate string untouched" "$log" '"rate":"1h/s"'
check "pause is clock.set paused:true" "$log" '"paused":true'

# --- state: the relay is the authoritative state holder
code=$(req "$BASE/api/state"); check "GET /api/state -> 200" "$code" 200
st=$(body)
for k in '"seq"' '"state"' '"clock"' '"objects"' '"links"' '"transmissions"' '"view"' '"ui"'; do check "state document has $k" "$st" "$k"; done
check "state contains conf-json5 with merged fields" "$st" '"id":"conf-json5"'
check "state stores the JSON5 hex value as 16" "$st" '"x":16'
hdr=$(curl -sS -D - -o /dev/null "$BASE/api/state")
etag=$(printf '%s' "$hdr" | tr -d '\r' | awk 'tolower($1)=="etag:"{print $2}')
cur=$(printf '%s' "$st" | sed 's/.*"seq":\([0-9]*\).*/\1/')
[ "$etag" = "\"$cur\"" ] && ok "GET /api/state ETag is the seq ($etag)" || bad "GET /api/state ETag is the seq" "ETag $etag vs seq $cur"
code=$(req "$BASE/api/objects/conf-json5"); check "GET /api/objects/{id} -> 200" "$code" 200; check "GET object returns the object" "$(body)" '"object"'
code=$(req "$BASE/api/objects"); check "GET /api/objects -> 200" "$code" 200
code=$(req "$BASE/api/links"); check "GET /api/links -> 200" "$code" 200
code=$(req "$BASE/api/clock"); check "GET /api/clock -> 200" "$code" 200
code=$(req "$BASE/api/view"); check "GET /api/view -> 200" "$code" 200
code=$(req "$BASE/api/ui"); check "GET /api/ui -> 200" "$code" 200
code=$(req "$BASE/api/objects/conf-nobody"); check "GET unknown object -> 404" "$code" 404
hdr=$(curl -sS -D - -o /dev/null -X PUT "$BASE/api/objects/conf-json5" -d '{name:"renamed"}')
check "write response carries ETag" "$hdr" 'ETag'
curl -sS "$BASE/api/state" > /tmp/conf.saved.json

# --- optimistic concurrency with If-Match
cur=$(curl -sS "$BASE/api/state" | tr -d ' \n' | sed 's/.*"seq":\([0-9]*\).*/\1/')
code=$(req -X PUT "$BASE/api/objects/conf-json5" -H "If-Match: \"$cur\"" -d '{name:"if-match ok"}')
check "If-Match with the current seq -> 202" "$code" 202
code=$(req -X PUT "$BASE/api/objects/conf-json5" -H "If-Match: \"$cur\"" -d '{name:"if-match stale"}')
check "If-Match with an old seq -> 412" "$code" 412; check "412 body code precondition_failed" "$(body)" 'precondition_failed'
check "stale write was not applied" "$(curl -sS "$BASE/api/objects/conf-json5" | tr -d ' \n')" '"name":"if-matchok"'
code=$(req -X PUT "$BASE/api/objects/conf-json5" -H 'If-Match: *' -d '{name:"star ok"}')
check "If-Match: * -> 202" "$code" 202

# --- batch is all-or-nothing
cur=$(curl -sS "$BASE/api/state" | tr -d ' \n' | sed 's/.*"seq":\([0-9]*\).*/\1/')
code=$(req -X POST "$BASE/api/commands" -d '[{type:"object.put",data:{id:"conf-atomic",kind:"craft",pos:{x:0,y:0}}},{type:"object.put",data:{id:"conf-atomic2",kind:"craft",bogus:1}}]')
check "batch with one invalid command -> 400" "$code" 400
code=$(req "$BASE/api/objects/conf-atomic"); check "the valid first command of a failed batch was not applied" "$code" 404

# --- batch endpoint
code=$(req -X POST "$BASE/api/commands" -d '[ {type:"object.put", data:{id:"conf-b1", kind:"craft", pos:{x:0,y:0}}}, {type:"object.delete", data:{id:"conf-b1"}}, ]')
check "POST /api/commands (array, JSON5) -> 202" "$code" 202; check "batch reports accepted:2" "$(body)" '"accepted":2'
code=$(req -X POST "$BASE/api/commands" -d '{"data":{}}'); check "command without type -> 400" "$code" 400

# --- SSE: hello, snapshot, then live events
( sleep 1; curl -sS -o /dev/null -X PUT "$BASE/api/objects/conf-live" -d '{kind:"relay",pos:{x:1,y:1}}' ) &
sse=$(curl -sS -N --max-time 2.5 -D /tmp/conf.hdr "$BASE/api/events" 2>/dev/null)
wait
check "SSE content-type" "$(cat /tmp/conf.hdr)" 'text/event-stream'
check "SSE starts with hello" "$(printf '%s' "$sse" | head -1)" 'event: hello'
check "hello has server_wall_ms" "$sse" '"server_wall_ms"'
check "hello has api_version 0.2" "$(printf '%s' "$sse" | tr -d ' ')" '"api_version":"0.2"'
check "hello is followed by a snapshot" "$sse" 'event: snapshot'
snap=$(printf '%s\n' "$sse" | awk '/^event: snapshot/{getline; print; exit}')
check "snapshot carries the state" "$snap" '"state"'
check "snapshot includes objects created earlier" "$snap" '"id":"conf-json5"'
check "live event is delivered" "$sse" '"id":"conf-live"'
check "events are named 'event'" "$sse" 'event: event'
# seq of snapshot, then live events strictly increasing by one
seqs=$(printf '%s\n' "$sse" | awk '/^id: /{print $2}' | tr '\n' ' ')
prev=""; mono=yes
for q in $seqs; do [ -n "$prev" ] && [ "$q" -ne $((prev+1)) ] && mono=no; prev=$q; done
[ "$mono" = yes ] && ok "SSE ids increase by exactly 1 (no gap, no duplicate): $seqs" || bad "SSE ids increase by exactly 1" "$seqs"

# --- CORS
hdr=$(curl -sS -D - -o /dev/null -X OPTIONS "$BASE/api/objects/x" -H 'Origin: https://example.com' -H 'Access-Control-Request-Method: PUT' -H 'Access-Control-Request-Headers: content-type')
check "preflight allows origin" "$(printf '%s' "$hdr" | tr 'A-Z' 'a-z')" 'access-control-allow-origin'
check "preflight allows PUT" "$hdr" 'PUT'
hdr=$(curl -sS -D - -o /dev/null "$BASE/api" -H 'Origin: https://example.com')
check "normal responses carry Access-Control-Allow-Origin" "$(printf '%s' "$hdr" | tr 'A-Z' 'a-z')" 'access-control-allow-origin'
hdr=$(curl -sS -D - -o /dev/null -X PUT "$BASE/api/objects/bad%20id" -d '{}' -H 'Origin: https://example.com')
check "error responses carry CORS too" "$(printf '%s' "$hdr" | tr 'A-Z' 'a-z')" 'access-control-allow-origin'

# --- images
code=$(req -X POST "$BASE/api/images?name=conf.svg" -H 'Content-Type: image/svg+xml' --data-binary '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>')
check "upload image -> 201" "$code" 201
code=$(req "$BASE/api/images/conf.svg"); check "GET uploaded image -> 200" "$code" 200
check "image served back unchanged" "$(cat /tmp/conf.body)" '<svg'
code=$(req -X POST "$BASE/api/images?name=evil.exe" --data-binary 'x'); check "bad image extension -> 400" "$code" 400
code=$(req -X DELETE "$BASE/api/images/conf.svg"); check "DELETE image -> 200" "$code" 200

# --- save and restore
code=$(req -X PUT "$BASE/api/state" --data-binary @/tmp/conf.saved.json)
check "PUT /api/state (restore a saved GET /api/state) -> 200" "$code" 200
st=$(curl -sS "$BASE/api/state" | tr -d ' \n')
case "$st" in *'"id":"conf-live"'*) bad "restore removed objects created after the save" "$st";; *) ok "restore removed objects created after the save";; esac
check "restore brought back the saved objects" "$st" '"id":"conf-json5"'
check "record log contains the scene.replace" "$(curl -sS "$BASE/api/log" | tr -d ' ')" '"type":"scene.replace"'
code=$(req -X PUT "$BASE/api/state" -d '{objects:[{id:"x",kind:"planet",orbit:{a:-1}}]}'); check "invalid snapshot -> 400" "$code" 400
rm -f /tmp/conf.saved.json
# --- simulator control: reverse clock, absolute sim time, positions pushed from outside
code=$(req -X PUT "$BASE/api/clock" -d '{epoch:"2026-01-01T00:00:00Z", t:"2026-06-01T00:00:00Z", rate:"-1h/s"}')
check "PUT /api/clock negative rate -> 202" "$code" 202
st=$(curl -sS "$BASE/api/clock" | tr -d ' 
'); check "negative rate stored (-3600)" "$st" '"rate":-3600'
t1=$(curl -sS "$BASE/api/clock" | sed -n 's/.*"t": *\([-0-9.e+]*\).*/\1/p'); sleep 1
t2=$(curl -sS "$BASE/api/clock" | sed -n 's/.*"t": *\([-0-9.e+]*\).*/\1/p')
awk -v a="$t1" -v b="$t2" 'BEGIN { exit !(b < a) }' && ok "reverse clock: sim time decreases ($t1 -> $t2)" || bad "reverse clock: sim time decreases" "$t1 -> $t2"
code=$(req -X PUT "$BASE/api/clock" -d '{t:"2020-01-01T00:00:00Z", paused:true}'); check "PUT /api/clock absolute time (jump back) -> 202" "$code" 202
t3=$(curl -sS "$BASE/api/clock" | sed -n 's/.*"t": *\([-0-9.e+]*\).*/\1/p')
awk -v a="$t3" 'BEGIN { d = a + 189388800; if (d < 0) d = -d; exit !(d < 5) }' && ok "jump back landed on 2020-01-01 (t=$t3)" || bad "jump back landed on 2020-01-01" "t=$t3"
check "jump keeps the rate" "$(curl -sS "$BASE/api/clock" | tr -d ' 
')" '"rate":-3600'
code=$(req -X PUT "$BASE/api/clock" -d '{t:"2031-06-01", rate:1}'); check "PUT /api/clock absolute time (jump forward) -> 202" "$code" 202
code=$(req -X PUT "$BASE/api/objects/conf-sim" -d '{kind:"planet", orbit:{a:1.5}}'); check "PUT object on an orbit -> 202" "$code" 202
code=$(req -X PUT "$BASE/api/objects/conf-sim" -d '{pos:{x:0.3,y:0.4}, t:0}'); check "pushed position with t -> 202" "$code" 202
code=$(req -X PUT "$BASE/api/objects/conf-sim" -d '{pos:{x:0.5,y:0.4}, t:100}'); check "second pushed position -> 202" "$code" 202
st=$(curl -sS "$BASE/api/objects/conf-sim" | tr -d ' 
')
check "orbit replaced by simulator waypoints (path)" "$st" '"path":{'
case "$st" in *'"orbit"'*) bad "orbit removed after pushed positions" "$st";; *) ok "orbit removed after pushed positions";; esac
code=$(req -X PUT "$BASE/api/objects/conf-sim" -d '{pos:{x:0.9,y:0.1}}'); check "pushed fixed position without t -> 202" "$code" 202
check "fixed position stored" "$(curl -sS "$BASE/api/objects/conf-sim" | tr -d ' 
')" '"pos":{"x":0.9'
code=$(req -X DELETE "$BASE/api/objects/conf-sim"); check "DELETE conf-sim -> 202" "$code" 202

req -X POST "$BASE/api/reset" >/dev/null
log=$(curl -sS "$BASE/api/log" | tr -d ' ')
check "log has a reset command" "$log" '"type":"reset"'
check "reset all=false by default" "$log" '"type":"reset","data":{"all":false}'

echo; echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
