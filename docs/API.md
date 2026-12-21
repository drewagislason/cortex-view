# The Cortex visualization API — v0.2 (draft)

Status: **draft v0.2** for review. Changes from v0.1 are listed in [section 8](#8-changes-from-v01).
The viewer (`index.html` at the repo root, with its scripts, styles and assets in `web/`) implements everything about commands (section 4), snapshots, the static modes (6) and the JavaScript API (7);
`tests/core.test.js` checks it. The HTTP relay in section 5 is **specified, not built yet**; `tests/relay-conformance.sh` checks a relay
against this document.

Contents: [1 Overview](#1-overview) · [2 Use cases](#2-use-cases) · [3 Common rules](#3-common-rules) · [4 Command reference](#4-command-reference) ·
[5 The HTTP relay contract](#5-the-http-relay-contract) · [6 Running without a relay (static modes)](#6-running-without-a-relay-static-modes) ·
[7 The JavaScript API](#7-the-javascript-api-windowcortex) · [8 Changes from v0.1](#8-changes-from-v01)

---

## 1. Overview

The viewer is a **passive web page**. It draws whatever it is told and holds the *drawing and motion* logic: orbit propagation, waypoint
paths, the sim clock, light-speed transmission pulses, camera and on-screen controls. HTML + CSS + JavaScript only: no build step, no CDN.

Everything the outside world does is a **command**, one small JSON object:

```json
{ "type": "object.put", "data": { "id": "mars", "kind": "planet", "orbit": { "a": 1.524 } } }
```

The same command format is used everywhere:

| Where | How commands arrive |
|---|---|
| curl / simulator → relay | one HTTP request per command (`PUT /api/objects/mars` …), or a batch to `POST /api/commands` |
| relay → browsers | Server-Sent Events: one **snapshot** on connect, then one command per message, stamped with `seq` and wall time |
| relay → disk | `.ndjson` record log, one stamped command per line (full history) |
| static file → browser | `?replay=URL` (a recorded run) or `?poll=URL` (a file polled every N seconds) |
| JavaScript in the page | `cortex.send({...})` |

```
 simulator / curl ──HTTP (JSON5)──▶  relay: validates, orders, holds the authoritative state  ──SSE──▶  viewer page(s)
                                          └─ .ndjson log ───────────────────────────────────────▶  replay later, no server needed
 simulator ──sftp a file──▶ static web host ◀──poll──  viewer page
```

**What changed in spirit since v0.1:** the relay is now the **authoritative holder of the scene state**. It keeps a *snapshot* (the
current objects, links, transmissions, clock, view and UI settings), applies every accepted write to it in one total order, and can
hand that snapshot to anyone: a browser that joins late, a curl user who wants to look, a file to save. It still does **no orbit,
position or light-time math** and does not know what things look like; it only applies the same bookkeeping rules as the viewer
(field merge, validation), which is why the validation rules are written out precisely in [5.6](#56-validation-rules-for-the-relay).

**"Committed" is not "drawn".** When a write returns `202` with a `seq`, the relay has validated it, applied it to its snapshot, given it
that `seq`, and recorded it. It does **not** mean that any browser has received or drawn it. Browsers receive events asynchronously
(normally within milliseconds), a browser may be closed, and a browser that is behind catches up from the stream. To see what a browser
shows, look at the browser (or `cortex.state()` in its console).

---

## 2. Use cases

These drive the design. Each lists who acts, the flow, the endpoints, and what consistency to expect.
Where the design still has a choice to settle, the text says what this draft does; the choices are collected in [section 9](#9-open-questions-and-limits).

### 2.1 (a) One simulator driving the viewer
* **Actors:** one simulator (or a person with curl), the relay, one or more browsers.
* **Flow:** the simulator creates the scene (`PUT /api/objects/...`, links), sets the clock, then sends changes as the run proceeds
  (waypoints, link states, transmissions, flashes). Browsers show it live.
* **Endpoints:** the write endpoints of [5.3](#53-endpoints--commands); browsers use `GET /api/events`.
* **Consistency:** writes are applied in the order the relay receives them; each gets the next `seq`. The simulator can read back what the
  relay holds with `GET /api/state` at any time. Because there is one writer, ordering is simply "the order I sent them", provided the
  simulator waits for each response before sending the next request (or pipelines them on one connection, which HTTP keeps in order).
* **Errors:** invalid commands are refused with `400` and a message, so the simulator learns about typos immediately.

### 2.2 (b) Two or more clients writing at the same time
Examples: a simulator plus a person with curl; two simulators; a script plus a presenter.
* **Actors:** writers W1, W2, …, the relay, browsers.
* **Flow:** each writer sends its own requests. The relay serializes them under one lock: every accepted write is applied atomically, in
  one total order, and stamped with the next `seq`. Browsers see exactly that order.
* **Endpoints:** all write endpoints; `POST /api/commands` applies a batch atomically (all or nothing).
* **Consistency:**
  * **Field-level merge.** `PUT` updates only the fields it sends. If W1 sets `label` and W2 sets `color` on the same object, both
    survive, whatever the order. If both set the same field, the later `seq` wins.
  * **Whole-value replacement for motion.** Sending `pos`, `path` or `orbit` replaces the object's motion as a whole. Streamed waypoints
    (`pos` + `t`) append to the path.
  * **Lost updates** are possible when a writer reads, decides, and writes based on what it read. Use **`If-Match: "<seq>"`**
    ([5.8](#58-optimistic-concurrency-if-match)): the write is refused with `412` if anything was committed since the read; the writer
    re-reads and retries.
  * **Deletes versus updates:** deleting an object also removes its links and transmissions. A concurrent `PUT` of a link to that object
    fails with `400` if the delete came first, or is removed by the delete if the link came first. Both outcomes are well defined by the order.
  * The relay does not know who wrote what. An optional `X-Cortex-Client: name` header, recorded in the log to help debug
    "who changed this", is a possible addition ([9](#9-open-questions-and-limits)); it is not in this draft.
* **Ownership convention (recommended, not enforced):** let each writer own its own ids (simulator owns objects and links, presenter owns
  view/ui), so writers rarely touch the same field.

### 2.3 (c) A browser or client joining mid-run
* **Actors:** a browser opened late, or a program that wants the current state; the relay.
* **Flow, browser:** connect to `GET /api/events`. The relay sends `hello`, then one `snapshot` event with the full current state and its
  `seq`, then every later event in order, with no gap and no duplicate. The browser loads the snapshot and applies the deltas.
* **Flow, program:** `GET /api/state` returns the same snapshot plus `seq` (and `ETag: "<seq>"`). `GET /api/objects/{id}`, `/api/links/{id}`,
  `/api/transmissions/{id}`, `/api/clock`, `/api/view`, `/api/ui` return parts of it.
* **Consistency:** the snapshot and the subscription are taken together under the lock, so the joining client sees a state that is exactly
  "as of `seq`", followed by `seq+1, seq+2, …`. The clock in the snapshot is expressed as of the moment it was sent, so the joiner's sim
  time matches everyone else's. Works with **zero browsers** connected.

### 2.4 (d) Save and later restore a scene with curl
* **Actors:** a person or script with curl; the relay.
* **Flow:**
  ```bash
  curl -s localhost:8080/api/state > scene.json          # save (works with no browser open)
  ...later, maybe after a reset or a relay restart...
  curl -X PUT localhost:8080/api/state --data-binary @scene.json   # restore
  ```
* **Endpoints:** `GET /api/state`, `PUT /api/state`.
* **Effect of restore:** the snapshot replaces the whole scene. It is committed as one `scene.replace` event (recorded in the log) and
  sent to connected browsers as one `snapshot` event, so every page jumps to the restored scene at once. The sim clock is restored to the
  saved sim time and continues from there (re-anchored at the moment of the restore), with the saved rate and paused flag.
* **Consistency:** `PUT /api/state` accepts `If-Match` too, so a restore cannot silently overwrite someone else's concurrent changes.
  The saved file is plain JSON and can be edited by hand (JSON5 is accepted on upload).
* **Limits:** uploaded images (`/api/images/...`) are **not** part of the snapshot; save them separately if the scene uses them.
  After a relay restart: this draft says the relay starts empty unless it is given a snapshot file to
  load (`--load scene.json`, optional). Persisting automatically is possible but adds file handling ([9](#9-open-questions-and-limits)).
* Restore and the clock: this draft restores the saved sim time and re-anchors the clock there. The alternative, letting a running
  clock keep advancing while the scene is saved on disk (restore to where the clock *would* be now), is listed in [9](#9-open-questions-and-limits).

### 2.5 (e) Replay and poll on IONOS static hosting
* **Actors:** a recorded `.ndjson` file (from `GET /api/log` or `--record`), a static host, browsers. No relay.
* **Flow:** `index.html?replay=run.ndjson`, or the **Open replay…** button, plays a recording with a replay bar. `?poll=commands.ndjson`
  re-reads an append-only file every few seconds.
* **Snapshots in files:** a `scene.replace` line in a recording (a restore happened during the run) is replayed as a scene replacement.
  A poll file may also be a saved `GET /api/state` document: the page loads it as the whole scene each time its `seq` changes, which is a
  simple way to publish "the current state" to static hosting.
* **Consistency:** replay is deterministic from the file. Poll applies new lines in file order. Neither has a relay, so there is no
  validation feedback other than the page.

### 2.6 (f) A presenter controls camera and UI while the simulator drives the objects
* **Actors:** the simulator (objects, links, transmissions, clock), a presenter (camera, layers, which panels are visible), viewers
  (audience browsers).
* **Question:** should `view` and `ui` be **shared** (one camera for everyone) or **per browser**?
* **Proposal:**
  * **Default: shared.** `view.set` and `ui.set` are part of the relay state and go to every browser, just like objects. This makes a
    guided demo reproducible, is recorded and replayed, and is saved/restored with the scene. Local mouse/touch camera changes in a
    browser stay local until the next `view.set` arrives.
  * **Option: per browser.** Open the page with `?view=local` and/or `?ui=local`: that browser ignores shared `view.set` / `ui.set`
    commands and the view/ui part of snapshots, and uses only its own controls. An audience member can look around without disturbing
    others; a presenter can keep a private view.
  * A presenter who wants to drive everyone's camera sends `PUT /api/view` (curl or a small control page); viewers who want freedom use
    `?view=local`.
* **Consistency:** last shared `view.set` wins for all shared-mode browsers. Two alternatives are listed in [9](#9-open-questions-and-limits):
  making view/ui local by default and shared only on request, and named channels (e.g. `?channel=audience`) so one relay could serve
  independent views. Neither is in this draft.

### 2.7 (g) No browser open while the simulator runs
* **Actors:** the simulator, the relay. Browsers may open later.
* **Flow:** the simulator sends commands; the relay validates, applies and records them even if nobody is watching. Later a browser
  connects and receives the snapshot, which already reflects everything that happened. `GET /api/state` shows the current scene to curl.
* **Endpoints:** all write endpoints, `GET /api/state`, `GET /api/log`.
* **Consistency:** nothing is lost while no browser is connected, because the state lives in the relay, not in the browsers. The record log
  keeps the full history for replay. One-shot effects (`link.flash`) are not part of the state: a browser that was not connected when the
  flash happened does not see it (it is in the log, so a replay shows it).
* The clock keeps running in the relay's snapshot: the snapshot stores the clock parameters and anchor, so sim time at any later moment
  is computed from them.

### 2.8 Summary of decisions proposed
| Topic | Proposed default |
|---|---|
| Authority | relay holds the snapshot; browsers are views of it |
| Ordering | one total order, `seq` strictly increasing by 1, response only after commit |
| Conflicts | field-level merge; optional `If-Match` → `412` |
| Joining | `snapshot` event, then deltas |
| Save/restore | `GET /api/state` / `PUT /api/state` (→ `scene.replace`, broadcast as `snapshot`) |
| view/ui | shared by default; `?view=local`, `?ui=local` to opt out |
| Validation | relay validates like the viewer and returns `400`/`404`/`409` |

---

## 3. Common rules

### 3.1 Coordinates and units
* Positions are **heliocentric ecliptic, in AU**: `x` toward the vernal equinox, `y` 90° counter-clockwise from `x` (seen from ecliptic
  north), `z` toward ecliptic north. The Sun is the origin. `z` may be omitted (= 0). Each coordinate must be within ±100 000.
* Angles in **degrees**. Orbit sizes in **AU**. `radius_km` in km. `vel_kms` in km/s. `gm` in km³/s².
* 1 AU = 149 597 870.7 km; light takes **499.004784 s** to cross 1 AU.

### 3.2 Sim time
* A *sim time* is a number of **seconds since the scene epoch**, or an **ISO 8601 string** (`"2035-03-01T00:00:00Z"`; no zone = UTC;
  `"2035-03-01"` is also fine).
* The epoch defaults to **2000-01-01T12:00:00Z** (J2000) and can be changed with `clock.set {"epoch": ...}`. Set the epoch *before*
  sending ISO times that depend on it. Leap seconds are ignored (every day has 86 400 s).
* Handy: `{"epoch":"2035-03-01T00:00:00Z","t":0}` makes `t=0` the start of your run, so later times are plain seconds from the start.
* A **duration** is a number of seconds or a string such as `"90"`, `"30min"`, `"1.5h"`, `"2d"`. Units: `ms s m min h d w y`
  (`m` and `min` = minute; `y` = 365.25 days).
* A **rate** is sim seconds per wall-clock second: a number, or a string: `"100"`, `"x100"`, `"1h/s"`, `"1d/10s"` (one sim day per 10 wall
  seconds), `"1s/10min"` (slower than real time), `"realtime"`. Negative rates run time backwards; `|rate|` ≤ 1e12.

### 3.3 Ids
Object, link, transmission and image names are 1–64 characters of `A-Z a-z 0-9 _ - .` (regex `^[A-Za-z0-9_.-]{1,64}$`). They appear as the
last URL path segment.

### 3.4 Colors
`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, or a CSS color name (`"gold"`).

### 3.5 PUT is upsert-and-merge
`object.put` and `link.put` create the thing if it does not exist, otherwise **update only the fields you send**. To change a label or a
position you do not have to resend `kind`. Where allowed (`label`, `image`), `null` clears the field.

### 3.6 JSON5 request bodies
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

### 3.7 Where validation happens
* The **relay validates every command** with the same rules as the viewer ([5.6](#56-validation-rules-for-the-relay)) and refuses invalid
  ones with `400` (or `404`/`409`), so **curl sees the error**. A refused write changes nothing and does not consume a `seq`.
* The viewer validates again when a command arrives (it must, because replay and poll files have no relay). A command rejected there
  changes nothing and is listed in `cortex.errors`. With a conforming relay this only happens for replay/poll files or `cortex.send`.
* Unknown fields are rejected on purpose, so typos (`"rotaton"`) do not pass silently.
* Commands that refer to other objects (`link.put`, `transmission.start`, `orbit.central`, `orbit.ref`, `view.follow`, `view.fit`) need those
  objects to exist already: **create objects first**.

### 3.8 What the viewer does with time
Each browser runs its own sim clock from the last `clock.set`: `sim_t = t + (wall_now − wall_at_command) × rate` (frozen while paused).
Orbits and paths are evaluated at `sim_t` every frame; the simulator only sends elements or keyframes. The *wall time of a command* is the
relay's `wall_ms` stamp (corrected for clock differences using `server_wall_ms` from `hello`), so late joiners and replays see the same
clock as everybody else.

**Dates on the clock.** The clock panel shows the sim date and time in UTC, in the ISO form `2026-12-20 02:56:32 UTC`. For dates before
**1582-10-15** (when the Gregorian calendar was introduced) it uses the **Julian calendar** instead, written as
`5 Dec 7 BC 04:52:36 UTC (Julian)`, because historical dates before then are normally given in the Julian calendar. BC years use the
historical numbering, which has no year 0: astronomical year 0 is 1 BC and astronomical year -6 is 7 BC. Times themselves are unchanged:
a numeric sim time is still seconds since the epoch, and it may be negative for dates before the epoch (for example
`t = -63274201643.52` is 5 December 7 BC). ISO date strings in commands cannot be negative, so give BC dates
as numeric sim times.

---

## 4. Command reference

Each section gives the command type, the HTTP form the relay accepts (section 5), the fields and a curl example. In the HTTP forms the
body of the request is the command's `data` (for `PUT /api/objects/{id}` the relay adds `"id"` from the URL).

### 4.1 `object.put` — create or update an object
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
"image": { "url": "web/img/mars-simple.svg", "size_px": 22,
           "lod": [ { "min_zoom": 4000, "url": "web/img/mars-detail.svg", "size_px": 84 } ] }
```
`image` may also be a plain URL string. `url` may be `http(s)://…`, a `data:image/…` URI or a relative path; a path starting with `/` is
resolved against the relay when the page is connected to one with `?server=` (e.g. `/api/images/mars.png`, 5.12). `size_px` (default 32) is the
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

### 4.2 `object.delete`
`DELETE /api/objects/{id}`. Also removes links and transmissions that touch the object, and stops following it.
`curl -X DELETE localhost:8080/api/objects/craft-1`

### 4.3 `link.put` / `link.delete` — a line between two objects
`PUT /api/links/{id}` · `DELETE /api/links/{id}`

| Field | Notes |
|---|---|
| `from`, `to` | object ids; both required on create; both objects must exist; must differ |
| `state` | `idle` (faint line, default), `up` (lit), `down` (red, dashed) |
| `label` | text at the middle of the line |
| `color` | overrides the lit color |

`curl -X PUT localhost:8080/api/links/earth-relay-a -d '{"from":"earth","to":"relay-a","state":"up"}'`

### 4.4 `link.flash` — one-shot flash on a link
`POST /api/links/{id}/flash` (body optional). Visual only, nothing is stored in the scene. It plays in the browsers connected *now* (and in
a replay at its recorded moment); a browser that joins later does not replay old flashes.

| Field | Default | Notes |
|---|---|---|
| `color` | `#ffffff` | |
| `duration_ms` | 1000 | 50–60 000 |
| `style` | `flash` | `flash` = the whole link glows and fades; `pulse` = a dot runs from `from` to `to` over `duration_ms` |

`curl -X POST localhost:8080/api/links/earth-mars/flash -d '{"color":"#ff5d5d","duration_ms":1500}'`

### 4.5 `transmission.start` / `transmission.delete` — a light-speed pulse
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

### 4.6 `clock.set`, `clock.step` — sim time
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

### 4.7 `view.set` — the camera and layers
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

### 4.8 `ui.set` — show or hide on-screen controls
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

### 4.9 `reset`
`POST /api/reset[?all=true]`: removes all objects, links and transmissions and resets the clock to its defaults (t = 0, rate 1, running, epoch
J2000). With `all=true` the view and ui settings are reset too. Command form: `{"type":"reset","data":{"all":false}}`.

### 4.10 Default look
Kind colors: star `#ffd36b`, planet `#6ea8ff`, moon `#c9ced8`, dwarf `#d9b38c`, asteroid `#b8a48a`, comet `#9be7ff`, craft `#7dff9b`, relay `#ffb23e`.
Crafts are drawn pointing along their motion; comets get a tail pointing away from the Sun. Link colors: up `#53e0ff`, idle faint grey, down `#ff5d5d` dashed.

---

## 5. The HTTP relay contract

This section is the spec for the relay (to be written in Rust). The relay: **receives, parses JSON5, validates, applies to its snapshot in
a total order, stamps, forwards, logs, serves files.** It must not compute positions, orbits or light times, and does not draw anything.

### 5.1 Process
* One binary; plain HTTP is enough. Suggested default listen `127.0.0.1:8080`; `--listen ADDR` (or env `CORTEX_LISTEN`).
* `--record FILE`: append every committed event to FILE (5.10).
* `--web DIR`: directory with the viewer (the repo root, which holds `index.html` and the `web/` folder), served at `/` (5.13). Default `.` if it contains `index.html`.
* `--load FILE` (optional): start from a saved `GET /api/state` document instead of an empty scene.
* Optional: `--images-dir DIR` (persist uploaded images, 5.12), `--cors-origin ORIGIN` (default `*`).
* One log line per non-GET request on stderr is plenty.

### 5.2 The state, the snapshot and seq
The relay holds one **scene state**: objects, links, transmissions, clock, view, ui. It changes only through committed writes.

* `seq` starts at **0** (empty scene, or the loaded snapshot) and increases by **1** for every committed event. A batch of N commands
  consumes N numbers. Refused writes consume none. `seq` never goes backwards, including across `reset` and `PUT /api/state`.
* Every state-changing request is handled **under one lock**: check `If-Match`, validate, apply, increment `seq`, stamp, append to the log,
  queue for SSE clients. Only then is the HTTP response sent. Two concurrent requests are therefore applied one after the other, never
  interleaved, and the responses carry the `seq` of their own commit.
* The **snapshot** is the state written in canonical form ([5.7](#57-snapshot-format)). It is *derived*: the relay may keep the state in any
  internal form, as long as the snapshot it outputs is equivalent to what the viewer's `Scene.snapshot()` produces after the same commands.
  (The viewer's `web/cortex-core.js` is the reference implementation of the merge rules and can be run in Node to compare.)
* The relay does not keep a backlog of events for clients; new SSE clients get the snapshot (5.9). The record log keeps everything.

### 5.3 Endpoints → commands

| HTTP request | Command | `data` |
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
| `POST /api/commands` | *(as given)* | one command `{"type":…,"data":…}` **or an array**; committed in array order, all or none |
| `PUT /api/state` | `scene.replace` | a snapshot document (5.7) |

Reads: `GET /api/state`, `GET /api/objects[/{id}]`, `GET /api/links[/{id}]`, `GET /api/transmissions[/{id}]`, `GET /api/clock`, `GET /api/view`,
`GET /api/ui`, `GET /api/events`, `GET /api/log`, `GET /api` (5.7, 5.9, 5.10).

`data` is otherwise kept **as sent** (after JSON5 → JSON): the relay does not rewrite values in the event, even where it stores a
normalized form in the snapshot. Example: `{"rate":"1h/s"}` is logged and forwarded as the string; the snapshot shows `rate: 3600`.
When the URL has an id and the body also has `"id"`, they must be equal (else 400).

### 5.4 Request handling
* **Bodies are JSON5** ([3.6](#36-json5-request-bodies)). Parse with a real JSON5 parser (Rust: the `json5` crate) into a generic value, check
  it is an object, and write it back as strict JSON. Non-finite numbers (`NaN`, `Infinity`) ⇒ 400.
* Any `Content-Type` is accepted (curl's default must work). Body limit 1 MB for commands, 16 MB for `PUT /api/state` (413 beyond).
* `PUT`/`POST` with a required body and an empty body ⇒ 400. (`flash`, `pause`, `resume`, `reset`, `DELETE` take no required body.)
* **Success:** `202 Accepted` (`200 OK` for `PUT /api/state`), `Content-Type: application/json`, and header **`ETag: "<seq>"`**:
  * one command: `{"ok":true,"seq":18,"type":"object.put","id":"mars"}` (`id` only when the data has one)
  * batch: `{"ok":true,"accepted":2,"seqs":[19,20],"seq":20}`
  * restore: `{"ok":true,"seq":21,"type":"scene.replace"}`
* **Errors:** strict JSON `{"error":{"code":"…","message":"human readable","field":"…"}}` (`field` omitted if not applicable):

  | Status | `code` | When |
  |---|---|---|
  | 400 | `invalid_body` | not JSON5, not an object, empty, not UTF-8, non-finite number |
  | 400 | `invalid_id` | id does not match `^[A-Za-z0-9_.-]{1,64}$` |
  | 400 | `invalid_field` | any validation failure of 5.6 (unknown field, bad value, unknown referenced object …) ; body `id` ≠ URL id |
  | 400 | `invalid_command` | batch item without a string `type`; `data` not an object |
  | 400 | `unknown_type` | unknown command type |
  | 404 | `not_found` | deleting an object/link/transmission that does not exist; GET of an unknown id; unknown endpoint |
  | 409 | `already_exists` | `transmission.start` with an id that already exists |
  | 412 | `precondition_failed` | `If-Match` did not match (5.8) |
  | 405 | `method_not_allowed` | known path, wrong method |
  | 413 | `too_large` | body too big |
  | 400 / 415 | `invalid_name` / `unsupported_media_type` | bad image name / type (5.12) |

  The `message` should say what is wrong and, for unknown fields, list the allowed ones (the viewer's messages do this).

### 5.5 Merge semantics (must match the viewer)
For each command, the effect on the state:

| Command | Effect on the state |
|---|---|
| `object.put` | create if new (needs `kind` and one motion); otherwise **overwrite only the fields present**. `label: null` / `image: null` clear. Motion: `pos` alone ⇒ static position; `path` ⇒ that path; `orbit` ⇒ that orbit (each replaces the previous motion); `pos` + `t` ⇒ append/replace a timestamped waypoint (if the object was not on a path, it becomes a cubic path with this one point). Keep at most the last 20 000 waypoints |
| `object.delete` | remove the object, every link and transmission that touches it; if `view.follow` was this object, `follow` becomes null |
| `link.put` | create (needs `from`, `to`) or overwrite the fields present |
| `link.delete` | remove the link |
| `link.flash` | **no state change** (one-shot visual); still gets a `seq`, is logged and forwarded |
| `transmission.start` | add; `start_t` defaults to the sim time at commit; **`duration_s` is stored only if given**; if absent the viewer computes the light time itself (the relay does no light-time math). Keep the 1000 most recent |
| `transmission.delete` | remove |
| `clock.set` | overwrite the fields present; `t` omitted ⇒ keep the current sim time; store `t` together with the commit's `wall_ms` as anchor |
| `clock.step` | move the clock by `dt` |
| `view.set` | overwrite the fields present; `fit` is one-shot and **not stored** (the relay cannot compute it); `center` clears `follow`; `follow` (non-null) replaces `center` |
| `ui.set` | `all` first (sets every group), then the named groups |
| `reset` | clear objects, links, transmissions; clock to defaults (t 0, rate 1, running, epoch J2000) anchored at the commit; with `all:true` also view and ui to defaults |
| `scene.replace` | replace everything with the given snapshot; the clock is re-anchored at the commit ([5.7](#57-snapshot-format)) |

Note on the transmission limit and waypoint limit: they only matter for very long runs; apply them the same way as the viewer.

### 5.6 Validation rules for the relay
Apply these in order; the first failure is the error. "number" means a finite JSON number. These are exactly the checks in
`web/cortex-core.js`; when in doubt, compare with it.

**General**
* Unknown field in any object ⇒ 400, message lists the allowed fields.
* id: `^[A-Za-z0-9_.-]{1,64}$`.
* color: string matching `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` or `[A-Za-z]{3,24}` (a CSS color name).
* text: string; `name` ≤ 128 chars, `label` ≤ 256.
* vector (`pos`, `center`, `vel_kms`): object with keys `x`, `y`, optional `z` (default 0); each a number within ±100 000.
* sim time (`t`, `start_t`, `epoch` inside orbit, waypoint `t`): number (seconds since the scene epoch) or ISO 8601 string
  `YYYY-MM-DD[(T| )hh:mm[:ss[.fff]]][Z|±hh:mm]` (no zone = UTC; validate month/day ranges and reject e.g. Feb 30). A string is converted
  with the *current* scene epoch.
* duration (`dt`, `period`, `trail`): number of seconds, or string: optional sign, optional number (default 1), optional space, unit.
  Units (case-insensitive): `ms`; `s sec secs second seconds` or none; `m min mins minute minutes`; `h hr hrs hour hours`; `d day days`;
  `w wk week weeks`; `y yr yrs year years` (= 365.25 d).
* rate: number, or string: `realtime`/`real` (= 1); `N`, `xN`, `Nx`; or `<duration>/<duration>` = sim duration per wall duration
  (e.g. `1h/s`, `1d/10s`, `1s/10min`). |rate| ≤ 1e12.
* boolean fields must be JSON `true`/`false`.

**`object.put`** — allowed: `id kind name label label_visible color radius_hint radius_km image trail show_path pos t path orbit`.
* new object: `kind` required, and one of `pos`, `path`, `orbit`; at most 2000 objects.
* `kind` ∈ `star planet moon dwarf asteroid comet craft relay`.
* `label` may be null. `radius_hint` 0.5–200. `radius_km` > 0.
* `trail`: true, false, null, or duration ≥ 0.
* `show_path`: true, false, `"auto"`, `"on"`, `"off"`.
* `image`: URL string, or object `{url, size_px?, lod?}`; `lod` array of `{min_zoom, url, size_px?}`; `size_px` 1–4096; `min_zoom` 0–1e12;
  url: `http(s)://…`, `data:image/…`, or a relative path (no other scheme). `image` may be null.
* at most one of `pos`, `path`, `orbit`; `t` only together with `pos`.
* `path`: array of waypoints, or `{interp?, points}`; `interp` ∈ `cubic linear`; 1–20 000 points; each point `{t, pos, vel_kms?}`;
  times unique.
* `orbit`:
  * with `ref`: only `phase_deg` may accompany it; `ref` ≠ itself, must exist, must have an explicit orbit (not itself a `ref`);
    `phase_deg` −3600…3600 (default 0).
  * without `ref`: `phase_deg` not allowed; `a` required, 1e-9…1e5; `e` 0…0.99999; `i` −360…360; `raan`, `argp` −3600…3600;
    `m0` −3.6e6…3.6e6; `central` (if given and not null) ≠ itself and must exist; `period` and `gm` not both; `gm` > 0;
    if `central` is given and neither `period` nor `gm` ⇒ error; the resulting period must be > 0.

**`object.delete`, `link.delete`, `transmission.delete`** — allowed: `id`. Not existing ⇒ 404 `not_found`.

**`link.put`** — allowed: `id from to state label color`. New link needs `from` and `to`; both objects must exist; must differ;
`state` ∈ `idle up down`; at most 10 000 links.

**`link.flash`** — allowed: `id color duration_ms style`. Link must exist (else 404). `duration_ms` 50–60 000; `style` ∈ `flash pulse`.

**`transmission.start`** — allowed: `id from to start_t duration_s bytes label color`. `from` and `to` are required, must exist and differ
(a missing `from`/`to` is reported as unknown object). Existing id ⇒ 409 `already_exists`. `duration_s` 0…1e12. `bytes` non-negative integer.

**`clock.set`** — allowed: `t rate paused epoch`; at least one. `epoch` must be ISO 8601. **`clock.step`** — allowed: `dt`, required.

**`view.set`** — allowed: `zoom tilt rotation center follow orbits paths trails labels grid fit`. `zoom` 0.01…1e10; `tilt` −90…90;
`rotation` −36000…36000; `follow` null or an existing object id; `center` and non-null `follow` not together; layer flags boolean;
`fit` true, false, or an array of existing object ids.

**`ui.set`** — allowed: `all` and `status clock time view layers legend transmissions info replay gestures`; all boolean.

**`reset`** — allowed: `all`, boolean.

**Unknown type** ⇒ 400 `unknown_type`.

**Batch (`POST /api/commands`)**: validate and apply in order on a working copy; if any command fails, nothing is committed and the error
names the index: `"command 1: …"`. `scene.replace` inside a batch is allowed.

**Snapshot (`PUT /api/state`)**: see 5.7; any invalid part ⇒ 400 and the state is unchanged.

### 5.7 Snapshot format
`GET /api/state` returns (and `PUT /api/state` accepts) this document:

```json
{
  "api_version": "0.2",
  "seq": 42,
  "wall": "2026-12-11T18:00:00.000Z",
  "wall_ms": 1797012000000,
  "state": {
    "clock":   { "t": 812.4, "rate": 100, "paused": false, "epoch": "2035-03-01T00:00:00Z", "anchor_wall_ms": 1797012000000 },
    "objects": [ { "id": "earth", "kind": "planet", "name": "Earth", "label": null, "label_visible": true, "color": null,
                   "radius_hint": null, "radius_km": 6371, "image": null, "trail": 1728000, "show_path": "auto",
                   "orbit": { "a": 1, "e": 0, "i": 0, "raan": 0, "argp": 0, "m0": 0, "epoch": 0, "period": 31558118.4 } } ],
    "links":   [ { "id": "earth-mars", "from": "earth", "to": "mars", "state": "down", "label": "blocked by the Sun", "color": null } ],
    "transmissions": [ { "id": "tx-hop1", "from": "earth", "to": "relay-a", "start_t": 300, "duration_s": 864.3, "bytes": 2400000,
                         "label": "bundle 42", "color": null } ],
    "view":    { "zoom": null, "tilt": 0, "rotation": 0, "center": {"x":0,"y":0,"z":0}, "follow": null,
                 "orbits": true, "paths": true, "trails": true, "labels": true, "grid": true },
    "ui":      { "status": true, "clock": true, "time": true, "view": true, "layers": true, "legend": true,
                 "transmissions": true, "info": true, "replay": true, "gestures": true }
  }
}
```

Canonical values in a snapshot:
* **Clock:** `t` is the sim time **at `wall_ms` of the response** (the relay advances it from its anchor unless paused), and
  `anchor_wall_ms` = that `wall_ms`. So a reader can compute the sim time later: `t + (now − anchor_wall_ms)/1000 × rate`.
* **Objects:** all fields are present; unset optional fields are `null`; `name` defaults to the id; `trail` is `true` (automatic), `false`
  (none) or a number of seconds; `show_path` is `"auto" | "on" | "off"`. Exactly one motion key: `pos`, `path`
  (`{interp, points:[{t, pos, vel_kms?}]}`, times in sim seconds) or `orbit`. An orbit is stored normalized: `epoch` in sim seconds,
  `period` in seconds (computed from `gm` if that was given), plus `central` if any; a `ref` orbit stays `{ref, phase_deg}`.
* **Transmissions:** `duration_s` is present only if the writer gave it.
* **View:** `zoom: null` means "not set" (the page auto-fits).
* Order of arrays is creation order (not significant).

Accepted on `PUT /api/state`: the document above, its `state` object alone, or a hand-written subset. Rules:
* The body may be JSON5. Top-level keys allowed: `clock objects links transmissions view ui` (plus `seq wall wall_ms api_version`, ignored).
* Missing sections become **defaults** (empty lists, default clock/view/ui): a restore replaces, it does not merge.
* `null` values in records mean "unset" and are ignored; objects may use any form allowed in `object.put` (ISO times, duration strings,
  `gm`), and may appear in any order (moons before their planet is fine).
* On restore the clock is **re-anchored at the commit**: sim time starts again at the snapshot's `t` (the saved sim time), with the saved
  `rate`, `paused` and `epoch`. The saved `anchor_wall_ms` is ignored.
* The relay stores the restored state and writes a `scene.replace` record whose `data.state` is the resulting canonical snapshot.

Reads of parts: `GET /api/objects` → `{"seq":N,"objects":[…]}`; `GET /api/objects/{id}` → `{"seq":N,"object":{…}}` (404 if unknown);
same for `links` (`"link"`) and `transmissions` (`"transmission"`); `GET /api/clock|view|ui` → `{"seq":N,"clock":{…}}` etc. All carry `ETag`.
`GET /api/state` with `If-None-Match: "<seq>"` may return `304 Not Modified` (optional).

```bash
curl -s localhost:8080/api/state > scene.json
curl -s localhost:8080/api/objects/earth
curl -X PUT localhost:8080/api/state --data-binary @scene.json
curl -X PUT localhost:8080/api/state -d "{objects:[{id:'sun', kind:'star', pos:{x:0,y:0}}]}"   # hand-written, JSON5
```

### 5.8 Optimistic concurrency: If-Match
Any write (`PUT`, `POST`, `DELETE` under `/api`, including batches and `PUT /api/state`) may carry `If-Match`:

* `If-Match: "<seq>"` (quotes optional; a comma list succeeds if any item matches; `W/` prefix ignored): if `<seq>` equals the current `seq`,
  proceed; otherwise **`412 Precondition Failed`**, nothing changes, and the response carries the current `ETag`.
* `If-Match: *` always proceeds.
* Without `If-Match`, writes proceed unconditionally.

Pattern for a safe read-modify-write:
```bash
curl -si localhost:8080/api/state | tee /tmp/h | grep -i '^etag'      # ETag: "42"
curl -X PUT localhost:8080/api/objects/earth -H 'If-Match: "42"' -d '{label:"Earth"}'
# HTTP 412 means someone wrote in between: read again, decide again, retry.
```

**Why 412 and not 409:** RFC 9110 defines `412 Precondition Failed` as the response when a precondition in `If-Match` is not met, and
`If-Match` exists exactly for this "update only if unchanged" use. `409 Conflict` is for conflicts that are inherent to the request (for
example creating something that already exists), and clients and caches treat the two differently. Using 412 lets standard HTTP clients
recognize the case. (Our own 409 is used for a duplicate transmission id.)

### 5.9 Server-Sent Events: `GET /api/events`
Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`, plus CORS (5.14).

```
event: hello
data: {"api_version":"0.2","server_wall_ms":1797012000000,"seq":42}

id: 42
event: snapshot
data: {"seq":42,"wall":"…","wall_ms":…,"state":{…}}

id: 43
event: event
data: {"seq":43,"wall":"…","wall_ms":…,"type":"object.put","data":{…}}

: keepalive
```

1. `hello` first: `api_version` `"0.2"`, `server_wall_ms` (lets browsers correct clock differences), `seq` = current seq. No `backlog` field.
2. Then one **`snapshot`** event: `{seq, wall, wall_ms, state}` with the canonical snapshot as of `seq`; its clock is expressed at its `wall_ms`.
3. Then live events, each `event: event` with the envelope `{seq, wall, wall_ms, type, data}` on one `data:` line, **except** a committed
   `scene.replace`, which is sent as an `event: snapshot` with `{seq, wall, wall_ms, state}` (the state after the restore).
4. Register the client and take the snapshot under the same lock, so the first live event is exactly `seq + 1`: no gap, no duplicate.
   Events are delivered in `seq` order.
5. `: keepalive` comment every 15 s. `Last-Event-ID` is ignored: every (re)connect gets a fresh snapshot.
6. Slow clients may be disconnected; they reconnect and get a new snapshot.

The viewer checks the order: an event with `seq` ≤ the last one applied is ignored as stale/duplicate; a gap (`seq` > last + 1) makes it
reconnect to get a fresh snapshot. Events without `seq` are applied as they come.

The **event envelope** in the log and stream is `{"seq":18,"wall":"2026-12-11T15:41:58.123Z","wall_ms":1797003718123,"type":"object.put","data":{…}}`:
`wall_ms` is the relay's Unix time in ms at commit, `wall` the same as ISO 8601 UTC with milliseconds; `data` is always an object. Compact
strict JSON, one line.

### 5.10 The `.ndjson` record log
`--record FILE` appends every committed event, flushed after each line. `GET /api/log` returns the whole history since relay start in the
same format (`Content-Type: application/x-ndjson`), so `curl localhost:8080/api/log > run.ndjson` saves a session for replay. One event per
line: the envelope above. A restore is recorded as `{"seq":…, "type":"scene.replace", "data":{"state":{…}}}`. Refused writes are not
recorded. Unlike v0.1 there is no automatic `reset` record at startup (seq starts at 0 with an empty scene). The log is never compacted.

### 5.11 Recorded `scene.replace` in replay and poll
The viewer treats `{"type":"scene.replace","data":{"state":{…}}}` (or `"type":"snapshot"`) as "replace the scene with this snapshot".

### 5.12 Images (uploaded sprites)
Optional convenience so sprites can be uploaded with curl. Not forwarded as commands and not part of the snapshot.

| Request | Result |
|---|---|
| `POST /api/images?name=mars.png` (raw bytes) | store; `201` `{"name":"mars.png","url":"/api/images/mars.png","bytes":123,"content_type":"image/png"}` (replacing ⇒ `200`) |
| `POST /api/images` without `?name=` | name generated from the Content-Type (`img-1.png`) |
| `PUT /api/images/{name}` | same, name from the path |
| `GET /api/images/{name}` | the bytes; `Content-Type` from the extension; `X-Content-Type-Options: nosniff`; `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'`; `Cache-Control: no-cache` |
| `GET /api/images` | `{"images":[{"name","url","bytes","content_type"}]}` |
| `DELETE /api/images/{name}` | `{"deleted":"{name}"}` |

Names follow the id rule and end in `.png .jpg .jpeg .gif .webp .svg`. Limits: 16 MB per image, 128 MB total. For replays meant for static
hosting use relative paths (`web/img/mars.png`, relative to `index.html`) instead of `/api/images/...`.

### 5.13 Static files and info
* `GET /` and any other non-`/api` path: files from `--web DIR`, correct `Content-Type` by extension, `..` refused, `Cache-Control: no-cache`;
  otherwise a 404 JSON error.
* `GET /api` → `{"name":"cortex-relay","api_version":"0.2","seq":42,"clients":2,"record":"run.ndjson"}` (`record` is `null` when off).

### 5.14 CORS
* Every response, including errors and the SSE stream, carries `Access-Control-Allow-Origin: <--cors-origin, default *>` and
  `Access-Control-Expose-Headers: ETag` (so browser scripts can read the ETag).
* `OPTIONS` on any path ⇒ `204`, `Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS`,
  `Access-Control-Allow-Headers: Content-Type, If-Match, If-None-Match`, `Access-Control-Max-Age: 86400`, and, if the request carries
  `Access-Control-Request-Private-Network: true`, also `Access-Control-Allow-Private-Network: true`.
* No cookies or credentials are used.

### 5.15 What "committed" means
A successful response means the command is validated, applied to the relay's snapshot, numbered, logged and queued for connected SSE
clients. It does not mean any browser has drawn it, and it says nothing about browsers that are closed or disconnected.

### 5.16 Conformance
`tests/relay-conformance.sh http://127.0.0.1:8080` runs about 100 checks of section 5 with bash + curl: JSON5 bodies, syntax and semantic
errors, state reads, ETag, `If-Match` (including 412), atomic batches, SSE hello + snapshot + live ordering, CORS, the log, restore, images.
Run it against a fresh relay; it should pass completely.

---

## 6. Running without a relay (static modes)

### 6.0 The starting scene (no API input)
When the page is opened without a data source (no `?replay=`, `?poll=` or `?server=`, or a static host with no relay), it shows a
built-in starting scene:

* The sim clock starts at the **current real UTC time** and runs at real time (1×). The epoch stays J2000, so numeric sim times are
  seconds since 2000-01-01T12:00:00Z.
* The scene contains the **Sun, Earth, Moon, Mars, Ceres, Jupiter and Ganymede**, placed for that date with published approximate
  orbital elements: Earth (Earth/Moon barycenter), Mars and Jupiter from JPL "Approximate Positions of the Planets"
  (<https://ssd.jpl.nasa.gov/planets/approx_pos.html>), Ceres from the JPL Small-Body Database, and the Moon and Ganymede from JPL
  "Planetary Satellite Mean Elements" (<https://ssd.jpl.nasa.gov/sats/elem/>). Jupiter is included because Ganymede orbits it.
  Positions are approximate: on 2026-12-14 the angular difference from JPL Horizons was below 0.03 degrees for Earth, Mars, Jupiter and
  Ceres, about 2 degrees for the Moon (seen from Earth) and about 0.3 degrees for Ganymede (seen from Jupiter). The Moon uses fixed mean
  elements, so its error grows slowly with time (about 6 degrees by mid-2030).
* The Moon's and Ganymede's orbits are tiny at solar-system scale; follow Earth or Jupiter (View panel, Follow) and zoom in to see them.

The starting scene exists only in the browser. It is **replaced by the first data that arrives**:

| Input | Effect on the starting scene |
|---|---|
| `?replay=URL`, **Open replay…**, drag and drop | the replay starts from an empty scene and applies the file |
| `?poll=URL` | polling starts from an empty scene |
| `?server=URL`, or the page served by a relay | replaced by the relay's snapshot (the relay starts empty unless `--load` is given) |
| `POST /api/reset` | empty scene, clock back to t = 0 at J2000 |
| `PUT /api/state` | replaced by the uploaded snapshot; `{"objects":[]}` gives an empty scene |

A relay never adds the starting scene itself: a browser connected to a relay shows exactly the relay's state.


The viewer is plain static files with relative paths: upload `index.html` and the `web/` folder to any static host, in any subfolder (for example IONOS by sftp),
and open `index.html`. On GitHub Pages, serving the repo root puts the viewer at the site's root URL. The data source is chosen by the URL:

| URL | Mode | What happens |
|---|---|---|
| `index.html?replay=URL` | **Replay** | fetches an `.ndjson` file and plays it, with a replay bar (play / pause, scrub, speed ×0.25 – ×16) |
| `index.html`, then **Open replay…** or drag a file onto the page | **Replay (local file)** | same, from a file on your computer; works from `file://` too |
| `index.html?poll=URL&interval=5` | **Poll** | every `interval` seconds (default 5, minimum 0.5) fetch URL and apply the commands not seen before |
| `index.html?server=http://host:8080` | **Live relay** | SSE client for a relay (5.9) |
| `index.html?relay_port=4242` | **Live relay** | shorthand for `?server=http://localhost:4242`: SSE client for a relay on `localhost` port 4242 (1–65535) |
| `index.html` served by the relay | **Live relay** | tries `api/events` on its own origin automatically |

Also: `?hide=time,legend` / `?hide=all` start with those UI groups hidden. With no data source the page just waits (the failed same-origin
`api/events` probe on a static host shows as one 404 in the console; harmless).

### 6.1 Replay files
NDJSON, one event per line: the relay's stamped envelope (5.9) or hand-written commands. `type` and `data` are required; `wall_ms` or `wall`
(optional) give the timing: events replay with their recorded wall-clock spacing, so rate changes, pulses and camera moves happen when they
originally did; an event without a timestamp inherits the previous one's. A JSON array of commands, or `{"commands":[…]}`, also works. Blank
lines and lines starting with `#` or `//` are ignored. The sim clock follows the recorded `clock.set` commands, so the replay-bar speed scales the
whole timeline including sim time. After the last event the replay keeps running for 20 s so transmissions can finish. A sample is `web/demo/demo.ndjson`. A `scene.replace` line (a restore during the recorded run) replaces the scene.

### 6.2 Poll files
`?poll=https://example.com/cortex/commands.ndjson`. The file is **append-only NDJSON** (or a JSON array / `{"commands":[…]}`). The page
remembers how many commands it has applied and applies only the new ones each time. If the file gets *shorter* or its first command changes,
the page assumes a new run: it clears the scene and applies the file from the start. A half-written last line is ignored until complete.
A poll file may also be a saved `GET /api/state` document (a single JSON object with `state`); the page loads it as the whole scene whenever its `seq` changes.
Commands without `wall_ms` take effect when the page picks them up (so a clock `t` is anchored at that poll; add `wall_ms` if you need exact
timing). A simulator can therefore drive the viewer just by appending lines and uploading the file (sftp), with no server at all. If the file is on a
different origin than the page, that host must send CORS headers. Latency = poll interval.

### 6.3 Live relay from a static page
`?relay_port=4242` is shorthand for `?server=http://localhost:4242`: it connects to a relay on `localhost` at that port. The port must be a whole number from 1 to 65535; otherwise the page shows an error and does not connect. If both `?server=` and `?relay_port=` are given, `?server=` wins. As with `?server=`, `?replay=` and `?poll=` take precedence over `?relay_port=` when given.

`?server=http://localhost:8080` works from any page origin **if the relay sends CORS headers (5.14)**. Browser limits (from vendor documentation;
**not tested here on every browser**):

* A page loaded over **https** that talks to an **http** relay is "mixed content". Chrome and Firefox treat `http://localhost` and
  `http://127.0.0.1` as potentially trustworthy and allow it, but **Chrome 142 and later** also show a *Local Network Access* permission prompt
  the first time an https page contacts a local address. **Safari blocks https → http mixed content, including to `localhost`.**
  (<https://developer.chrome.com/blog/local-network-access>)
* So for a **local** relay the dependable setups are: open the viewer **from the relay itself** (`http://localhost:8080/`), or serve the viewer
  over plain `http` too, or put the relay behind https. An https static host (IONOS) can always use **replay** and **poll** modes.
* A `file://` page can usually open an http relay (Chrome, Firefox; Safari may refuse); the replay file picker needs no network at all.

### 6.4 Driving the hosted page from a program on a Mac
A simulator running on a Mac can drive the page hosted on GitHub Pages:

1. Run the relay on the Mac, listening on localhost, for example port 8080. The relay serves the viewer itself too.
2. Open `https://drewagislason.github.io/cortex-view/?server=http://localhost:8080` in the browser on the same Mac.
3. The simulator sends commands to the relay with curl or any HTTP client, for example `curl -X PUT localhost:8080/api/clock -d '{rate:"1d/s"}'`.

The relay must send the CORS headers of 5.14 (including on the SSE stream), which the relay contract requires.

**What the API offers a simulator**
* **Speed up / slow down:** `PUT /api/clock {"rate": "1d/s"}` (or a number, sim seconds per wall second).
* **Run in reverse:** a negative rate, `{"rate": -3600}` or `{"rate": "-1h/s"}`. Orbits, paths and the clock run backwards.
* **Jump to a time:** `PUT /api/clock {"t": "2020-01-01T00:00:00Z"}` (ISO date, or seconds since the epoch) jumps backwards or forwards;
  the rate and paused flag stay as they are unless given too. `POST /api/clock/step {"dt": "-30d"}` moves by a fixed amount.
* **Push positions from outside** instead of self-propagated orbits: `PUT /api/objects/{id}` with `"pos"` replaces the object's motion.
  `"pos"` alone sets a fixed position; `"pos"` with `"t"` adds a timestamped waypoint, and the viewer interpolates between waypoints
  (4.1). Sending `"orbit"` again returns the object to self-propagation. A batch (`POST /api/commands`) updates many objects at one seq.

**Browser notes (https page to http://localhost relay)**
* **Chrome:** tested with headless Chrome 156 on Linux: the https page connected to the http://localhost relay and showed the live scene,
  with both `localhost` and `127.0.0.1`. Chrome 142 and later can ask the user for *Local Network Access* permission the first time an
  https site contacts a local address (<https://developer.chrome.com/blog/local-network-access>); allow it if asked. A permission
  prompt cannot appear in a headless run, so check this once in desktop Chrome.
* **Firefox:** allows mixed content from loopback addresses such as `http://127.0.0.1` and `http://localhost`
  (<https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content>). Not tested here.
* **Safari:** has blocked requests from https pages to `http://localhost` / `http://127.0.0.1` as mixed content
  (<https://bugs.webkit.org/show_bug.cgi?id=279249>). Not tested here; assume it does not work.
* **If the connection is blocked:** open the viewer from the relay instead, `http://localhost:8080/`, which is same-origin and needs no
  permission. Or open the local `index.html` file in the browser with `?server=http://localhost:8080` (tested in headless Chrome).

---

## 7. The JavaScript API (`window.cortex`)

The same commands, inside the page. Works in every mode. Commands sent with `cortex.send` apply **in this browser only** (they are not sent to
the relay or to other viewers).

| Call | Does |
|---|---|
| `cortex.send(cmd \| [cmd, …])` | apply now; returns `{ok:true}` or `{ok:false, error:{code,message,field}}` (array in ⇒ array out) |
| `cortex.apply(cmd, wallMs)` | apply as if it arrived at that wall time (ms) |
| `cortex.state()` | snapshot `{clock, objects[], links[], transmissions[], view, ui}` |
| `cortex.snapshot()` | canonical snapshot of this browser's scene (same shape as `state` in `GET /api/state`) |
| `cortex.loadSnapshot(doc)` | replace this browser's scene with a snapshot; returns `{ok}` or `{ok:false,error}` |
| `cortex.seq()` | `seq` of the last live event/snapshot applied (null if none) |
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


---

## 8. Changes from v0.1
* New **Use cases** section (2).
* The relay is the **authoritative state holder**: snapshot, `GET /api/state`, `PUT /api/state` (restore, broadcast as a `snapshot` event,
  recorded as `scene.replace`), read endpoints for objects, links, transmissions, clock, view, ui.
* Writes are validated by the relay (same rules as the viewer) and refused with `400`/`404`/`409`, so curl sees errors. Batches are atomic.
* Every write is committed in a total order under one lock; the response comes after commit with `seq` and `ETag`. Optional `If-Match`
  gives `412` on conflict.
* SSE: new clients get `hello` + one `snapshot` instead of the full backlog. `seq` starts at 0; no startup `reset` record.
* Viewer: understands snapshots and `scene.replace`, checks `seq` order, supports `?view=local` / `?ui=local`, and replays recordings that
  contain restores. Link labels avoid object labels (the "blocked by the Sun" / Sun overlap in top-down view).
* `reset` `all` must be boolean (it was previously treated as true only if exactly `true`).

## 9. Open questions and limits
1. Choices still to settle (see section 2): an optional client-name header recorded in the log; whether a relay restart loses the scene;
   restore clock behavior; whether view/ui are shared or local by default; named channels.
2. **Validation duplicated.** The relay re-implements the viewer's checks (5.6). Keeping them identical needs the conformance script plus
   comparison with `cortex-core.js`. Alternative: embed a JS engine in the relay, which is heavier.
3. Demo orbits are illustrative; light time uses the positions at the moment of sending only.
4. Developed and exercised in desktop Chrome, including phone/tablet emulation. Not tested in Safari or on real mobile devices.
5. The snapshot does not include one-shot flashes or uploaded images.
