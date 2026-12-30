# Cortex-View Requirements

2026/12/30 rev3

This document uses the common requirements SHOULD, SHALL, WILL

These requirements must all be met by the code. This document has fixed numbers for requirements.
Requirements may be added or removed as the project progresses, but no requirement IDs will ever
be reused to prevent confusion.

Sample requirements IDs: CV-UI-1, CV-API-99, CV-OBJ-12

All fulfilled requirements are traceable to code and test cases

Time (important to movement, position) is always in DTN, but can be expressed in other time, like
LMT (Local Mars Time), or UTC or local Earth time zone. DTN is a signed 64-bit # of milliseconds
since 2001-01-01 00:00:00

How two or more controlling simulators or humans use a single Cortex-View is outside the scope of
this document. For now.

The markdown version of these requirements MUST be proper markdown, and lines are limited to 100
characters, except in tables.

## UI Requirements

The UI is the visual that is displayed in a browser. In the future, this might be displayed in an
application (for example, an immersive 3D solar system in Apple Vision Pro).

* CV-UI-1: The Cortex-View WILL display a solar system, by default the one humans now live in.
* CV-UI-2: CV can display other solar systems (e.g. Alpha-Centauri), with binary suns, other
  planets, etc...
* CV-UI-3: Each object in The Cortex-View WILL be added/removed/modified via API
    * See Object Requirements
* CV-UI-4: CV can display orbits, flight paths of space ships, DTN-relays, asteroids
    * CV-UI-5: Basically CV can display any object that moves through space
* CV-UI-6: User controls can be controlled by mouse or keyboard
    * For example, spacebar is the same as pressing "fit" button with a mouse
* CV-UI-7: Hovering over a button will display its hot-key
* CV-UI-8: Time can be slowed down, sped up, stopped, reversed
* CV-UI-9: While time is in DTN, it can be displayed in other forms
* CV-UI-10: Object paths can be expressed using trails and full orbits
* CV-UI-11: Communications are shown via streaks of light similar to a Star-Wars blaster (light has
  length)
    * E: DTN-Relay2 communicates to Starship 46 would be visualized as a short streak of red light
* CV-UI-12: Object name must be visible even if objects are close together, e.g. Earth/Moon,
  Jupiter/Ganymede
    * CV-UI-13: Names will never overlap, so they are always readable
* CV-UI-14: Cortex-View is capable of replaying a view in time
    * CV-UI-15: Objects may appear/disappear in the view, for example if a space craft lands, or
      leaves orbit
    * See cortex-view-replay.md or .pdf
* CV-UI-16: The Legend can be hidden/viewed
* CV-UI-17: All controls can be hidden/viewed
    * For example, via APIs, the simulator might hide all controls
* CV-UI-18: Control panels are: Replay, Legend, Time, and View
* CV-UI-19: Any object can be hidden or viewed
* CV-UI-20: CV must display persistent links between two objects, each with a state (idle, up or
  down), an optional label and an optional color. (Webster)
* CV-UI-21: CV must support a one-shot flash or pulse on a link with `link.flash`; flashes are not
  stored in snapshots. (Webster)
* CV-UI-22: CV must support light-speed transmissions with `transmission.start`; by default the
  duration is the light travel time between the endpoints at `start_t`, and the optional bytes and
  label appear in the transmissions list. (Webster)
* CV-UI-23: CV must display dates before 1582-10-15 in the Julian calendar and support BC dates as
  negative time values. (Webster)
* CV-UI-24: CV must let `view.set` control zoom, tilt, rotation, center, follow and fit (all objects
  or a list of ids), and toggle the orbits, paths, trails, labels and grid layers. (Webster)
* CV-UI-25: CV must let `ui.set` show or hide each control panel, or all panels at once. (Webster)
* CV-UI-26: CV must share view and UI settings among browsers by default, support `?view=local`,
  `?ui=local` and `?hide=` for a single browser, and limit on-screen time controls to that browser
  until the next clock command or reset, or until the user presses sync. (Webster)
* CV-UI-27: CV must support `?replay=URL`, `?poll=URL&interval=N`, `?server=URL` and
  `?relay_port=N`, and show the default solar system when there is no input. (Webster)
* CV-UI-28: CV must run from file://, GitHub Pages and plain static hosting without a build step or
  a CDN. (Webster)
* CV-UI-30: CV shall work in common browsers: Safari, Chrome, Firefox, Brave, Duck-Duck-Go
  iPhone. (Webster)
* CV-UI-31: CV shall be mobile first (look good in large monitor, laptop browser, tablet, phone)

## API Requirements

The API is how the Cortex-View is controlled.

* CV-API-1: Cortex-View is the "view" in a model/view/controller
    * CV-API-2: The view is controlled by Cortex-Sim or a human (e.g. via curl or another app)
* CV-API-3: REST API is available via Curl
    * CV-API-4: Examples provided in documentation
* CV-API-5: API can be secured (e.g. TLS) or unsecured
* CV-API-6: All visual elements the Cortex-View SHALL be added/removed/modified via API
* CV-API-7: Time given/received in DTN
* CV-API-8: Time may also be given/received in UTC, ISO 8601, with optional milliseconds
    * e.g. "2026-12-30T17:50:13Z"
    * e.g. "2026-12-30T17:50:13.123Z"
    * e.g. "2026-12-30T05:50:13-12:00"
    * CV-API-9: Cortex-View will convert between UTC and DTN Time (dealing with leap seconds)
    * CV-API-10: Cortex-View can convert between local time and Zulu time
    * CV-API-11: Everything internally is DTN Time (applicable across the solar system)
* CV-API-12: The Cortex-View can be controlled within a single computer
    * Current version uses a cortex-view-relay app to communicate with Cortex-View in browser
    * Future version **may** have back-end code to service the API
* CV-API-13: Add object, update object, remove object, delete object by object name
* CV-API-14: Delete all objects
* CV-API-15: Get/Set DTN
* CV-API-16: Play/Pause
* CV-API-17: Speed
* CV-API-18: Every command must use the same `{type, data}` schema over HTTP, SSE, the `.ndjson`
  log, replay and poll files, and `window.cortex.send()`; convenience HTTP endpoints translate their
  path and body into that schema. (Webster)
* CV-API-19: HTTP command bodies must accept JSON5 (including comments and unquoted keys), of which
  plain JSON is a subset; responses, SSE messages and the `.ndjson` log must be strict
  JSON. (Webster)
* CV-API-20: The API must support a simulation clock with epoch, t and rate; rate is simulated
  seconds per wall-clock second, given as a number or a string such as `"1h/s"` or `"1d/10s"`, where
  a negative rate runs time backwards and 0 freezes it. (Webster)
* CV-API-21: The API must support `clock.step` with a positive or negative dt, which preserves the
  rate and paused state, and must support pausing and resuming the clock. (Webster)
* CV-API-22: The relay must serialize committed command writes from multiple writers into one order,
  assign each command a seq, and deliver the same order to all connected browsers. (Webster)
* CV-API-23: `GET /api/state` must return a snapshot with an ETag; a write with an `If-Match` value
  that does not match the current state must fail with 412 and change nothing. (Webster)
* CV-API-24: `POST /api/commands` must apply a batch of commands in order as one atomic transaction:
  all commands are committed, or none is. (Webster)
* CV-API-25: A browser that connects or reconnects to the relay must receive hello, then a snapshot,
  then every later event in order without gaps or duplicates. (Webster)
* CV-API-26: The API must reject invalid commands with 400 and a structured error containing a code
  and a message; unknown resources return 404 and conflicting existing resources return
  409. (Webster)
* CV-API-27: A successful write response must report that the command was committed, not that any
  browser has drawn it; the API documentation must state this distinction. (Webster)
* CV-API-28: Snapshots must include, or the API documentation must state that they exclude, uploaded
  images; the documentation must list every kind of transient data, including flashes, that
  snapshots omit. (Webster)
* CV-API-29: The API must accept an optional `X-Cortex-Client` header on writes and record that
  client name with the write in the log. (Webster)
* CV-API-30: The API must report its version in hello and `GET /api` (the v0.2 information
  endpoint); adding optional fields or commands keeps the same major version, and a breaking change
  must increment the major version and be documented. (Webster)
* CV-API-31: When TLS is enabled, the operator must be able to supply the certificate and private
  key; the documentation must state which certificate is used by default and how browsers, including
  Safari, handle mixed content and self-signed certificates. (Webster)

## Object Requirements

Each object in the Cortex-View can be added/removed/modified via API. Each object has at least the
following properties. A view can be empty with no objects, but it's not very interesting.

Properties:

* CV-OBJ-1: Name - Earth, Mars, Ceres, Ganymede, Starship 43, Serenity, etc...
* CV-OBJ-2: Image - small (for main display), and large (for brief)
* CV-OBJ-3: Brief - a brief set of facts about the object, e.g. Aphelion, Orbital Period, etc...
    * CV-OBJ-4: The Brief is appropriate to each object.
    * For example a spacecraft may have its tail # and Cortex Node ID
* CV-OBJ-5: Path - orbits, flightpath, etc...
    * CV-OBJ-6: shall be enough math to predict future/past position of any object
* CV-OBJ-7: Position - instantaneous position, only needs to be updated enough for display
* CV-OBJ-8: DTN Node ID - use 0 for not a DTN node object (e.g. sun)

* CV-OBJ-9: Must support up to 128 objects without visible delay on typical modern laptop
* CV-OBJ-10: Must support 1024+ objects (ideally no limit with acceptable slowdown)

### Adding/Modifying/Removing Objects

Adding, modifying and removing objects should be done as a single transaction. The recommended
method is as follows:

* CV-OBJ-11: Pause Cortex-View (time stops, no movement)
* CV-OBJ-12: Add/remove/modify objects
### Additional object properties and limits

* CV-OBJ-13: Positions and orbit sizes must use heliocentric ecliptic AU, with x toward the vernal
  equinox; angles use degrees, `radius_km` uses km, `vel_kms` uses km/s, gm uses km³/s², and light
  travel time is 499.004784 s/AU. (Webster)
* CV-OBJ-14: Each object must have an id matching `^[A-Za-z0-9_.-]{1,64}$`, a separate name of up to
  128 characters, a separate label of up to 256 characters that defaults to the name, and a boolean
  `label_visible`. (Webster)
* CV-OBJ-15: PUT on an object must create it if absent and otherwise merge only the fields sent;
  sending pos, path or orbit replaces the whole motion, pos with t adds a timestamped waypoint (or
  replaces one at the same time), and null clears label and image. (Webster)
* CV-OBJ-16: Each object must support three motion models: a static pos; a waypoint path of 1 to
  20,000 points with cubic Hermite or linear interpolation and optional `vel_kms`; and a Keplerian
  orbit, with central for moons and ref with phase_deg for co-orbiting objects. (Webster)
* CV-OBJ-17: Each object must have a kind: star, planet, moon, dwarf, asteroid, comet, craft or
  relay; kind sets the default color and size, color overrides the color, and an object with
  `radius_km` is drawn at true scale when zoomed in far enough. (Webster)
* CV-OBJ-18: Images must support lod entries with `min_zoom` to select a different image as the view
  zooms; sprites must be uploadable through `/api/images`. (Webster)
* CV-OBJ-19: CV must render 128 objects at 60 fps in Safari and on an iPad, and render 1024 or more
  objects at a documented minimum frame rate. (Webster)
* CV-OBJ-20: The API documentation must state and the implementation must define limits for path
  points, transmissions, links and image size, and what happens when each limit is
  reached. (Webster)

## Replay Requirements

* CV-RPL-1: Replay allows a given period of time for certain objects to be displayed
* CV-RPL-2: The end time might be unbound
    * e.g. start at year 2000 and the planets keep orbiting until stopped
* CV-RPL-3: Replay contains complete list of objects and starting DTN
* CV-RPL-4: The `.ndjson` record log must stamp every committed command with seq and wall-clock
  time. (Webster)
* CV-RPL-5: Replay and poll files must honor `scene.replace` by replacing the entire
  scene. (Webster)
* CV-RPL-6: During replay, the user's view and UI settings and chosen time scale must survive
  Restart and backward scrubbing; reopening the file must restore the file's settings. (Webster)
* CV-RPL-7: A replay with no end time must extend its scrubber to the latest event or the current
  playback time, whichever is later, while the simulation continues. (Webster)

## Test Requirements

* CV-TST-1: All features must be testable for limits, speeds, functionality
* CV-TST-2: Fuzz tests (handle bad inputs properly)
* CV-TST-3: CV must maintain `tests/core.test.js` for the viewer core; every relay or backend must
  pass `tests/relay-conformance.sh`. (Webster)
* CV-TST-4: The project must maintain working examples: `examples/horizons.sh` for JPL Horizons data
  and `examples/demo.sh` for a demonstration scene. (Webster)
