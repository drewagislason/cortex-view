# The Cortex visualization API — v0.1 (draft)

Status: **draft v0.1** for review. Everything about commands (section 3), the static modes (5) and the JavaScript API (6) is
implemented in the viewer (`web/`) and checked by `tests/core.test.js`. The HTTP relay described in section 4 is **specified, not
built yet**; `tests/relay-conformance.sh` checks any relay against this document (a throwaway Python stub passes it).

Contents: [1 Overview](#1-overview) · [2 Common rules](#2-common-rules) · [3 Command reference](#3-command-reference) ·
[4 The HTTP relay contract](#4-the-http-relay-contract) · [5 Running without a relay (static modes)](#5-running-without-a-relay-static-modes) ·
[6 The JavaScript API](#6-the-javascript-api-windowcortex) · [7 Open questions](#7-open-questions-and-limits)

---

## 1. Overview

The viewer is a **passive web page**. It draws whatever it is told and holds *all* the scene logic itself: objects, orbit propagation,
waypoint paths, the sim clock, light-speed transmission pulses, camera and on-screen controls. HTML + CSS + JavaScript only: no build
step, no CDN.

Everything the outside world does is a **command**, one small JSON object:

```json
{ "type": "object.put", "data": { "id": "mars", "kind": "planet", "orbit": { "a": 1.524 } } }
```

The same command format is used everywhere:

| Where | How commands arrive |
|---|---|
| curl / simulator → relay | one HTTP request per command (`PUT /api/objects/mars` …), or a batch to `POST /api/commands` |
| relay → browsers | Server-Sent Events, one command per message, stamped with `seq` and wall time |
| relay → disk | `.ndjson` record log, one stamped command per line |
| static file → browser | `?replay=URL` (a recorded run) or `?poll=URL` (a file polled every N seconds) |
| JavaScript in the page | `cortex.send({...})` |

```
 simulator / curl ──HTTP (JSON5)──▶  relay (thin, optional)  ──SSE──▶  viewer page(s)
                                        └─ .ndjson log ─────────────▶  replay later, no server needed
 simulator ──sftp a file──▶ static web host ◀──poll──  viewer page
```

The relay is deliberately dumb: it checks that the request is well-formed JSON5, wraps it in an envelope, stamps it, forwards it and logs
it. It does **not** understand scenes. All semantic validation lives in the viewer ([2.7](#27-where-validation-happens)).

---

## 2. Common rules

### 2.1 Coordinates and units
* Positions are **heliocentric ecliptic, in AU**: `x` toward the vernal equinox, `y` 90° counter-clockwise from `x` (seen from ecliptic
  north), `z` toward ecliptic north. The Sun is the origin. `z` may be omitted (= 0). Each coordinate must be within ±100 000.
* Angles in **degrees**. Orbit sizes in **AU**. `radius_km` in km. `vel_kms` in km/s. `gm` in km³/s².
* 1 AU = 149 597 870.7 km; light takes **499.004784 s** to cross 1 AU.

### 2.2 Sim time
* A *sim time* is a number of **seconds since the scene epoch**, or an **ISO 8601 string** (`"2035-03-01T00:00:00Z"`; no zone = UTC;
  `"2035-03-01"` is also fine).
* The epoch defaults to **2000-01-01T12:00:00Z** (J2000) and can be changed with `clock.set {"epoch": ...}`. Set the epoch *before*
  sending ISO times that depend on it. Leap seconds are ignored (every day has 86 400 s).
* Handy: `{"epoch":"2035-03-01T00:00:00Z","t":0}` makes `t=0` the start of your run, so later times are plain seconds from the start.
* A **duration** is a number of seconds or a string such as `"90"`, `"30min"`, `"1.5h"`, `"2d"`. Units: `ms s m min h d w y`
  (`m` and `min` = minute; `y` = 365.25 days).
* A **rate** is sim seconds per wall-clock second: a number, or a string: `"100"`, `"x100"`, `"1h/s"`, `"1d/10s"` (one sim day per 10 wall
  seconds), `"1s/10min"` (slower than real time), `"realtime"`. Negative rates run time backwards; `|rate|` ≤ 1e12.

### 2.3 Ids
Object, link, transmission and image names are 1–64 characters of `A-Z a-z 0-9 _ - .` (regex `^[A-Za-z0-9_.-]{1,64}$`). They appear as the
last URL path segment.

### 2.4 Colors
`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, or a CSS color name (`"gold"`).

### 2.5 PUT is upsert-and-merge
`object.put` and `link.put` create the thing if it does not exist, otherwise **update only the fields you send**. To change a label or a
position you do not have to resend `kind`. Where allowed (`label`, `image`), `null` clears the field.

### 2.6 JSON5 request bodies
**Every request body may be JSON5** (a superset of JSON): comments (`// …`, `/* … */`), unquoted keys, single-quoted strings, trailing
commas, hex numbers (`0x10`), leading/trailing decimal points (`.5`, `5.`), a leading `+`. Strict JSON is accepted too.
Responses, SSE messages and the `.ndjson` log are always **strict JSON**.

```bash
curl -X PUT localhost:8080/api/objects/mars --data-binary "{
  // Mars (example elements)
  kind: 'planet', name: \"Mars\",
  orbit: { a: 1.524, e: 0.0934, period: '686.98d', },   // trailing comma is fine
}"
```

(`NaN` and `Infinity` are not valid commands and are rejected.)

### 2.7 Where validation happens
* The **relay** checks only: the body is valid JSON5, is an object, ids look right, the size limit. It answers `202 Accepted`.
* The **viewer** checks everything else (field names, ranges, unknown objects …) when the command arrives. A rejected command changes
  nothing, shows a red message on the page and is added to `cortex.errors`. **curl cannot see these errors**, because the relay has already
  answered. While developing, keep the page open, watch `cortex.errors` in the browser console, or validate offline with Node
  (section 6). See [open question 1](#7-open-questions-and-limits).
* Unknown fields are rejected on purpose, so typos (`"rotaton"`) do not pass silently.
* Commands that refer to other objects (`link.put`, `transmission.start`, `orbit.central`, `orbit.ref`, `view.follow`) need those objects
  to exist already: **create objects first**.

### 2.8 What the viewer does with time
Each browser runs its own sim clock from the last `clock.set`: `sim_t = t + (wall_now − wall_at_command) × rate` (frozen while paused).
Orbits and paths are evaluated at `sim_t` every frame; the simulator only sends elements or keyframes. The *wall time of a command* is the
relay's `wall_ms` stamp (corrected for clock differences using `server_wall_ms` from `hello`), so late joiners and replays see the same
clock as everybody else.

---

## 3. Command reference

Each section gives the command type, the HTTP form the relay accepts (section 4), the fields and a curl example. In the HTTP forms the
body of the request is the command's `data` (for `PUT /api/objects/{id}` the relay adds `"id"` from the URL).

### 3.1 `object.put` — create or update an object
`PUT /api/objects/{id}`

**Identity and look**

| Field | Type | Notes |
|---|---|---|
| `kind` | string | **required on create**: `star planet moon dwarf asteroid comet craft relay`. Sets default color and size |
| `name` | string ≤128 | shown in lists and the info card; default = id |
| `label` | string ≤256 or `null` | text drawn next to the object; default = name; `null` clears |
| `label_visible` | bool | default true; `false` hides this object's label |
| `color` | color | overrides the kind's default color (also tints its orbit and trail) |
| `radius_hint` | number 0.5–200 | marker radius in screen pixels |
| `radius_km` | number > 0 | physical radius; once the true size on screen exceeds the marker (zoomed in far) the body is drawn at true scale |
| `image` | string, object or `null` | sprite, see below |
| `trail` | `true`, `false` or duration | fading trail behind the object. `true` = automatic (a fifth of the orbit period; the whole history for a path) |
| `show_path` | `true`, `false`, `"auto"` | always / never draw this object's orbit ellipse or path line; `"auto"` (default) follows the global Orbits / Paths layer toggles |

**Motion: give at most one of `pos`, `path`, `orbit`** per command. A *new* object needs one. Sending a different one later replaces the old motion.

1. **Static position:** `"pos": {"x":1,"y":0,"z":0}`
2. **Streamed waypoints:** `"pos": {...}, "t": <sim time>` adds one timestamped waypoint to the object's path (creating the path if
   needed; same `t` replaces). The viewer interpolates between waypoints and *holds* the first / last position outside the range. This is
   the "sparse keyframes" mode for a simulator. The last 20 000 waypoints are kept. (`t` without `pos` is an error.)
3. **Path** (bulk waypoints): `"path": {"interp":"cubic","points":[{"t":0,"pos":{...},"vel_kms":{...}}, …]}`, or just the array of points.
   * `interp`: `"cubic"` (default; cubic Hermite, tangents estimated from neighbouring points, or taken from `vel_kms` if given) or `"linear"`.
   * Points are sorted by `t`; duplicate times are an error; 1–20 000 points. `vel_kms` is optional per point.
4. **Orbit** (Keplerian, propagated by the viewer from sim time; no further commands needed):

   | Field | Meaning |
   |---|---|
   | `a` | semi-major axis, AU (**required**) |
   | `e` | eccentricity, 0 ≤ e < 1 (default 0) |
   | `i`, `raan`, `argp` | inclination, longitude of ascending node Ω, argument of periapsis ω, degrees (default 0) |
   | `m0` | mean anomaly at `epoch`, degrees (default 0) |
   | `epoch` | sim time at which `m0` holds (number or ISO; default 0 = scene epoch) |
   | `period` | orbital period (duration) **or** |
   | `gm` | GM of the central body, km³/s²; period = 2π√(a³/GM). *Give either `period` or `gm`, not both.* With neither: if there is no `central`, the Sun's GM is used; with a `central`, one of them is required |
   | `central` | id of the body being orbited (a planet, for its moons). Omitted = the Sun / origin. The orbit is carried along with that body |

   **Same orbit as another object:** `"orbit": {"ref": "earth", "phase_deg": 120}` copies Earth's elements (including its `central`) and shifts
   the mean anomaly by `phase_deg` (positive = ahead). This is how relays sit on Earth's orbit at ±120°. `ref` must name an object that has
   explicit elements (not another `ref`). With `ref` only `phase_deg` may be given.

**Images and level of detail**

```json
"image": { "url": "img/mars-simple.svg", "size_px": 22,
           "lod": [ { "min_zoom": 4000, "url": "img/mars-detail.svg", "size_px": 84 } ] }
```
`image` may also be a plain URL string. `url` may be `http(s)://…`, a `data:image/…` URI or a relative path; a path starting with `/` is
resolved against the relay when the page is connected to one with `?server=` (e.g. `/api/images/mars.png`, 4.8). `size_px` (default 32) is the
sprite's on-screen diameter. `lod` entries take over once the view **zoom (pixels per AU) ≥ `min_zoom`**; of the matching entries the one with
the highest `min_zoom` wins; an entry without `size_px` keeps the base size. Images can be swapped or removed any time (`"image": null`).
Formats: whatever the browser draws (PNG, JPEG, GIF, WebP, SVG).

```bash
# a planet on an orbit, written as JSON5
curl -X PUT localhost:8080/api/objects/earth -d "{kind:'planet', name:'Earth', radius_km:6371, trail:'20d', orbit:{a:1, period:'365.256d'}}"
# its moon (orbits Earth, so it needs central + period or gm)
curl -X PUT localhost:8080/api/objects/moon -d '{"kind":"moon","orbit":{"central":"earth","a":0.00257,"e":0.0549,"i":5.145,"period":"27.32d"}}'
# a relay 120 degrees ahead of Earth on the same orbit
curl -X PUT localhost:8080/api/objects/relay-a -d '{"kind":"relay","name":"Relay A","orbit":{"ref":"earth","phase_deg":120}}'
# a spacecraft streamed as sparse timestamped waypoints
curl -X PUT localhost:8080/api/objects/craft-1 -d '{"kind":"craft","trail":true,"pos":{"x":1.02,"y":0.03,"z":0},"t":0}'
curl -X PUT localhost:8080/api/objects/craft-1 -d '{"pos":{"x":0.90,"y":-0.2,"z":0.01},"t":3600}'
# change only the label; hide it later
curl -X PUT localhost:8080/api/objects/craft-1 -d '{"label":"Craft 1 - burn complete"}'
curl -X PUT localhost:8080/api/objects/craft-1 -d '{"label_visible":false}'
```

### 3.2 `object.delete`
`DELETE /api/objects/{id}`. Also removes links and transmissions that touch the object, and stops following it.
`curl -X DELETE localhost:8080/api/objects/craft-1`

### 3.3 `link.put` / `link.delete` — a line between two objects
`PUT /api/links/{id}` · `DELETE /api/links/{id}`

| Field | Notes |
|---|---|
| `from`, `to` | object ids; both required on create; both objects must exist; must differ |
| `state` | `idle` (faint line, default), `up` (lit), `down` (red, dashed) |
| `label` | text at the middle of the line |
| `color` | overrides the lit color |

`curl -X PUT localhost:8080/api/links/earth-relay-a -d '{"from":"earth","to":"relay-a","state":"up"}'`

### 3.4 `link.flash` — one-shot flash on a link
`POST /api/links/{id}/flash` (body optional). Visual only, nothing is stored in the scene. It plays in the browsers connected *now* (and in
a replay at its recorded moment); a browser that joins later does not replay old flashes.

| Field | Default | Notes |
|---|---|---|
| `color` | `#ffffff` | |
| `duration_ms` | 1000 | 50–60 000 |
| `style` | `flash` | `flash` = the whole link glows and fades; `pulse` = a dot runs from `from` to `to` over `duration_ms` |

`curl -X POST localhost:8080/api/links/earth-mars/flash -d '{"color":"#ff5d5d","duration_ms":1500}'`

### 3.5 `transmission.start` / `transmission.delete` — a light-speed pulse
`POST /api/transmissions` · `DELETE /api/transmissions/{id}`

| Field | Notes |
|---|---|
| `id` | optional; if missing the relay adds `tx-<seq>` (the viewer would otherwise invent `tx-<n>`). An existing id is an error (delete it first) |
| `from`, `to` | object ids (must exist, must differ). A link between them is not required |
| `start_t` | sim time the pulse leaves (default: the current sim time) |
| `duration_s` | optional override. **Default: light travel time** = distance(from, to) at `start_t` × 499.004784 s/AU, computed once by the viewer when it receives the command |
| `bytes`, `label`, `color` | `bytes` (non-negative integer) and `label` appear in the transmissions list; `color` colors the pulse |

The pulse is drawn on the line between the endpoints' *current* positions at fraction `(sim_t − start_t) / duration_s`, with a bright tail,
and an expanding ring at the receiver when it arrives. Progress and time left are listed on screen. Transmissions stay in the scene after
arriving (the 1000 most recent are kept); `DELETE` removes one. While a pulse is in flight the link between the two objects (if any) is drawn
brighter. For store-and-forward, send one transmission per hop; your simulator knows when the relay forwards.

`curl -X POST localhost:8080/api/transmissions -d '{"id":"hop1","from":"earth","to":"relay-a","start_t":300,"bytes":2400000,"label":"bundle 42"}'`

### 3.6 `clock.set`, `clock.step` — sim time
`PUT /api/clock` · `POST /api/clock/step` · `POST /api/clock/pause` · `POST /api/clock/resume`

`clock.set` fields (all optional, at least one; omitted ones keep their current value, and `t` keeps the *current* sim time):

| Field | Notes |
|---|---|
| `t` | jump to this sim time (number or ISO) |
| `rate` | sim seconds per wall second: number or string like `"1h/s"`; `0` freezes; below 1 is slow motion; negative runs backwards |
| `paused` | `true` / `false` |
| `epoch` | ISO 8601 zero point for numeric times (changes what calendar date a given number means) |

`clock.step` takes `{"dt": <duration>}` (negative allowed) and moves the clock by that much without changing `rate` / `paused`. Pause + step gives
frame-by-frame control. `pause` / `resume` are shorthands for `clock.set {"paused": true | false}`.

```bash
curl -X PUT  localhost:8080/api/clock -d '{epoch:"2035-03-01T00:00:00Z", t:0, rate:"1h/s"}'   # 1 sim hour per second
curl -X PUT  localhost:8080/api/clock -d '{rate:"1s/10s"}'                                      # slow motion (0.1x)
curl -X POST localhost:8080/api/clock/pause
curl -X POST localhost:8080/api/clock/step -d '{dt:"10min"}'
curl -X POST localhost:8080/api/clock/resume
```
The on-screen time controls (play/pause, step, rate) also work, but affect **only that browser** until the next `clock.*` command or `reset`
arrives (which wins again), or the user presses *sync*.

### 3.7 `view.set` — the camera and layers
`PUT /api/view` (all fields optional, merged)

| Field | Notes |
|---|---|
| `zoom` | pixels per AU, 0.01 – 1e10 (≈ 100–300 shows the inner solar system; 20 000 shows the Moon's orbit; 1e6+ shows a planet's disc) |
| `tilt` | degrees, −90…90. **0 = looking straight down on the ecliptic**, 90 = edge-on. Anything else is an oblique 3D view in which `z` shows |
| `rotation` | degrees counter-clockwise as seen from ecliptic north |
| `center` | `{x,y,z}` AU to put in the middle of the screen (stops following) |
| `follow` | object id to keep centered, or `null` to stop. Not together with `center` |
| `fit` | one-shot: `true` = fit all objects, or `["earth","mars"]` = fit just those (at their position *now*). Sets center and zoom, stops following. Applied after `tilt` / `rotation` in the same command |
| `orbits`, `paths`, `trails`, `labels`, `grid` | layer toggles (bool). orbits = Keplerian ellipses, paths = waypoint lines, trails, all labels, AU rings |

Until a `view.set` with `zoom`, `center`, `follow` or `fit` arrives (or the user moves the camera) the page auto-fits the scene as objects
appear. The projection is orthographic. The on-screen controls (zoom slider and ±, tilt and rotate sliders, Fit / Top / 3D buttons, Follow menu,
layer chips) and gestures (wheel / pinch = zoom, drag = pan, right-drag or Alt / Shift-drag = rotate and tilt, two-finger twist = rotate) change
the same numbers **locally in that browser**; a `view.set` command sets them in every connected browser.

```bash
curl -X PUT localhost:8080/api/view -d '{tilt:58, rotation:-25, fit:["earth","mars","relay-a"]}'
curl -X PUT localhost:8080/api/view -d '{follow:"earth", zoom:20000}'
```

### 3.8 `ui.set` — show or hide on-screen controls
`PUT /api/ui`: booleans per group. `all` is applied first, then the named groups override.

| Group | What it controls |
|---|---|
| `status` | title, connection pill, "Open replay…" button |
| `clock` | date / time and rate readout |
| `time` | pause / step / rate controls |
| `view` | zoom / tilt / rotate / follow panel (and the "View" button on phones) |
| `layers` | Orbits / Paths / Trails / Labels / Grid toggles |
| `legend` | the legend |
| `transmissions` | the list of active transmissions |
| `info` | the object info card |
| `replay` | the replay bar (replay mode only) |
| `gestures` | `false` disables mouse / touch / keyboard camera control (kiosk mode) |

`curl -X PUT localhost:8080/api/ui -d '{all:false, clock:true}'` shows only the clock. The page also accepts `?hide=time,legend` or `?hide=all`.

### 3.9 `reset`
`POST /api/reset[?all=true]`: removes all objects, links and transmissions and resets the clock to its defaults (t = 0, rate 1, running, epoch
J2000). With `all=true` the view and ui settings are reset too. Command form: `{"type":"reset","data":{"all":false}}`.

### 3.10 Default look
Kind colors: star `#ffd36b`, planet `#6ea8ff`, moon `#c9ced8`, dwarf `#d9b38c`, asteroid `#b8a48a`, comet `#9be7ff`, craft `#7dff9b`, relay `#ffb23e`.
Crafts are drawn pointing along their motion; comets get a tail pointing away from the Sun. Link colors: up `#53e0ff`, idle faint grey, down `#ff5d5d` dashed.

---

## 4. The HTTP relay contract

This section is the spec for the relay (to be written in Rust). It is intentionally small: **receive, validate syntax, stamp, forward, log,
serve files.** It must not interpret object fields, do time or orbit math, or keep scene state.

### 4.1 Process
* One binary; plain HTTP is enough. Suggested default listen `127.0.0.1:8080`; `--listen ADDR` (or env `CORTEX_LISTEN`).
* `--record FILE`: append every event to FILE (4.6).
* `--web DIR`: directory with the viewer (the `web/` folder), served at `/` (4.9). Default `./web` if present.
* Optional: `--images-dir DIR` (persist uploaded images, 4.8), `--cors-origin ORIGIN` (default `*`), `--max-backlog N` (default 200 000).
* One log line per non-GET request on stderr is plenty.

### 4.2 Event envelope and stamping
For every accepted command the relay creates one **event**:

```json
{"seq":18,"wall":"2026-12-11T15:41:58.123Z","wall_ms":1797003718123,"type":"object.put","data":{"id":"mars","kind":"planet"}}
```

* `seq`: integer, starts at 1 when the relay starts, +1 per event, no gaps.
* `wall_ms`: the relay's Unix time in milliseconds when it accepted the request. `wall`: the same as ISO 8601 UTC, milliseconds, `Z`.
* `type`, `data`: copied from the command. `data` is always an object (`{}` if the command has none).
* Events are serialized as **compact strict JSON on one line** (no newlines inside), keys in the order shown.
* On startup the relay creates event 1: `{"type":"reset","data":{"all":true}}`, so every log and backlog begins from an empty scene.
* The relay keeps the events in an in-memory **backlog** (capped by `--max-backlog`; if the cap drops old events, say `"truncated":true` in
  `hello`). It *may* discard the backlog before a `reset` with `all:true` (the reset event itself stays as the first entry). The `.ndjson` file
  is never compacted.

### 4.3 Endpoints → commands

| HTTP request | Command created | `data` |
|---|---|---|
| `PUT /api/objects/{id}` | `object.put` | body + `"id":"{id}"` |
| `DELETE /api/objects/{id}` | `object.delete` | `{"id":"{id}"}` |
| `PUT /api/links/{id}` | `link.put` | body + `id` |
| `DELETE /api/links/{id}` | `link.delete` | `{"id"}` |
| `POST /api/links/{id}/flash` | `link.flash` | body (may be empty ⇒ `{}`) + `id` |
| `POST /api/transmissions` | `transmission.start` | body; **if `id` is missing the relay adds `"id":"tx-<seq>"`** (the seq of this event) |
| `DELETE /api/transmissions/{id}` | `transmission.delete` | `{"id"}` |
| `PUT /api/clock` | `clock.set` | body |
| `POST /api/clock/step` | `clock.step` | body |
| `POST /api/clock/pause` · `/resume` | `clock.set` | `{"paused":true}` · `{"paused":false}` |
| `PUT /api/view` | `view.set` | body |
| `PUT /api/ui` | `ui.set` | body |
| `POST /api/reset[?all=true]` | `reset` | `{"all":false}` or `{"all":true}` (`all=1` also true) |
| `POST /api/commands` | *(as given)* | body is one command `{"type":…,"data":…}` **or an array** of them; events are created in array order, all or none |

`data` is forwarded **verbatim** (after JSON5 → JSON). The relay does not rename, validate or drop fields. When the URL has an id and the
body also has `"id"`, they must be equal (else 400). `PUT /api/ui`, `/api/view`, `/api/clock` etc. require a body; `flash`, `pause`,
`resume`, `reset` and `DELETE` take none.

### 4.4 Request handling
* **Bodies are JSON5.** Parse with a real JSON5 parser (Rust: the `json5` crate; it also accepts strict JSON) into a generic value, check it is
  an object, and write it back as strict JSON. Non-finite numbers (`NaN`, `Infinity`) ⇒ 400. Integers beyond 2⁵³ may lose precision (acceptable).
* **Any `Content-Type` is accepted** (curl's default `application/x-www-form-urlencoded` must work). Body limit 1 MB for JSON (413 beyond).
* **Success:** `202 Accepted`, `Content-Type: application/json`:
  `{"ok":true,"seq":18,"type":"object.put","id":"mars"}` (`id` only when the data has one). Batch: `{"ok":true,"accepted":2,"seqs":[19,20]}`.
  Created and updated are not distinguished (the relay does not know).
* **Errors:** strict JSON `{"error":{"code":"…","message":"human readable","field":null}}` with status:

  | Status | `code` | When |
  |---|---|---|
  | 400 | `invalid_body` | not JSON5, not an object, empty, not UTF-8, non-finite number |
  | 400 | `invalid_id` | id does not match `^[A-Za-z0-9_.-]{1,64}$` |
  | 400 | `invalid_field` | body `id` ≠ URL id; command without a string `type`; `data` not an object |
  | 404 | `not_found` | unknown endpoint / image / file |
  | 405 | `method_not_allowed` | known path, wrong method |
  | 413 | `too_large` | body too big |
  | 400 / 415 | `invalid_name` / `unsupported_media_type` | bad image name / type (4.8) |

* The relay answers before any browser has applied the command; browsers may still reject it (2.7).

### 4.5 Server-Sent Events: `GET /api/events`
Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`, plus CORS (4.7). Body:

```
event: hello
data: {"api_version":"0.1","server_wall_ms":1797003718123,"seq":17,"backlog":17}

id: 1
event: event
data: {"seq":1,"wall":"…","wall_ms":…,"type":"reset","data":{"all":true}}

id: 2
event: event
data: {"seq":2,…}

: keepalive
```

1. `hello` first. `server_wall_ms` lets browsers correct for a clock difference between the relay machine and the viewing device;
   `seq` is the last event number at connect time; `backlog` is the number of events that follow as history; optional `"truncated":true`.
2. Then **every backlog event in order**, then live events as they happen, each as `event: event` with the envelope on a single `data:` line.
   No gap and no duplicate between the last backlog event and the first live one (take the snapshot and subscribe under one lock).
3. A comment line `: keepalive` every 15 s.
4. `Last-Event-ID` is ignored: on every (re)connect the client receives `hello` and the whole backlog and rebuilds its scene from scratch.
5. A client that cannot keep up may be disconnected; it will reconnect and resynchronize.

Viewers apply each event with its own `wall_ms` as "the time it happened", so a late joiner reconstructs the right clock and transmission progress.

### 4.6 The `.ndjson` record log (`--record FILE`)
Appended, one event per line, flushed after each line, **byte-identical to the SSE `data:` payload**. Nothing else is written (no header or
comments). Example:

```
{"seq":1,"wall":"2026-12-11T15:41:00.000Z","wall_ms":1797003660000,"type":"reset","data":{"all":true}}
{"seq":2,"wall":"2026-12-11T15:41:07.210Z","wall_ms":1797003667210,"type":"clock.set","data":{"epoch":"2035-03-01T00:00:00Z","t":0,"rate":"100"}}
```

Play it with no server: `index.html?replay=run.ndjson` or the **Open replay…** button (5.1). `GET /api/log` returns the current backlog in
exactly this format (`Content-Type: application/x-ndjson`), so `curl localhost:8080/api/log > run.ndjson` turns a live session into a
replay file. A file appended across several relay runs simply contains several `reset` events, which the viewer handles.

### 4.7 CORS
So the viewer can be hosted elsewhere (`index.html?server=http://localhost:8080` from IONOS, from a file, from another port):

* Every response, including errors and the SSE stream, carries `Access-Control-Allow-Origin: <--cors-origin, default *>`.
* `OPTIONS` on any path ⇒ `204` with `Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS`, `Access-Control-Allow-Headers: Content-Type`,
  `Access-Control-Max-Age: 86400` and, if the request carries `Access-Control-Request-Private-Network: true`, also
  `Access-Control-Allow-Private-Network: true` (harmless where unsupported).
* No cookies or credentials are used.

### 4.8 Images (uploaded sprites)
A convenience so sprites can be uploaded with curl instead of being hosted elsewhere. Not forwarded as commands.

| Request | Result |
|---|---|
| `POST /api/images?name=mars.png` (raw bytes, `Content-Type: image/png`) | store; `201` `{"name":"mars.png","url":"/api/images/mars.png","bytes":123,"content_type":"image/png"}` (replacing an existing name ⇒ `200`) |
| `POST /api/images` without `?name=` | name generated from the Content-Type (`img-1.png`) |
| `PUT /api/images/{name}` | same, name from the path |
| `GET /api/images/{name}` | the bytes; `Content-Type` from the file extension; `X-Content-Type-Options: nosniff`; `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'` (an SVG opened directly cannot run scripts); `Cache-Control: no-cache` |
| `GET /api/images` | `{"images":[{"name","url","bytes","content_type"}]}` |
| `DELETE /api/images/{name}` | `{"deleted":"{name}"}` |

Names follow the id rule and must end in `.png .jpg .jpeg .gif .webp .svg` (else 400 `invalid_name`). Limits: 16 MB per image, 128 MB total.
Use the returned `url` in `object.put` `image`. Uploaded images exist only on the relay (or in `--images-dir`); a recorded replay that
references them needs those files next to it, so for replays meant for static hosting use relative paths (`img/mars.png`) instead.

### 4.9 Static files and info
* `GET /` and any other non-`/api` path: files from `--web DIR` (`index.html`, `cortex-*.js`, `style.css`, `img/`, `demo/` …) with the right
  `Content-Type` by extension, `..` path traversal refused, `Cache-Control: no-cache`; otherwise a 404 JSON error.
* `GET /api` → `{"name":"cortex-relay","api_version":"0.1","seq":17,"backlog":17,"clients":2,"record":"run.ndjson"}` (`record` is `null` when off).
* `GET /api/log` → 4.6.

### 4.10 Not in the relay (by design)
No scene state; no `GET /api/state` (ask the page: `cortex.state()`); no orbit or light-time math; no field validation beyond 4.4.

### 4.11 Conformance
`tests/relay-conformance.sh http://127.0.0.1:8080` runs 50 checks of 4.2–4.9 with bash + curl (JSON5 bodies, error codes, SSE hello + backlog +
live event, CORS, log format, images). Run it against a fresh relay; it should pass completely.

---

## 5. Running without a relay (static modes)

`web/` is plain static files with relative paths: upload the folder as it is to any static host, in any subfolder (for example IONOS by sftp),
and open `index.html`. The data source is chosen by the URL:

| URL | Mode | What happens |
|---|---|---|
| `index.html?replay=URL` | **Replay** | fetches an `.ndjson` file and plays it, with a replay bar (play / pause, scrub, speed ×0.25 – ×16) |
| `index.html`, then **Open replay…** or drag a file onto the page | **Replay (local file)** | same, from a file on your computer; works from `file://` too |
| `index.html?poll=URL&interval=5` | **Poll** | every `interval` seconds (default 5, minimum 0.5) fetch URL and apply the commands not seen before |
| `index.html?server=http://host:8080` | **Live relay** | SSE client for a relay (4.5) |
| `index.html` served by the relay | **Live relay** | tries `api/events` on its own origin automatically |

Also: `?hide=time,legend` / `?hide=all` start with those UI groups hidden. With no data source the page just waits (the failed same-origin
`api/events` probe on a static host shows as one 404 in the console; harmless).

### 5.1 Replay files
NDJSON, one event per line: the relay's stamped envelope (4.2) or hand-written commands. `type` and `data` are required; `wall_ms` or `wall`
(optional) give the timing: events replay with their recorded wall-clock spacing, so rate changes, pulses and camera moves happen when they
originally did; an event without a timestamp inherits the previous one's. A JSON array of commands, or `{"commands":[…]}`, also works. Blank
lines and lines starting with `#` or `//` are ignored. The sim clock follows the recorded `clock.set` commands, so the replay-bar speed scales the
whole timeline including sim time. After the last event the replay keeps running for 20 s so transmissions can finish. A sample is
`web/demo/demo.ndjson`.

### 5.2 Poll files
`?poll=https://example.com/cortex/commands.ndjson`. The file is **append-only NDJSON** (or a JSON array / `{"commands":[…]}`). The page
remembers how many commands it has applied and applies only the new ones each time. If the file gets *shorter* or its first command changes,
the page assumes a new run: it clears the scene and applies the file from the start. A half-written last line is ignored until complete.
Commands without `wall_ms` take effect when the page picks them up (so a clock `t` is anchored at that poll; add `wall_ms` if you need exact
timing). A simulator can therefore drive the viewer just by appending lines and uploading the file (sftp), with no server at all. If the file is on a
different origin than the page, that host must send CORS headers. Latency = poll interval.

### 5.3 Live relay from a static page
`?server=http://localhost:8080` works from any page origin **if the relay sends CORS headers (4.7)**. Browser limits (from vendor documentation;
**not tested here on every browser**):

* A page loaded over **https** that talks to an **http** relay is "mixed content". Chrome and Firefox treat `http://localhost` and
  `http://127.0.0.1` as potentially trustworthy and allow it, but **Chrome 142 and later** also show a *Local Network Access* permission prompt
  the first time an https page contacts a local address. **Safari blocks https → http mixed content, including to `localhost`.**
  (<https://developer.chrome.com/blog/local-network-access>)
* So for a **local** relay the dependable setups are: open the viewer **from the relay itself** (`http://localhost:8080/`), or serve the viewer
  over plain `http` too, or put the relay behind https. An https static host (IONOS) can always use **replay** and **poll** modes.
* A `file://` page can usually open an http relay (Chrome, Firefox; Safari may refuse); the replay file picker needs no network at all.

---

## 6. The JavaScript API (`window.cortex`)

The same commands, inside the page. Works in every mode. Commands sent with `cortex.send` apply **in this browser only** (they are not sent to
the relay or to other viewers).

| Call | Does |
|---|---|
| `cortex.send(cmd \| [cmd, …])` | apply now; returns `{ok:true}` or `{ok:false, error:{code,message,field}}` (array in ⇒ array out) |
| `cortex.apply(cmd, wallMs)` | apply as if it arrived at that wall time (ms) |
| `cortex.state()` | snapshot `{clock, objects[], links[], transmissions[], view, ui}` |
| `cortex.simTime()` / `cortex.now()` | current sim seconds / the wall ms the page is using |
| `cortex.position(id, t?)` | position `{x,y,z}` at sim time `t` (number or ISO; default now), or null |
| `cortex.errors` | array of rejected commands `{error, command, at}` |
| `cortex.on(name, fn)` / `cortex.off(name, fn)` | names: `error`, `effect`, `mode` |
| `cortex.mode` | `"idle"`, `"live"`, `"poll"` or `"replay"` |
| `cortex.connect(url)`, `cortex.poll(url, seconds)`, `cortex.loadReplay(text)`, `cortex.disconnect()` | switch the data source |
| `cortex.select(id)` | select an object (info card) |

```js
cortex.send({type:'object.put', data:{id:'probe', kind:'craft', pos:{x:1,y:0,z:0}}});
cortex.send({type:'view.set',   data:{tilt:55, follow:'probe', zoom:5000}});
```
`cortex.core` exposes the pure scene library (`Scene`, `parseISO`, `parseRate`, `keplerState`, …). The same file loads in Node, which gives an
offline validator for generated command files:

```js
const C = require('./web/cortex-core.js');
const s = new C.Scene(Date.now());
const r = s.apply({type:'object.put', data:{id:'x', kind:'planet', pos:{x:1,y:0}}}, Date.now());  // {ok:false, error:{…}} on a bad command
```

---

## 7. Open questions and limits
1. **Error feedback to curl.** Validation lives in the viewer, so a typo shows only on the page. Options: (a) accept it; (b) viewers `POST /api/reports`
   their rejected commands and the relay offers `GET /api/errors`; (c) validate offline with `cortex-core.js` in Node (works today). Not built.
2. **Backlog growth.** A long run grows the backlog and the cost of joining. `--max-backlog` bounds it but loses history. Fine for short runs.
3. **Rendering scope.** True-scale drawing only via `radius_km`; no rings, shadows or occlusion of links by bodies (a link blocked by the Sun is
   expressed by setting it `down`).
4. **Physics.** Light time uses the positions at `start_t` only (no retarded-position solution); no relativity; TDB vs UTC ignored; the bundled
   demo orbits are made-up examples, not ephemerides (see `examples/horizons.sh` for real positions).
5. **Transmissions** are single-hop; multi-hop store-and-forward is several transmissions.
6. **Tested** in desktop Chrome (and Chrome's phone / tablet emulation). Safari and real iOS devices have not been tested.
