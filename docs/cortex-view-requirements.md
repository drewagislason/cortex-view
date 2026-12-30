# Cortex-View Requirements

2026/12/30 rev5

The key words **SHALL**, **SHOULD** and **WILL** in this document are to be interpreted as follows,
similar to the key words in RFC 2119:

* **SHALL**: This word means that the requirement is mandatory; **SHALL NOT** means that it is
  prohibited.
* **SHOULD**: This word means that the requirement is recommended or is a goal.
* **WILL**: This word means a statement of fact or intent, for example what an outside system does,
  or a declaration.

This is the start of formal requirements while the project is still being tried, built and fixed.

These requirements SHALL all be met by the code. This document has fixed numbers for requirements.
Requirements may be added or removed as the project progresses, but no requirement IDs will ever be
reused to prevent confusion.

Sample requirements IDs: CV-UI-1, CV-API-99, CV-OBJ-12

All fulfilled requirements are traceable to code and test cases

Time (important to movement, position) is always in DTN, but CV SHALL support expressing it in other
time, like LMT (Local Mars Time), or UTC or local Earth time zone. DTN is a signed 64-bit # of
milliseconds since 2000-01-01 00:00:00 UTC (the RFC 9171 epoch)

How two or more controlling simulators or humans use a single Cortex-View is outside the scope of
this document. For now.

The markdown version of these requirements SHALL be proper markdown, and lines are limited to 100
characters, except in tables.

## UI Requirements

The UI is the visual that is displayed in a browser. In the future, this might be displayed in an
application (for example, an immersive 3D solar system in Apple Vision Pro).

* CV-UI-1: The Cortex-View WILL display a solar system, by default the one humans now live in.
* CV-UI-2: CV SHALL be able to display other solar systems (e.g. Alpha-Centauri), with binary suns,
  other planets, etc...
* CV-UI-3: Each object in The Cortex-View WILL be added/deleted/modified via API
    * See Object Requirements
* CV-UI-4: CV SHALL be able to display orbits, flight paths of space ships, DTN-relays, asteroids
    * CV-UI-5: Basically CV SHALL be able to display any object that moves through space
* CV-UI-6: CV SHALL support operating user controls by mouse or keyboard
    * For example, Space is play/pause, as in movie and music players, and Option (Alt)-Space could
      fit the view
    * This is only an example; the implementation notes define the exact key map
* CV-UI-7: Hovering over a button SHALL display its hot-key
* CV-UI-8: CV SHALL allow time to be slowed down, sped up, stopped, reversed
    * Note: Reverse is mainly for scrubbing a playback back and forth
* CV-UI-9: While time is in DTN, CV SHALL support displaying it in other forms
    * The screen SHALL be able to show time as either DTN time or UTC
* CV-UI-10: CV SHALL support expressing object paths using trails and full orbits
* CV-UI-11: Communications are shown via streaks of light similar to a Star-Wars blaster (light has
  length)
    * E: DTN-Relay2 communicates to Starship 46 would be visualized as a short streak of red light
* CV-UI-12: Object name SHALL be visible even if objects are close together, e.g. Earth/Moon,
  Jupiter/Ganymede
    * CV-UI-13: Names SHALL never overlap, so they are always readable
* CV-UI-14: Cortex-View SHALL support replaying a view in time
    * CV-UI-15: CV SHALL allow objects to appear/disappear in the view, for example if a space craft
      lands, or leaves orbit
    * See [docs/cortex-view-replay.md](cortex-view-replay.md)
* CV-UI-16: CV SHALL allow the Legend to be hidden/viewed
* CV-UI-17: CV SHALL allow all controls to be hidden/viewed
    * For example, via APIs, the simulator might hide all controls
* CV-UI-18: Control panels are: Replay, Legend, Time, and View
* CV-UI-19: CV SHALL allow any object to be hidden or viewed
* CV-UI-30: CV SHALL work in any standard browser on desktops, laptops, tablets and phones, using
  standard web code without locking CV to a specific platform.
    * Drew tests CV on a Mac, iPad and iPhone
* CV-UI-31: CV SHALL be mobile first (look good in large monitor, laptop browser, tablet, phone)
* CV-UI-32: The Brief is a read-only, informational pop-up showing facts about the object and a
  larger picture of it
* CV-UI-33: The Brief SHALL open on double-click of an object, on a double-tap of an object on a
  touch screen, or by using Tab / Shift-Tab to cycle through objects and then pressing Return
* CV-UI-34: Pressing Esc, clicking anywhere else, or tapping outside the Brief on a touch screen
  SHALL close the Brief

## API Requirements

The API is how the Cortex-View is controlled.

* CV-API-1: Cortex-View is the "view" in a model/view/controller
    * CV-API-2: The view is controlled by Cortex-Sim or a human (e.g. via curl or another app)
* CV-API-3: REST API is available via Curl
    * CV-API-4: Examples provided in documentation
* CV-API-5: For now, all communication is plain text
    * Note: TLS and other secure communication are future features
* CV-API-6: All visual elements of the Cortex-View SHALL be added/deleted/modified via API
* CV-API-7: Time given/received in DTN
* CV-API-8: The API SHALL also support giving/receiving time in UTC, ISO 8601, with optional
  milliseconds
    * e.g. "2026-12-30T17:50:13Z"
    * e.g. "2026-12-30T17:50:13.123Z"
    * e.g. "2026-12-30T05:50:13-12:00"
    * The API SHALL accept and return both DTN time and UTC (ISO 8601) time
    * CV-API-9: Cortex-View SHALL convert between UTC and DTN Time (dealing with leap seconds)
        * The UTC/DTN conversion table for leap seconds is maintained in the code (flylibc already
          has one) and is updated as the code is updated
    * CV-API-10: Cortex-View SHALL be able to convert between local time and Zulu time
    * CV-API-11: Everything internally is DTN Time (applicable across the solar system)
* CV-API-12: Cortex-View SHALL support control within a single computer
    * A local Rust binary, made by Rusty, serves the REST API on a local port
* CV-API-13: Add object, update object, delete object by object name
* CV-API-14: Delete all objects
* CV-API-15: Get/Set DTN
* CV-API-16: Play/Pause
* CV-API-17: Speed
* CV-API-19: The REST API used by curl SHALL use plain JSON for requests; responses and the
  `.ndjson` log SHALL be strict JSON.
* CV-API-20: The API SHALL support a simulation clock with DTN time and a rate; DTN time is signed
  64-bit milliseconds, and the rate is simulated seconds per wall-clock second, given as a number or
  a string such as `"1h/s"` or `"1d/10s"`, where a negative rate runs time backwards and 0 freezes
  it.
* CV-API-24: The API SHALL be able to apply a batch of commands in order as one atomic transaction:
  all commands are committed, or none is.
* CV-API-26: The API SHALL reject invalid commands with 400 and a structured error containing a code
  and a message; unknown resources return 404 and conflicting existing resources return 409.
  (Webster)
* CV-API-30: The API SHALL use Semantic Versioning (major.minor.patch, <https://semver.org>).
* CV-API-32: Internally, time is DTN time, a signed 64-bit number of milliseconds since 2000-01-01
  00:00:00 UTC (the RFC 9171 epoch); a DTN timestamp of 0 means that the time is unknown

## Object Requirements

The API SHALL allow each object in the Cortex-View to be added/deleted/modified. Each object has at
least the following properties. CV SHALL allow a view to be empty with no objects, but it's not very
interesting.

Properties:

* CV-OBJ-1: Name - Earth, Mars, Ceres, Ganymede, Starship 43, Serenity, etc...
* CV-OBJ-2: Image - small (for main display), and large (for brief)
* CV-OBJ-3: Brief - a brief set of facts about the object, e.g. Aphelion, Orbital Period, etc...
    * CV-OBJ-4: The Brief is appropriate to each object.
    * For example a spacecraft may have its tail # and Cortex Node ID
* CV-OBJ-5: Path - orbits, flightpath, etc...
    * CV-OBJ-6: SHALL be enough math to predict future/past position of any object
* CV-OBJ-7: Position - instantaneous position; CV SHALL support positions that are updated only as
  often as needed for display
* CV-OBJ-8: DTN Node ID - use 0 for not a DTN node object (e.g. sun)

* CV-OBJ-9: SHALL support up to 128 objects without visible delay on typical modern laptop
* CV-OBJ-10: SHALL support up to 2000 objects
    * Expected use is tens to hundreds of objects

### Adding/Modifying/Deleting Objects

Adding, modifying and deleting objects SHOULD be done as a single transaction, and the following
method SHOULD be used:

* CV-OBJ-11: Pause Cortex-View (time stops, no movement)
* CV-OBJ-12: Add/delete/modify objects

### Additional object properties and limits

* CV-OBJ-13: Positions and orbit sizes SHALL use ecliptic J2000 axes, with x toward the vernal
  equinox and distances in AU; the origin is the Solar System Barycenter (for another star system,
  that system's barycenter). Angles use degrees, `radius_km` uses km, `vel_kms` uses km/s, gm uses
  km³/s², and light travel time is 499.004784 s/AU. Cortex-View does not convert frames.
* CV-OBJ-19: CV SHALL render 128 objects at 60 fps in standard browsers, including tablet browsers,
  and render 1024 to 2000 objects at a documented minimum frame rate.

## Replay Requirements

* CV-RPL-1: Replay allows a given period of time for certain objects to be displayed
* CV-RPL-2: Replay SHALL support an unbound end time
    * e.g. start at year 2000 and the planets keep orbiting until stopped
* CV-RPL-3: Replay contains complete list of objects and starting DTN
* CV-RPL-8: A replay SHALL NOT start at exactly DTN 0 (2000-01-01 00:00:00 UTC, which means unknown
  time)
* CV-RPL-9: The replay file format SHALL be formally specified in its own document,
  `docs/cortex-view-replay.md`, to allow other tools to create replays
* CV-RPL-10: CV SHALL load and play replays on an iPad or phone from the static page, without the
  Rust binary

## Test Requirements

* CV-TST-1: All features SHALL be testable for limits, speeds, functionality
* CV-TST-2: Fuzz tests (handle bad inputs properly)
* CV-TST-3: CV SHALL maintain automated tests for the viewer core; the server SHALL pass the API
  conformance tests.
