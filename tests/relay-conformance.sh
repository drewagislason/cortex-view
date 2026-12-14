#!/usr/bin/env bash
# tests/relay-conformance.sh - checks that an HTTP relay follows API.md v0.1. bash + curl only.
#
#   tests/relay-conformance.sh [http://127.0.0.1:8080]
#
# Run it against a FRESH relay (it adds a few objects named conf-*). Exit code 0 = all passed.
BASE="${1:-http://127.0.0.1:8080}"
pass=0; fail=0
ok()   { pass=$((pass+1)); printf '  ok    %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf '  FAIL  %s\n        %s\n' "$1" "${2:-}"; }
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
req -X POST "$BASE/api/reset" >/dev/null
log=$(curl -sS "$BASE/api/log")
for t in link.put link.flash transmission.start clock.set clock.step view.set ui.set link.delete reset; do
  check "log has a $t command" "$log" "\"type\":\"$t\""
done
check "clock.set keeps the friendly rate string untouched" "$log" '"rate":"1h/s"'
check "pause is clock.set paused:true" "$log" '"paused":true'
check "reset all=false by default" "$log" '"type":"reset","data":{"all":false}'

# --- batch endpoint
code=$(req -X POST "$BASE/api/commands" -d '[ {type:"object.put", data:{id:"conf-b1", kind:"craft", pos:{x:0,y:0}}}, {type:"object.delete", data:{id:"conf-b1"}}, ]')
check "POST /api/commands (array, JSON5) -> 202" "$code" 202; check "batch reports accepted:2" "$(body)" '"accepted":2'
code=$(req -X POST "$BASE/api/commands" -d '{"data":{}}'); check "command without type -> 400" "$code" 400

# --- SSE: hello first, backlog, then live events
( sleep 1; curl -sS -o /dev/null -X PUT "$BASE/api/objects/conf-live" -d '{kind:"relay",pos:{x:1,y:1}}' ) &
sse=$(curl -sS -N --max-time 2.5 -D /tmp/conf.hdr "$BASE/api/events" 2>/dev/null)
wait
check "SSE content-type" "$(cat /tmp/conf.hdr)" 'text/event-stream'
check "SSE starts with hello" "$(printf '%s' "$sse" | head -1)" 'event: hello'
check "hello has server_wall_ms" "$sse" '"server_wall_ms"'
check "backlog is delivered (earlier object)" "$sse" '"id":"conf-json5"'
check "live event is delivered" "$sse" '"id":"conf-live"'
check "events are named 'event'" "$sse" 'event: event'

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

echo; echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
