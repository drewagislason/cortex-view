# The Cortex visualization

Copyright (c) 2026 Drew Gislason

A web page that shows a DTN-style solar-system scene: planets and moons on orbits, spacecraft on
waypoint paths, relays, links that light up or flash, and light-speed transmission pulses, with a
sim clock you can speed up, slow down, pause and step.

You drive it with **commands** (small JSON messages), from curl, a simulator, a recorded file, or
the browser console.

* **The viewer is pure static HTML / CSS / JS** (`index.html` + `web/`), no build step, no CDN, no
  server code. It holds all the scene logic.
* **The relay** is a small local HTTP server on port `9171` (`127.0.0.1` and `[::1]`) that receives
  commands, stamps them, and forwards them to browsers over Server-Sent Events (SSE).
* The **API** is specified in [`docs/cortex-view-api.md`](cortex-view-api.md).

## Running with the local relay (`file://` + `curl`)

1. Start the relay on loopback port `9171` (default `127.0.0.1:9171` and `[::1]:9171`).
2. Open `index.html` directly in Safari, Brave, or DuckDuckGo (double-click or `open index.html`).
   With no URL parameters, the page quietly connects to `http://localhost:9171`. If the relay is
   not running yet, the page shows the built-in solar system and keeps retrying in the background;
   once the relay starts, the status pill switches to **● LIVE** automatically.
3. Add and remove objects live with `curl`:

```bash
export CV=http://localhost:9171

# Add the Sun and Earth
curl -sS -X PUT "$CV/api/objects/sun" \
  -H 'Content-Type: application/json' \
  --data-binary '{"kind":"star","name":"Sun","pos":{"x":0,"y":0,"z":0}}'

curl -sS -X PUT "$CV/api/objects/earth" \
  -H 'Content-Type: application/json' \
  --data-binary '{"kind":"planet","name":"Earth","orbit":{"a":1,"period":"365.256d"}}'

# Add a spacecraft and then remove it
curl -sS -X PUT "$CV/api/objects/starship-46" \
  -H 'Content-Type: application/json' \
  --data-binary '{"kind":"craft","name":"Starship 46","pos":{"x":1.2,"y":0.3,"z":0}}'

curl -sS -X DELETE "$CV/api/objects/starship-46"
```

If the relay restarts, the viewer reconnects automatically and loads a fresh snapshot. To use a
different port or host, open `index.html?relay_port=4242` or `index.html?server=http://host:8080`.

## Folder Layout

```
index.html                viewer entry point (open directly from file:// or serve over HTTP)
docs/
  cortex-view-api.md      the API specification
  cortex-view-requirements.md
  instructions.md         this guide
web/                      viewer scripts, styles, and assets
  style.css
  cortex-core.js          scene model: objects, orbits, paths, clock, links, transmissions (no DOM)
  cortex-view.js          canvas drawing, 3D camera, mouse / touch gestures
  cortex-app.js           data sources (live / poll / replay), on-screen controls, window.cortex
  img/                    two example sprites (level-of-detail demo)
  demo/demo.ndjson        a recorded demo run for replay mode
examples/
  demo.sh                 builds a demo scene with curl against a relay
  horizons.sh             fetches real NASA/JPL Horizons positions and sends them as a path
tests/
  core.test.js            unit tests (Node 18+, no packages)
  relay-conformance.sh    checks that a relay follows the API spec (bash + curl)
```

## Try it in 30 seconds (no relay, no install)

The recorded demo plays from any static file server (Python is only used here as a one-liner file
server):

```bash
python3 -m http.server 8000
# open  http://localhost:8000/index.html?replay=web/demo/demo.ndjson
```

or just open `index.html` by double-click and use **Open replay…** (or drag `web/demo/demo.ndjson`
onto the page). The file picker works from `file://`; `?replay=URL` needs the page to be served
over http(s) because browsers do not let `file://` pages fetch files.

The demo shows Earth, Moon, Mars (with a simple and a detailed sprite that swap as you zoom),
Jupiter and Ganymede, two relays 120° ahead and behind Earth, a spacecraft, and a transmission
Earth → Relay A → Mars, because the direct Earth–Mars link is "blocked by the Sun".
**The orbits are made-up examples, not real ephemeris.**

## Three ways to feed the viewer

| Mode | URL | Needs |
|---|---|---|
| Live (default) | `index.html` (from `file://` or relay) | local relay on `http://localhost:9171` |
| Live | `index.html?server=http://host:8080` | a relay speaking `docs/cortex-view-api.md` |
| Live | `index.html?relay_port=4242` | shorthand for `?server=http://localhost:4242` |
| Replay | `index.html?replay=web/demo/demo.ndjson` or **Open replay…** | a `.ndjson` file |
| Poll | `index.html?poll=https://host/commands.ndjson&interval=5` | an append-only command file |

Plus the browser console: `cortex.send({type:'view.set', data:{tilt:55}})`. If both `?server=` and
`?relay_port=` are given, `?server=` wins; `?replay=` and `?poll=` take precedence over both.

### Uploading to IONOS (or any static host)

Upload `index.html` and `web/` to a folder on the host (sftp is fine). It uses relative paths only,
so it works from any subfolder. Then open
`https://yourdomain/folder/index.html?replay=web/demo/demo.ndjson`. On a plain static host the live
mode has no relay to talk to; use replay or poll. (The page tries `api/events` on its own origin
once at startup; on a static host that is one harmless 404 in the console.) Do not upload
`examples/` or `tests/`.

### Running the viewer from a different place than the relay

For a relay on `localhost`, `?relay_port=4242` is shorthand for `?server=http://localhost:4242`.
The port must be a whole number from 1 to 65535; otherwise the page shows an error and does not
connect. If both `?server=` and `?relay_port=` are given, `?server=` wins.

`?server=http://localhost:9171` works from any `http://` or `file://` page when the relay sends
CORS headers (`Access-Control-Allow-Origin: *`). Browser limits:

* An **https** page talking to an **http** relay is mixed content. Chrome and Firefox allow it for
  `localhost` / `127.0.0.1`, but **Chrome 142+** asks for "local network access" permission the
  first time. **Safari blocks it.**
* Dependable options: open `index.html` from `file://`, open the viewer from the relay
  (`http://localhost:9171/`), serve the viewer over http, or use replay / poll from https hosting.

## Real positions from NASA/JPL Horizons

```bash
CORTEX=http://127.0.0.1:9171 ./examples/horizons.sh 499 mars planet 2026-12-11 2027-12-11 "10 d"
```

Fetches Mars' heliocentric ecliptic vectors (AU) from `ssd.jpl.nasa.gov/api/horizons.api` and sends
them as a waypoint path; the viewer interpolates between them. (Docs:
<https://ssd-api.jpl.nasa.gov/doc/horizons.html>.)

## Historical replays: the 7 BC and 6 BC conjunctions

Three replay files in `examples/` show the planets as they were seen from Earth in 7 BC and 6 BC
(Julian calendar dates):

| File | Opens at |
|---|---|
| `examples/cortex-view-7bc-jupiter-saturn.ndjson` | 5 Dec 7 BC (1) |
| `examples/cortex-view-6bc-mars-jupiter-saturn.ndjson` | 20 Feb 6 BC (2) |
| `examples/cortex-view-7bc-6bc-conjunctions.ndjson` | Dec 7 BC (3) |

1. Jupiter and Saturn in conjunction (1&deg;03' apart).
2. Mars, Jupiter and Saturn grouped within about 6.5&deg;.
3. One timeline from Nov 7 BC to Mar 6 BC, opening at the Dec 7 BC conjunction.

Open one with **Open replay&hellip;**, drop it onto the page, or serve the folder and open
`index.html?replay=examples/cortex-view-7bc-jupiter-saturn.ndjson`. Each file contains the Sun,
Earth, Mars, Jupiter and Saturn at daily positions from NASA/JPL DE431 (heliocentric ecliptic
J2000), with lines of sight drawn from Earth to Mars, Jupiter and Saturn. The sim clock starts
paused, with the replay slider stopped at 0:00; choose a time scale (for example 10 d/s) or press
play to move through the days. The play button in the playback bar at the bottom and the Space key
pause and resume both the sim clock and the replay, so pausing stops the planets, the date and the
replay slider, and resuming continues from the same moment at the chosen time scale. In the
combined file the replay bar also jumps to the 20 Feb 6 BC grouping after 10 minutes of replay time
and to the 4 Mar 6 BC Mars&ndash;Jupiter close pass after 20 minutes (drag the replay slider, or use
a higher replay speed). Dates before 1582 are shown on the clock in the Julian calendar.

## Tests

```bash
node --test tests/core.test.js
tests/relay-conformance.sh http://127.0.0.1:9171
```

(Pass the file name to `node --test`; pointing it at the folder fails on some Node versions.)

## Using the viewer

* **Mouse / trackpad:** wheel = zoom at the cursor, drag = pan, right-drag or Alt / Shift-drag =
  rotate + tilt, click an object for its info card.
* **Touch:** drag = pan, pinch = zoom, two-finger twist = rotate.
* **Keyboard:** `+` `-` zoom, `f` fit, arrow keys pan, `Space` pause / resume.
* **Time controls** (top right): **&minus;** and **+** step the sim clock back or forward by one
  tick, and the dropdown sets the time scale. One tick is one second of playback at the current
  time scale: 1 second at 1&times; real time, 1 day at 1 d/s, 10 days at 10 d/s. Stepping works
  while paused or playing, in replay mode and in the real-time starting scene.
* **Playback bar** (bottom): one play / pause button, which pauses and resumes the sim clock (and
  the replay, in replay mode); the Space key does the same. In replay mode the bar also has
  restart, the replay slider, the replay time and the replay speed. Restart goes back to the start
  and leaves the replay paused or playing as recorded in the file; dragging the replay slider keeps
  the current paused or playing state. Outside replay mode only the play / pause button is shown.
* **View settings in a replay:** opening or re-opening a replay applies the view, camera and layer
  settings stored in the file. After that, restarting the replay, scrubbing back to the beginning,
  or playing again after the end keeps the view settings you chose (zoom, pan, tilt, rotation, Fit
  / Top / 3D, Follow and the layer toggles) and the time scale you chose (for example 10 d/s).
  Re-open the replay, or click **local sync** next to the time scale, to get the file's settings and
  time scale back.
* **Panels:** time controls (step / rate), View panel (zoom, tilt, rotate, Fit / Top / 3D, Follow),
  layer toggles (Orbits, Paths, Trails, Labels, Grid), legend, transmissions list. Commands can hide
  any of them (`ui.set`, `?hide=`) for a clean projector view.
* Local changes you make on screen stay in your browser; commands from the relay override them.

## Known limitations

* Demo orbits are illustrative; light time uses positions at the moment of sending only.
* Tested in headless Chromium and WebKit; real iOS / Android devices still need on-device checks.
* No licence has been chosen; no code from third parties is bundled.
