# The Cortex visualization (prototype, API v0.1)

A web page that shows a DTN-style solar-system scene: planets and moons on orbits, spacecraft on
waypoint paths, relays, links that light up or flash, and light-speed transmission pulses, with a
sim clock you can speed up, slow down, pause and step.

You drive it with **commands** (small JSON messages), from curl, a simulator, a recorded file, or the browser console.

* **The viewer is pure static HTML / CSS / JS** (`web/`), no build step, no CDN, no server code. It holds all the scene logic.
* **The relay** (optional, not included yet) is a thin HTTP server that receives commands, stamps them and forwards them to browsers.
* The **API** can be found in `docs/cortex-view-API.md`

## Folder Layout

```
README.md                 this file
docs/
  cortex-view-api.md      the specification (start here)
web/                      the viewer: upload this folder as it is
  index.html style.css
  cortex-core.js          scene model: objects, orbits, paths, clock, links, transmissions (no DOM; also runs in Node)
  cortex-view.js          canvas drawing, 3D camera, mouse / touch gestures
  cortex-app.js           data sources (live / poll / replay), on-screen controls, window.cortex
  img/                    two example sprites (level-of-detail demo)
  demo/demo.ndjson        a recorded demo run for replay mode
examples/
  demo.sh                 builds a demo scene with curl against a relay
  horizons.sh             fetches real NASA/JPL Horizons positions and sends them as a path
tests/
  core.test.js            unit tests (Node 18+, no packages)
  relay-conformance.sh    checks that a relay follows API.md (bash + curl)
```

## Try it in 30 seconds (no relay, no install)

The recorded demo plays from any static file server (Python is only used here as a one-liner file server):

```bash
cd web && python3 -m http.server 8000
# open  http://localhost:8000/index.html?replay=demo/demo.ndjson
```

or just open `web/index.html` by double-click and use **Open replay…** (or drag `web/demo/demo.ndjson` onto the page). The file picker works
from `file://`; `?replay=URL` needs the page to be served over http(s) because browsers do not let `file://` pages fetch files.

The demo shows Earth, Moon, Mars (with a simple and a detailed sprite that swap as you zoom), Jupiter and Ganymede, two relays 120° ahead and
behind Earth, a spacecraft, and a transmission Earth → Relay A → Mars, because the direct Earth–Mars link is "blocked by the Sun".
**The orbits are made-up examples, not real ephemeris.**

## Three ways to feed the viewer

| Mode | URL | Needs |
|---|---|---|
| Replay | `index.html?replay=demo/demo.ndjson` or the **Open replay…** button | a `.ndjson` file |
| Poll | `index.html?poll=https://host/commands.ndjson&interval=5` | a file that you append to and re-upload (sftp is fine) |
| Live | `index.html?server=http://localhost:8080` (or open the viewer from the relay itself) | a relay speaking [`API.md`](API.md) §4 |
| Live | `index.html?relay_port=4242` | same as `?server=http://localhost:4242`: a relay on `localhost` port 4242 |

Plus the browser console: `cortex.send({type:'view.set', data:{tilt:55}})`. Details of all modes, the file formats and `?hide=` are in API.md §5–6.

### Uploading to IONOS (or any static host)
Upload the **contents of `web/`** to a folder on the host (sftp is fine). It uses relative paths only, so it works from any subfolder. Then open
`https://yourdomain/folder/index.html?replay=demo/demo.ndjson`. On a plain static host the live mode has no relay to talk to; use replay or
poll. (The page tries `api/events` on its own origin once at startup; on a static host that is one harmless 404 in the console.)
Do not upload `examples/` or `tests/`.

## Using a live relay (once it exists)

```bash
<relay> --listen 127.0.0.1:8080 --web web --record run.ndjson     # whatever the implementation's command line is
# open  http://127.0.0.1:8080/
./examples/demo.sh                      # builds the demo scene with curl; add "tour" to also drive the camera
tests/relay-conformance.sh              # checks the relay against API.md (about 50 checks)
curl localhost:8080/api/log > run.ndjson    # save the session as a replay file
```

`CORTEX=http://host:port` tells `demo.sh`, `horizons.sh` and the conformance script where the relay is.

Quick taste of the API:

```bash
curl -X PUT  localhost:8080/api/objects/earth -d "{kind:'planet', orbit:{a:1, period:'365.256d'}}"      # JSON5 is fine
curl -X PUT  localhost:8080/api/objects/mars  -d '{"kind":"planet","orbit":{"a":1.524,"period":"686.98d"}}'
curl -X PUT  localhost:8080/api/clock         -d '{rate:"1d/s"}'
curl -X POST localhost:8080/api/transmissions -d '{"from":"earth","to":"mars"}'    # takes light-time to arrive
```

### Running the viewer from a different place than the relay
For a relay on `localhost`, `?relay_port=4242` is shorthand for `?server=http://localhost:4242`. The port must be a whole number from 1 to 65535; otherwise the page shows an error and does not connect. If both `?server=` and `?relay_port=` are given, `?server=` wins.

`?server=http://localhost:8080` works from any page if the relay sends CORS headers (the spec requires it). Browser limits, from vendor
documentation, **not tested on every browser here**:

* An **https** page talking to an **http** relay is mixed content. Chrome and Firefox allow it for `localhost` / `127.0.0.1`, but **Chrome 142+**
  asks the user for "local network access" permission the first time. **Safari blocks it.**
* Dependable options: open the viewer from the relay (`http://localhost:8080/`), serve the viewer over http, or use replay / poll from https hosting.

## Real positions from NASA/JPL Horizons

```bash
CORTEX=http://127.0.0.1:8080 ./examples/horizons.sh 499 mars planet 2026-12-11 2027-12-11 "10 d"
```
Fetches Mars' heliocentric ecliptic vectors (AU) from `ssd.jpl.nasa.gov/api/horizons.api` and sends them as a waypoint path; the viewer
interpolates between them. (Verified against the live API on 2026-12-11. Docs: <https://ssd-api.jpl.nasa.gov/doc/horizons.html>.)

## Historical replays: the 7 BC and 6 BC conjunctions

Three replay files in `examples/` show the planets as they were seen from Earth in 7 BC and 6 BC (Julian calendar dates):

| File | Opens at |
|---|---|
| `examples/cortex-view-7bc-jupiter-saturn.ndjson` | 5 Dec 7 BC, Jupiter and Saturn in conjunction (1&deg;03' apart) |
| `examples/cortex-view-6bc-mars-jupiter-saturn.ndjson` | 20 Feb 6 BC, Mars, Jupiter and Saturn grouped within about 6.5&deg; |
| `examples/cortex-view-7bc-6bc-conjunctions.ndjson` | one timeline from Nov 7 BC to Mar 6 BC, opening at the Dec 7 BC conjunction |

Open one with **Open replay&hellip;**, drop it onto the page, or serve the folder and open
`index.html?replay=examples/cortex-view-7bc-jupiter-saturn.ndjson`. Each file contains the Sun, Earth, Mars, Jupiter and Saturn at daily
positions from NASA/JPL DE431 (heliocentric ecliptic J2000), with lines of sight drawn from Earth to Mars, Jupiter and Saturn. The sim clock
starts paused, with the replay slider stopped at 0:00; choose a time scale (for example 10 d/s) or press play to move through the days. The play button
in the playback bar at the bottom and the Space key pause and resume both the sim clock and
the replay, so pausing stops the planets, the date and the replay slider, and resuming continues from the same moment at the chosen time scale. In the combined file the replay bar also
jumps to the 20 Feb 6 BC grouping after 10 minutes of replay time and to the 4 Mar 6 BC Mars&ndash;Jupiter close pass after 20 minutes
(drag the replay slider, or use a higher replay speed). Dates before 1582 are shown on the clock in the Julian calendar.

## Tests

```bash
node --test tests/core.test.js           # 14 unit tests of the scene library, no packages needed
tests/relay-conformance.sh http://127.0.0.1:8080
```
(Pass the file name to `node --test`; pointing it at the folder fails on some Node versions.)

## Using the viewer

* **Mouse / trackpad:** wheel = zoom at the cursor, drag = pan, right-drag or Alt / Shift-drag = rotate + tilt, click an object for its info card.
* **Touch:** drag = pan, pinch = zoom, two-finger twist = rotate.
* **Keyboard:** `+` `-` zoom, `f` fit, arrow keys pan.
* **Time controls** (top right): **&minus;** and **+** step the sim clock back or forward by one tick, and the dropdown sets the time scale.
  One tick is one second of playback at the current time scale: 1 second at 1&times; real time, 1 day at 1 d/s, 10 days at 10 d/s.
  Stepping works while paused or playing, in replay mode and in the real-time starting scene.
* **Playback bar** (bottom): one play / pause button, which pauses and resumes the sim clock (and the replay, in replay mode); the Space key
  does the same. In replay mode the bar also has restart, the replay slider, the replay time and the replay speed. Restart goes back to the start and leaves the replay paused or playing as recorded in the file;
  dragging the replay slider keeps the current paused or playing state.
  Outside replay mode only the play / pause button is shown.
* **View settings in a replay:** opening or re-opening a replay applies the view, camera and layer settings stored in the file.
  After that, restarting the replay, scrubbing back to the beginning, or playing again after the end keeps the view settings you chose
  (zoom, pan, tilt, rotation, Fit / Top / 3D, Follow and the layer toggles) and the time scale you chose (for example 10 d/s).
  Re-open the replay, or click **local sync** next to the time scale, to get the file's settings and time scale back.
* **Panels:** time controls (step / rate), View panel (zoom, tilt, rotate, Fit / Top / 3D, Follow), layer toggles (Orbits, Paths, Trails,
  Labels, Grid), legend, transmissions list. Commands can hide any of them (`ui.set`, `?hide=`) for a clean projector view.
* Local changes you make on screen stay in your browser; commands from the relay override them.

## Known limitations

* **curl cannot see semantic errors** (unknown field, unknown object, bad range): the relay only checks syntax and the viewer rejects on arrival
  (red message on the page, `cortex.errors`). API.md §7 lists options.
* Demo orbits are illustrative; light time uses positions at the moment of sending only.
* The relay keeps its whole backlog so late joiners rebuild the scene; very long runs would need compaction.
* Developed and exercised in desktop Chrome, including its phone / tablet emulation. **Not tested in Safari or on real iOS / Android devices.**
* No licence has been chosen; no code from third parties is bundled.
