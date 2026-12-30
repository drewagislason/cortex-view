# Cortex-View API Specification

2026/12/30 rev2

This document describes how to control Cortex-View with curl. It is based on cortex-view commit
`27f7c0a` and [cortex-view-requirements.md](cortex-view-requirements.md). The file is named
`cortex-view-api.md`; the requested spelling "cortext-view-api.md" was taken as a typo.

## Contents

1. [Status and connection](#1-status-and-connection)
2. [Common HTTP rules](#2-common-http-rules)
3. [Common data formats and time](#3-common-data-formats-and-time)
4. [Objects](#4-objects)
5. [Clearing objects and transactions](#5-clearing-objects-and-transactions)
6. [Time, play/pause and speed](#6-time-playpause-and-speed)
7. [Communications: links and transmissions](#7-communications-links-and-transmissions)
8. [Camera and visibility](#8-camera-and-visibility)
9. [Images](#9-images)
10. [Snapshots, events and replay](#10-snapshots-events-and-replay)
11. [Security: proposed (not yet implemented)](#11-security-proposed-not-yet-implemented)
12. [Browsers, hosting, versioning and tests](#12-browsers-hosting-versioning-and-tests)
13. [Requirement traceability](#13-requirement-traceability)

## 1. Status and connection

Requirements: CV-API-1, CV-API-2, CV-API-3, CV-API-4, CV-API-12, CV-UI-1, CV-API-18, CV-UI-26,
CV-UI-27, CV-UI-28, CV-UI-30

Cortex-View is a model/view/controller display. Cortex-Sim or a person sends commands to a relay,
and the relay forwards them to the browser with Server-Sent Events (SSE). The browser also computes
positions, orbits and drawing.

**Implementation status.** At commit `27f7c0a`, the repository contains the browser viewer and the
relay contract in [API.md](API.md) (v0.2). That document says the HTTP relay is "specified, not
built yet", and there is no relay source in the repository. This document describes command behavior
implemented by the viewer in `web/cortex-core.js` and `web/cortex-app.js`, together with the HTTP
endpoints defined by that existing relay contract. They are marked **Existing v0.2**. Every section
marked **Proposed (not yet implemented)** is a new design and neither the viewer nor the existing
relay contract supports it.

The suggested relay address is `127.0.0.1:8080`. The contract lists these relay options: `--listen
ADDR` (or environment variable `CORTEX_LISTEN`), `--record FILE`, `--web DIR`, and optionally
`--load FILE`, `--images-dir DIR` and `--cors-origin ORIGIN`.

Use this base URL in a shell, then copy the examples in order:

```bash
export CV=http://localhost:8080
```

Open the viewer served by the relay at `http://localhost:8080/`. A separately hosted viewer can
connect with these URL parameters:

| Viewer URL | Behavior |
|---|---|
| `index.html?server=http://host:8080` | Connect to the given relay |
| `index.html?relay_port=4242` | Connect to `http://localhost:4242`; port must be 1–65535 |
| `index.html?replay=demo/demo.ndjson` | Play a recorded file (relative to the page) |
| `index.html?poll=URL&interval=5` | Poll an append-only command file; default 5 s, minimum 0.5 s |
| `index.html?hide=time,legend` | Start with the listed UI groups hidden; `?hide=all` hides all |
| `index.html?view=local` | Keep the camera local to this browser; ignore shared `view.set` commands and snapshot views |
| `index.html?ui=local` | Keep panel visibility local to this browser; ignore shared `ui.set` commands and snapshot UI settings |

If both `server` and `relay_port` are given, `server` wins. `replay` and `poll` take precedence over
both. An HTTPS page cannot use a plain HTTP relay in Safari; open the viewer from the relay itself
or serve the relay over HTTPS.

A viewer opened without a data source shows a built-in solar system (Sun, Earth, Moon, Mars, Ceres,
Jupiter and Ganymede). A connected relay replaces that scene with its own state; a new relay starts
empty.

### 1.1 GET /api

Requirements: CV-API-30

**Existing v0.2.** Request body: none. Returns `200 OK`:

```json
{"name":"cortex-relay","api_version":"0.2","seq":42,"clients":2,"record":null}
```

`seq` is the last committed event number, `clients` is the number of connected event streams, and
`record` is the recording file or `null`. Errors: `405` for a wrong method.

```bash
curl -sS "$CV/api"
```

### 1.2 GET / and static files

Requirements: CV-UI-28

**Existing v0.2.** Request body: none. `GET /` returns `index.html`; other non-`/api` paths return
files from the viewer's directory with the appropriate `Content-Type` and `Cache-Control: no-cache`.
Errors: `404` JSON error if the file does not exist or the path contains `..`; `405` for methods
other than GET.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$CV/index.html"
```

## 2. Common HTTP rules

Requirements: CV-API-3, CV-API-4, CV-TST-2, CV-API-18, CV-API-19, CV-API-22, CV-API-23, CV-API-26,
CV-API-27

* Request bodies are JSON or JSON5 (a superset of JSON allowing comments, unquoted keys, single
  quotes and trailing commas). These examples use strict JSON. NaN and Infinity are rejected.
* The relay accepts any `Content-Type`, including curl's default, except for image uploads, which
  send raw image bytes.
* Limit: 1 MB for commands, 16 MB for `PUT /api/state`, 16 MB per uploaded image.
* Responses, SSE messages and the `.ndjson` log are always strict JSON. Replay and poll files
  accept strict JSON, not JSON5.
* Unknown fields are rejected. Required request bodies must not be empty.
* If the URL contains an `{id}` and the body also contains `id`, the two must be equal.
* Optional header `If-Match: "<seq>"` on any write makes the write succeed only if the state is
  still at that sequence number. `If-Match: *` always proceeds.

**Success responses.** A write normally returns `202 Accepted`, JSON, and header `ETag: "<seq>"`:

```json
{"ok":true,"seq":18,"type":"object.put","id":"mars"}
```

`id` is present only when the command data has one. A `202` means the relay validated, stored and
logged the change and queued it for browsers. It does not mean a browser has drawn the change. `seq`
starts at 0, increases by 1 for each committed event, and never goes backwards. Rejected writes
change nothing and do not use a sequence number. GET requests return `200 OK`.

The relay serializes command writes from multiple writers under one lock, even when no browser is
connected. A batch of N commands consumes N sequence numbers. Restoring with `PUT /api/state`
returns `200 OK` with the same committed-only meaning. Image uploads are separate and do not receive
a sequence number.

**Errors.** All API errors are JSON:

```json
{"error":{"code":"invalid_field","message":"unknown field ...","field":"brief"}}
```

`field` is omitted when not applicable.

| HTTP status | `code` | Meaning |
|---|---|---|
| 400 | `invalid_body` | Malformed body, wrong top-level type, empty required body, non-UTF-8, non-finite number |
| 400 | `invalid_id` | Invalid identifier |
| 400 | `invalid_field` | Unknown field, bad value, unknown referenced object, mismatched `id` |
| 400 | `invalid_command` | Invalid command; clock update with no fields |
| 400 | `unknown_type` | Unknown command type in a batch |
| 400 | `limit_reached` | Object or link limit reached. The viewer uses this code; the relay contract lists validation failures as 400 but does not separately specify this code |
| 404 | `not_found` | Unknown object, link, transmission, image or endpoint |
| 405 | `method_not_allowed` | Wrong method for a known path |
| 409 | `already_exists` | Transmission identifier already in use |
| 412 | `precondition_failed` | `If-Match` does not match; response includes the current `ETag` |
| 413 | `too_large` | Body exceeds its size limit |
| 400 | `invalid_name` | Invalid image name or extension |
| 415 | `unsupported_media_type` | Unsupported image type |

Each write endpoint returns the general errors for malformed or oversized bodies, wrong methods and
failed `If-Match`, in addition to the errors listed with that endpoint. Add `--fail-with-body` to
curl to make scripts stop or detect HTTP errors while still printing the error body.

**CORS.** `OPTIONS` on any path returns `204 No Content` with allowed methods `GET, POST, PUT,
DELETE, OPTIONS`. The default allowed origin is `*`. No cookies or credentials are used.
The allowed request headers are `Content-Type`, `If-Match` and `If-None-Match`; `ETag` is exposed to
browser scripts.

### 2.1 Common command format

**Existing v0.2.** Requirements: CV-API-18, CV-API-19

Every scene command is an object with a `type` and a `data` object:

```json
{"type":"object.put","data":{"id":"mars","kind":"planet","name":"Mars","pos":{"x":1.524,"y":0,"z":0}}}
```

`POST /api/commands`, SSE events, the `.ndjson` log, replay and poll files, and
`window.cortex.send()` carry this structure. SSE events and recorded logs add `seq`, `wall` and
`wall_ms` around it. A convenience endpoint such as `PUT /api/objects/mars` sends only the `data`
fields as its HTTP body; the relay takes the type from the method and path and adds the URL's `id`.
Images are uploaded as raw bytes and are not scene commands.

On the SSE stream, a committed `scene.replace` is delivered as a `snapshot` event containing
`state`. The viewer also accepts a legacy flat command without `data`, and accepts `snapshot` as an
alias for `scene.replace` in files. New clients should always send `{type, data}`.

`window.cortex.send()` applies commands only in the current browser. It does not forward them to the
relay or other browsers, and an array of commands is not atomic there.

### 2.2 X-Cortex-Client — attribute writes, proposed (not yet implemented)

**Proposed (not yet implemented).** Requirements: CV-API-29

Send the optional header `X-Cortex-Client` on any command write. The value
is 1–64 characters from `A-Z a-z 0-9 _ - .`; an invalid value returns `400 invalid_field`. The relay
records it as a top-level `client` field in the `.ndjson` log and in SSE events, and permits the
header in CORS requests. If the header is absent, the log omits `client`. The header is
informational and is not authentication.

```bash
# Proposed (not yet implemented)
curl -sS -X PUT "$CV/api/objects/earth" -H 'X-Cortex-Client: cortex-sim' \
  --data-binary '{"color":"#6ea8ff"}'
```

## 3. Common data formats and time

Requirements: CV-API-7, CV-API-8, CV-API-9, CV-API-10, CV-API-11, CV-API-15, CV-OBJ-1, CV-OBJ-5,
CV-OBJ-6, CV-OBJ-7, CV-UI-2, CV-UI-9, CV-OBJ-13, CV-OBJ-14, CV-UI-23, CV-API-20

### 3.1 Identifiers, coordinates and units

* Object, link, transmission and image identifiers: 1–64 characters from `A-Z a-z 0-9 _ - .`.
  Identifiers are case-sensitive: `Mars` and `mars` are different objects. The display name is a
  separate field and does not have to be unique.
* Coordinates today are **heliocentric ecliptic, in astronomical units (AU)**. The Sun is the
  origin; `x` points toward the vernal equinox, `y` is 90° counterclockwise from `x` as seen from
  ecliptic north, and `z` points toward ecliptic north.
* A vector is `{"x":1.0,"y":0.0,"z":0.0}`. `x` and `y` are required numbers; `z` defaults to 0. Each
  component must be within ±100000.
* Angles are in degrees. 1 AU = 149597870.7 km. Light takes 499.004784 s to cross 1 AU.
* Colors: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, or a CSS color name such as `"gold"`.

Cortex previously chose the Solar System Barycenter as its coordinate origin. The current viewer
still uses the Sun. Supporting barycentric coordinates is **Proposed (not yet implemented)** and
would require converting positions before sending them, or adding a scene-wide coordinate-frame
setting. Do not send barycentric coordinates to the current viewer without converting them.

Each object has three separate identifiers or texts:

| Field | Use |
|---|---|
| `id` | Unique key in URLs, links and references to other objects |
| `name` | Up to 128 characters, shown in lists and the info card; defaults to `id` |
| `label` | Up to 256 characters, drawn next to the object; defaults to `name`; hidden by `"label_visible":false` |

**Existing v0.2.** Body radius `radius_km` is in km, waypoint velocity `vel_kms` is in km/s, and
gravitational parameter `gm` is in km³/s².

### 3.2 Time formats in the existing v0.2 API

The current API does **not** accept or return DTN milliseconds.

* A numeric **sim time** is a floating-point number of **seconds since the scene epoch**. It may be
  negative.
* The default scene epoch is **2000-01-01T12:00:00Z** (J2000). Change it with `PUT /api/clock` and
  `"epoch"`. Set the epoch before storing numeric times.
* A sim time may also be an ISO 8601 string: `YYYY-MM-DD[(T| )hh:mm[:ss[.fff]]][Z|±hh:mm]`. No time
  zone means UTC.
* The following three strings all represent the same instant, except for the 123 ms in the second:

```text
2026-12-30T17:50:13Z
2026-12-30T17:50:13.123Z
2026-12-30T05:50:13-12:00
```

* Every day is treated as 86400 seconds; leap seconds are ignored. A leap-second timestamp such as
  `2016-12-31T23:59:60Z` is rejected.
* The clock display shows UTC. Before 1582-10-15 it shows the Julian calendar. Use numeric times for
  BC dates.
* A **duration** is a number of seconds or a string such as `"90"`, `"30min"`, `"1.5h"`, `"2d"`.
  Units: `ms`, `s`, `m` or `min` (minutes), `h`, `d`, `w`, `y` (365.25 days). Durations may be
  negative where the operation allows it.
* A **rate** is simulated seconds per wall-clock second: `1` is real time, `"1d/s"` is one day per
  second, `0` freezes motion, and a negative rate runs time backwards. Its magnitude is at most
  `1e12`.

### 3.3 DTN time: open question

| Definition | Representation | Epoch |
|---|---|---|
| Cortex-View requirements, as written | Signed 64-bit milliseconds | 2001-01-01 00:00:00 (zone not stated) |
| RFC 9171, section 4.2.6 | Unsigned integer milliseconds | 2000-01-01 00:00:00 UTC |
| Current Cortex-View code | Floating-point seconds | 2000-01-01 12:00:00 UTC by default; configurable |

RFC 9171 states that DTN time is not affected by leap seconds, and that DTN time zero means the time
is unknown. Times before 2000 are invalid in BPv7, whereas Cortex-View replays include historical BC
dates. The requirements also ask for leap-second handling. Both questions remain open.

### 3.4 Proposed DTN time representation

**Proposed (not yet implemented).** Add a separate field named `dtn` so that existing numeric `t`
values keep their meaning. `dtn` is an integer number of milliseconds. The examples below use the
RFC 9171 epoch, 2000-01-01T00:00:00Z, provisionally. If the 2001 epoch in the requirements is
confirmed, subtract 31622400000 ms from each value.

| Instant | `dtn` (RFC 9171, provisional) | `dtn` if epoch is 2001-01-01T00:00:00Z |
|---|---|---|
| `2000-01-01T00:00:00Z` | 0 | -31622400000 |
| `2001-01-01T00:00:00Z` | 31622400000 | 0 |
| `2026-12-30T17:50:13Z` | 851968213000 | 820345813000 |
| `2026-12-30T17:50:13.123Z` | 851968213123 | 820345813123 |

Conversion for the RFC 9171 epoch, ignoring leap seconds as RFC 9171 does:

```text
dtn = unix_time_ms - 946684800000
```

JavaScript numbers represent integers exactly only up to 2^53 - 1 (just over 285000 years in
milliseconds). Values outside ±(2^53 - 1) should be rejected or sent as decimal strings. A signed
internal clock is needed if historical dates before the epoch remain supported.

## 4. Objects

### 4.1 PUT /api/objects/{id} — add or update an object

**Existing v0.2.** Requirements: CV-UI-1, CV-UI-2, CV-UI-3, CV-UI-4, CV-UI-5, CV-UI-10, CV-UI-12,
CV-API-6, CV-API-13, CV-OBJ-1, CV-OBJ-2, CV-OBJ-5, CV-OBJ-6, CV-OBJ-7, CV-OBJ-9, CV-OBJ-10,
CV-API-18, CV-OBJ-13, CV-OBJ-14, CV-OBJ-15, CV-OBJ-16, CV-OBJ-17, CV-OBJ-18, CV-OBJ-20

Command: `object.put`. Creates the object if `{id}` does not exist. Otherwise updates only the
fields sent and leaves the others unchanged. A new object requires `kind` and exactly one of `pos`,
`path` or `orbit`.

| Field | Type | Required / default | Description |
|---|---|---|---|
| `id` | string | Taken from URL | Optional in body; must match URL |
| `kind` | string | Required on create | `star`, `planet`, `moon`, `dwarf`, `asteroid`, `comet`, `craft`, `relay` |
| `name` | string | Default: `id` | Up to 128 characters; shown in lists and the info card |
| `label` | string or null | Default: `name` | Up to 256 characters drawn next to the object; null clears |
| `label_visible` | boolean | Default: true | Draw this object's label |
| `color` | string (color) | Default by kind | Object color; also used for orbit and trail |
| `radius_hint` | number | 0.5–200 | Marker radius in screen pixels |
| `radius_km` | number | > 0 | Physical radius in km; drawn at true scale once larger on screen than the marker |
| `image` | string, object or null | Optional | Image URL or image object, see below; null removes |
| `trail` | boolean, duration or null | Default: false | `true`: automatic trail; duration: length in simulated time; `false` or null: none |
| `show_path` | boolean or string | Default: `"auto"` | `true`/`"on"`, `false`/`"off"`, or `"auto"` (follow global layers) |
| `pos` | vector | One motion on create | Fixed position in AU |
| `t` | sim time | Only with `pos` | With `pos`, adds or replaces a timestamped waypoint |
| `path` | array or object | One motion on create | Waypoint path, see below |
| `orbit` | object | One motion on create | Keplerian orbit, see below |

Send at most one of `pos`, `path` and `orbit` in a command. A new motion replaces the previous
motion. Exceptions and details:

* `pos` plus `t`: adds a waypoint. The same `t` replaces the existing waypoint. If the object was
  not already on a path, it becomes a cubic path. The last 20000 waypoints are kept.
* `path`: an array of waypoints, or `{"interp":"cubic","points":[...]}`. `interp` is `"cubic"`
  (default) or `"linear"`. There must be 1–20000 points. Each point is an object with required `t`
  (sim time), required `pos` (vector in AU) and optional `vel_kms` (vector in km/s). Times are
  sorted and must be unique. Before the first or after the last point, the object stays at the
  nearest end point.
* `image`: a URL string or `{"url":"...","size_px":22,"lod":[...]}`. `url` is at most 4096
  characters and is `http(s)://...`, a `data:image/...` URI, or a relative path. A path starting
  with `/` is resolved against the relay. `size_px` is 1–4096 (default 32). Each `lod` entry has
  required `min_zoom` (0–1e12 pixels per AU), required `url`, and optional `size_px`. The entry with
  the highest `min_zoom` that does not exceed the current zoom is used. The browser displays PNG,
  JPEG, GIF, WebP and SVG.

Orbit fields (a new `orbit` replaces the entire previous orbit):

| Field | Type | Default | Description |
|---|---|---|---|
| `a` | number | Required | Semi-major axis, AU, 1e-9 to 1e5 |
| `e` | number | 0 | Eccentricity, 0 to 0.99999 |
| `i` | number | 0 | Inclination, degrees, -360 to 360 |
| `raan` | number | 0 | Longitude of ascending node, degrees, -3600 to 3600 |
| `argp` | number | 0 | Argument of periapsis, degrees, -3600 to 3600 |
| `m0` | number | 0 | Mean anomaly at `epoch`, degrees |
| `epoch` | sim time | 0 | Time at which `m0` applies |
| `period` | duration | See below | Orbital period, greater than 0 |
| `gm` | number | Sun's GM if no `central` | Central body's gravitational parameter, km³/s², > 0 |
| `central` | string or null | Origin | Identifier of the existing object being orbited |
| `ref` | string | None | Copy the explicit orbit of another object; only `phase_deg` may accompany it |
| `phase_deg` | number | 0 | With `ref`, shift mean anomaly, -3600 to 3600 degrees |

Give `period` or `gm`, not both. An orbit with `central` requires one of them. Create referenced
objects first. Other solar systems and binary stars can be built by uploading a different set of
objects.

The following example clears a label and an image while leaving the object's motion unchanged:

```bash
curl -sS -X PUT "$CV/api/objects/earth" --data-binary '{"label":null,"image":null}'
```

The scene holds at most 2000 objects.

**Existing v0.2.** Requirements: CV-OBJ-9, CV-OBJ-10, CV-OBJ-16, CV-OBJ-19, CV-OBJ-20

| Resource | Current limit | When exceeded |
|---|---|---|
| Objects | 2000 in a scene | New object rejected with `400` |
| Path points | 1–20000 per path | Bulk path rejected with `400`; streamed waypoints discard the earliest points |
| Links | 10000 in a scene | New link rejected with `400` |
| Transmissions | 1000 in a scene | Viewer discards the transmission with the earliest arrival time |
| Uploaded images | 16 MB per image, 128 MB total | Upload rejected with `413` |

**Proposed (not yet implemented).** Requirements: CV-OBJ-19, CV-UI-30

CV-OBJ-19 sets a performance target of 128 objects at 60 fps in Safari and on an iPad. The minimum
frame rate for 1024 or more objects is still to be decided. The viewer has so far been developed and
exercised in desktop Chrome, including phone and tablet emulation; Safari and real iPads and iPhones
still need testing.

**Response:** `202 Accepted`, `{"ok":true,"seq":2,"type":"object.put","id":"earth"}`.

**Errors:** `400 invalid_id`; `400 invalid_field` for missing creation fields, unknown fields,
out-of-range values or missing referenced objects; `400 limit_reached` above 2000 objects.

To start examples from an empty, paused scene, run the following. This removes existing objects.

```bash
curl -sS -X POST "$CV/api/reset?all=true"
```

```bash
curl -sS -X PUT "$CV/api/clock" \
  -H 'Content-Type: application/json' \
  --data-binary '{"epoch":"2000-01-01T00:00:00Z","t":"2026-12-30T17:50:13Z","paused":true}'
```

Add Earth:

```bash
curl -sS -X PUT "$CV/api/objects/earth" \
  -H 'Content-Type: application/json' \
  --data-binary '{"kind":"planet","name":"Earth","trail":"20d","orbit":{"a":1,"period":"365.256d"}}'
```

Add a relay and a spacecraft on a path:

```bash
curl -sS -X PUT "$CV/api/objects/relay-2" \
  -H 'Content-Type: application/json' \
  --data-binary '{"kind":"relay","name":"DTN-Relay2","pos":{"x":1,"y":0,"z":0}}'

curl -sS -X PUT "$CV/api/objects/starship-46" \
  -H 'Content-Type: application/json' \
  --data-binary '{
    "kind":"craft",
    "name":"Starship 46",
    "trail":true,
    "path":{"interp":"linear","points":[
      {"t":"2026-12-30T17:50:13Z","pos":{"x":1.5,"y":0,"z":0}},
      {"t":"2026-12-31T17:50:13Z","pos":{"x":1.5,"y":0.1,"z":0}}
    ]}
  }'
```

Update only the name and image; the motion stays unchanged:

```bash
curl -sS -X PUT "$CV/api/objects/starship-46" \
  -H 'Content-Type: application/json' \
  --data-binary '{"name":"Starship 46 Enterprise","image":{"url":"web/img/mars-simple.svg","size_px":22,"lod":[{"min_zoom":4000,"url":"web/img/mars-detail.svg","size_px":84}]}}'
```

### 4.2 GET /api/objects and GET /api/objects/{id}

**Existing v0.2.** Requirements: CV-API-1, CV-API-3, CV-OBJ-1, CV-OBJ-14

Request body: none.

**Response:** `200 OK`. The collection returns `{"seq":N,"objects":[...]}`; one object returns
`{"seq":N,"object":{...}}`, with `ETag`. Objects are returned in canonical form with default and
unset fields included as `null`. These reads return the stored motion definition; neither returns a
computed instantaneous position for an orbiting object. In the browser, `cortex.position(id, t)`
computes that position.

**Errors:** `400 invalid_id`; `404 not_found` for an unknown object.

```bash
curl -sS "$CV/api/objects"
curl -sS "$CV/api/objects/earth"
```

### 4.3 DELETE /api/objects/{id} — remove an object

**Existing v0.2.** Requirements: CV-UI-3, CV-UI-15, CV-API-6, CV-API-13, CV-OBJ-14

Command: `object.delete`. Request body: none.

Removes the object and every link and transmission that touches it. If the camera follows the
object, following stops. Objects orbiting the deleted object are not deleted; their positions become
unresolved until the central object is recreated or their motion is changed. To hide an object, use
the proposed visibility field in section 4.5; deleting loses the object's data.

**Response:** `202 Accepted`, `{"ok":true,"seq":7,"type":"object.delete","id":"temp"}`.

**Errors:** `400 invalid_id`; `404 not_found`.

```bash
curl -sS -X PUT "$CV/api/objects/temp" --data-binary '{"kind":"asteroid","pos":{"x":2.5,"y":0}}'
curl -sS -X DELETE "$CV/api/objects/temp"
```

### 4.4 Access objects by name — proposed (not yet implemented)

**Proposed (not yet implemented).** Requirements: CV-UI-3, CV-API-13, CV-OBJ-1, CV-OBJ-14

Existing endpoints use `{id}`, not the display `name`. If clients set each `id` to match a name
consisting only of allowed identifier characters, they can use the existing endpoints. Names such as
`Starship 46` contain a space and cannot be used as identifiers.

Proposed: make `name` unique and case-sensitive, and add the following endpoints. The name is a
query parameter so that spaces and slashes can be encoded safely with curl.

| Method and path | Request body | Response |
|---|---|---|
| `GET /api/object-by-name?name={name}` | None | `200`, `{"seq":N,"object":{...}}` |
| `PUT /api/object-by-name?name={name}` | Object fields from 4.1, except `name` and `id` | `202`; creates if absent, otherwise merges |
| `POST /api/object-by-name/clear?name={name}` | `{"fields":["image","brief"]}`, or no body | `202`; clears optional data, keeps the object |
| `DELETE /api/object-by-name?name={name}` | None | `202`; removes the object, as in 4.3 |

* On creation by name, the relay generates an unused identifier. On creation, `kind` and one motion
  are still required.
* Clearing is proposed to mean something different from removing: it resets optional appearance
  data. With no body, clear resets `label`, `image`, `brief`, `trail` and related display data,
  keeping the identifier, name, kind, motion, visibility and DTN node ID.
* Renaming remains a change to `name` through `PUT /api/objects/{id}`.
* **Errors:** `400` if `name` is missing or longer than 128 characters; `404 not_found` for get,
  clear or delete of an unknown name; `409 already_exists` if renaming to a name already used.

```bash
# Proposed (not yet implemented)
curl -sS -X PUT "$CV/api/object-by-name?name=Serenity" \
  -H 'Content-Type: application/json' \
  --data-binary '{"kind":"craft","pos":{"x":1.2,"y":0.2}}'

# Proposed (not yet implemented)
curl -sS "$CV/api/object-by-name?name=Starship%2046"

# Proposed (not yet implemented)
curl -sS -X POST "$CV/api/object-by-name/clear?name=Serenity" \
  -H 'Content-Type: application/json' --data-binary '{"fields":["image","brief"]}'

# Proposed (not yet implemented)
curl -sS -X DELETE "$CV/api/object-by-name?name=Serenity"
```

### 4.5 Additional object fields — proposed (not yet implemented)

**Proposed (not yet implemented).** Requirements: CV-UI-19, CV-API-6, CV-OBJ-2, CV-OBJ-3, CV-OBJ-4,
CV-OBJ-7, CV-OBJ-8, CV-OBJ-10, CV-OBJ-18

The viewer currently rejects all of the following fields as unknown. Proposed additions to `PUT
/api/objects/{id}`, to snapshots, and to the proposed by-name endpoints:

| Field | Type | Default | Description |
|---|---|---|---|
| `visible` | boolean | `true` | Show or hide the object, its label, orbit, trail and attached links |
| `brief_image` | string or null | `null` | Larger image URL shown in the info card; `image` remains the small main-display image |
| `brief` | object of string to string, or null | `null` | Plain-text facts, for example `{"Orbital period":"687 days"}`; replaces the whole brief; null clears |
| `dtn_node_id` | integer | `0` | DTN node number; `0` means the object is not a DTN node |
| `dtn_allocator` | integer | None | Optional allocator identifier for RFC 9758 three-part `ipn` addresses |

Proposed limits: at most 32 brief entries, keys up to 64 characters, values up to 1024 characters.
For DTN node IDs that exceed JavaScript's exact integer range, use a decimal string; the exact node
identifier format remains to be agreed. These fields must also be retained in snapshots and replay
files. Supporting more than 2000 objects would require raising or removing the current limit.

**Response:** `202 Accepted`, same as section 4.1. **Errors:** `400 invalid_field` for invalid
types, URLs or limits; otherwise the same errors as section 4.1.

```bash
# Proposed (not yet implemented)
curl -sS -X PUT "$CV/api/objects/earth" \
  -H 'Content-Type: application/json' \
  --data-binary '{
    "visible":false,
    "brief_image":"web/img/mars-detail.svg",
    "brief":{"Orbital period":"365.256 days"},
    "dtn_node_id":42
  }'

# Proposed (not yet implemented)
curl -sS -X PUT "$CV/api/objects/earth" \
  -H 'Content-Type: application/json' --data-binary '{"visible":true}'
```

### 4.6 GET /api/objects/{id}/position — proposed (not yet implemented)

**Proposed (not yet implemented).** Requirements: CV-API-3, CV-OBJ-6, CV-OBJ-7, CV-OBJ-16

Request body: none. Optional query parameter `dtn` (integer) or `time` (ISO 8601, URL-encoded); if
neither is given, use the current simulation time. Giving both is an error.

**Response:** `200 OK`:

```json
{"seq":8,"id":"earth","dtn":851968213000,"time":"2026-12-30T17:50:13.000Z","pos":{"x":1,"y":0,"z":0}}
```

**Errors:** `400 invalid_field` for a bad time; `404 not_found`; `409` if the position is unresolved
because a central object was deleted.

```bash
# Proposed (not yet implemented)
curl -sS -G "$CV/api/objects/earth/position" --data-urlencode 'time=2026-12-30T17:50:13Z'
```

## 5. Clearing objects and transactions

### 5.1 POST /api/reset — clear the scene

**Existing v0.2.** Requirements: CV-API-6, CV-API-14

Command: `reset`. Request body: none.

| Query parameter | Effect |
|---|---|
| None | Removes all objects, links and transmissions; resets the clock to `t=0`, rate 1, running, epoch J2000. Keeps camera and UI settings |
| `all=true` or `all=1` | Same, and also resets camera and UI settings |

Uploaded images are separate and are not part of a snapshot. This operation also resets the clock,
including unpausing it; for clearing only objects, see section 5.3.

**Response:** `202 Accepted`, `{"ok":true,"seq":20,"type":"reset"}`. **Errors:** `400` for invalid
data; general errors from section 2.

```bash
curl -sS -X POST "$CV/api/reset"
```

### 5.2 POST /api/commands — atomic batch

**Existing v0.2.** Requirements: CV-API-2, CV-API-6, CV-API-13, CV-API-14, CV-OBJ-11, CV-OBJ-12,
CV-API-18, CV-API-22, CV-API-23, CV-API-24

**Request body:** one command object or an array of command objects:

| Field | Type | Description |
|---|---|---|
| `type` | string, required | `object.put`, `object.delete`, `link.put`, `link.delete`, `link.flash`, `transmission.start`, `transmission.delete`, `clock.set`, `clock.step`, `view.set`, `ui.set`, `reset`, or `scene.replace` |
| `data` | object, required in HTTP batches | The same fields as the corresponding endpoint; include `id` here when the endpoint would take it from the URL |

Commands are applied in array order, all or none. Each command gets its own sequence number. A pause
by itself does not make several separate HTTP requests a transaction: each request is applied
immediately, and if a later request fails, earlier ones remain. Use a batch when several changes
must appear together.

**Response:** `202 Accepted`. For a batch, `{"ok":true,"accepted":2,"seqs":[19,20],"seq":20}`. A
single command returns the single-command response.

**Errors:** `400 invalid_command`; `400 unknown_type`; any error of an included command. The error
message names the zero-based index, for example `command 1: ...`. Nothing in a failed batch is
committed.

Recreate the scene and make several changes atomically:

```bash
curl -sS -X POST "$CV/api/commands" \
  -H 'Content-Type: application/json' \
  --data-binary '[
    {"type":"clock.set","data":{"epoch":"2000-01-01T00:00:00Z","t":"2026-12-30T17:50:13Z","rate":1,"paused":true}},
    {"type":"object.put","data":{"id":"earth","kind":"planet","name":"Earth","pos":{"x":1,"y":0,"z":0}}},
    {"type":"object.put","data":{"id":"relay-2","kind":"relay","name":"DTN-Relay2","pos":{"x":1,"y":1,"z":0}}},
    {"type":"object.put","data":{"id":"starship-46","kind":"craft","name":"Starship 46","pos":{"x":1.5,"y":0,"z":0}}}
  ]'
```

Conditional write: read the current ETag and send it with the update. If another client wrote in
between, the update fails with 412.

```bash
etag=$(curl -sS -D - -o /dev/null "$CV/api/state" | tr -d '\r' | awk 'tolower($1)=="etag:" {print $2}')
curl -sS -X PUT "$CV/api/objects/earth" -H "If-Match: $etag" \
  -H 'Content-Type: application/json' --data-binary '{"color":"#6ea8ff"}'
```

The existing contract does not define whether browsers draw a batch as one frame. The relay commits
the batch atomically, but sends one SSE event per command.

### 5.3 DELETE /api/objects — clear all objects, keep time

**Proposed (not yet implemented).** Requirements: CV-API-14

Request body: none. Removes all objects, links and transmissions, and stops following. Keeps the
clock, including its paused state, and keeps camera and UI settings.

**Response:** `202 Accepted`, `{"ok":true,"seq":21,"type":"objects.clear"}`. **Errors:** general
errors from section 2. Clearing an already empty scene succeeds.

```bash
# Proposed (not yet implemented)
curl -sS -X DELETE "$CV/api/objects"
```

With the existing API, a batch can instead send `reset`, restore the clock, and send the new objects
together.

## 6. Time, play/pause and speed

### 6.1 GET /api/clock

**Existing v0.2.** Requirements: CV-API-8, CV-API-15, CV-API-20

Request body: none. **Response:** `200 OK`:

```json
{"seq":24,"clock":{"t":851968213,"rate":1,"paused":true,"epoch":"2000-01-01T00:00:00Z","anchor_wall_ms":1798653013000}}
```

| Field | Type | Description |
|---|---|---|
| `t` | number | Current simulated time, seconds since `epoch` |
| `rate` | number | Simulated seconds per wall-clock second |
| `paused` | boolean | Whether the clock is paused |
| `epoch` | string | ISO 8601 scene epoch |
| `anchor_wall_ms` | number | Unix time in milliseconds to which `t` refers |

**Errors:** `405 method_not_allowed` for unsupported methods.

```bash
curl -sS "$CV/api/clock"
```

### 6.2 PUT /api/clock

**Existing v0.2.** Requirements: CV-UI-8, CV-API-8, CV-API-10, CV-API-15, CV-API-16, CV-API-17,
CV-API-20, CV-UI-26

Command: `clock.set`. All fields are optional, but send at least one. Omitted fields keep their
current values.

| Field | Type | Default on a new scene | Description |
|---|---|---|---|
| `t` | number or string | 0 | Seconds since the scene epoch, or ISO 8601 |
| `rate` | number or string | 1 | Simulated seconds per wall-clock second; negative reverses |
| `paused` | boolean | `false` | `true` pauses; `false` plays |
| `epoch` | string | `2000-01-01T12:00:00Z` | ISO 8601 zero point for numeric times |

Changing only `epoch` keeps the numeric value of `t`, which changes the calendar date that it
represents. It does not convert stored object timestamps.

**Response:** `202 Accepted`, `{"ok":true,"seq":25,"type":"clock.set"}`. **Errors:** `400
invalid_command` for an empty object; `400 invalid_field` for an invalid time, rate or type.

```bash
curl -sS -X PUT "$CV/api/clock" -H 'Content-Type: application/json' \
  --data-binary '{"t":"2026-12-30T17:50:13.123Z"}'

curl -sS -X PUT "$CV/api/clock" -H 'Content-Type: application/json' \
  --data-binary '{"t":"2026-12-30T05:50:13-12:00"}'

# One simulated hour per second
curl -sS -X PUT "$CV/api/clock" -H 'Content-Type: application/json' \
  --data-binary '{"rate":"1h/s"}'

# Reverse: minus one simulated hour per second
curl -sS -X PUT "$CV/api/clock" -H 'Content-Type: application/json' \
  --data-binary '{"rate":-3600}'

curl -sS -X PUT "$CV/api/clock" -H 'Content-Type: application/json' \
  --data-binary '{"rate":1}'
```

Local browser clock controls affect only that browser until the next clock command or reset, or
until the user presses sync.

### 6.3 POST /api/clock/pause and POST /api/clock/resume

**Existing v0.2.** Requirements: CV-UI-8, CV-API-16, CV-OBJ-11, CV-API-21

Request body: none. `POST /api/clock/pause` is equivalent to `{"paused":true}`; `POST
/api/clock/resume` is equivalent to `{"paused":false}`. Neither changes the time or rate. Resuming
continues at the current rate, including a reverse rate.

**Response:** `202 Accepted`, `{"ok":true,"seq":26,"type":"clock.set"}`. **Errors:** general errors
from section 2. Repeating pause or resume succeeds.

```bash
curl -sS -X POST "$CV/api/clock/pause"
curl -sS -X POST "$CV/api/clock/resume"
curl -sS -X POST "$CV/api/clock/pause"
```

### 6.4 POST /api/clock/step

**Existing v0.2.** Requirements: CV-UI-8, CV-API-15, CV-API-21

Command: `clock.step`.

| Field | Type | Description |
|---|---|---|
| `dt` | number or string, required | Duration to add; seconds or a duration string. Negative values move backwards |

The rate and paused state do not change.

**Response:** `202 Accepted`, `{"ok":true,"seq":27,"type":"clock.step"}`. **Errors:** `400
invalid_body`; `400 invalid_field` if `dt` is missing or invalid.

```bash
curl -sS -X POST "$CV/api/clock/step" -H 'Content-Type: application/json' \
  --data-binary '{"dt":"10min"}'
```

### 6.5 GET /api/time and PUT /api/time — proposed (not yet implemented)

**Proposed (not yet implemented).** Requirements: CV-UI-9, CV-API-7, CV-API-8, CV-API-9, CV-API-10,
CV-API-11, CV-API-15, CV-API-16, CV-API-17

**GET request body:** none. Optional query parameter `tz` is an IANA time zone name such as
`America/Los_Angeles`; default is the relay computer's local time zone. Values for `dtn` follow
section 3.4.

**PUT request body:** at least one field. Give at most one of `dtn`, `utc`, `iso` and `local`.

| Field | Type | Description |
|---|---|---|
| `dtn` | integer | DTN milliseconds |
| `utc` | string | UTC ISO 8601 ending in `Z`, with optional milliseconds |
| `iso` | string | ISO 8601 with `Z` or a numeric offset |
| `local` | string | Local date and time without an offset, for example `2026-12-30T09:50:13` |
| `tz` | string | IANA time zone for `local` and for the response |
| `rate` | number or string | Same meaning as in section 6.2 |
| `paused` | boolean | Same meaning as in section 6.2 |
| `display` | object | `{"format":"dtn"}`, `{"format":"utc"}`, `{"format":"local","tz":"America/Los_Angeles"}`, or `{"format":"lmt","object":"..."}`; Mars local time also needs a longitude |

**Response:** GET returns `200 OK`; PUT returns `202 Accepted` with the usual write response. GET
body:

```json
{
  "seq": 28,
  "dtn": 851968213123,
  "utc": "2026-12-30T17:50:13.123Z",
  "local": "2026-12-30T09:50:13.123-08:00",
  "tz": "America/Los_Angeles",
  "rate": 1,
  "paused": true
}
```

**Errors:** `400 invalid_field` for conflicting fields, a non-integer `dtn`, an out-of-range value,
an unknown time zone, or an ambiguous or nonexistent local time at a daylight-saving change. For
ambiguous local times, send an explicit offset in `iso`.

```bash
# Proposed (not yet implemented)
curl -sS -G "$CV/api/time" --data-urlencode 'tz=America/Los_Angeles'

# Proposed (not yet implemented)
curl -sS -X PUT "$CV/api/time" -H 'Content-Type: application/json' \
  --data-binary '{"dtn":851968213123,"paused":true}'

# Proposed (not yet implemented)
curl -sS -X PUT "$CV/api/time" -H 'Content-Type: application/json' \
  --data-binary '{"local":"2026-12-30T09:50:13","tz":"America/Los_Angeles"}'
```

## 7. Communications: links and transmissions

Requirements: CV-UI-11, CV-API-6, CV-UI-20, CV-UI-21, CV-UI-22, CV-OBJ-20

### 7.1 PUT /api/links/{id}

**Existing v0.2.** Command: `link.put`. Creates a line between two objects or merges changes into an
existing link. Maximum 10000 links.

| Field | Type | Required / default | Description |
|---|---|---|---|
| `from` | string | Required on create | Identifier of the first object |
| `to` | string | Required on create | Identifier of the second object; must differ from `from` |
| `state` | string | `idle` | `idle` (faint), `up` (lit), or `down` (red, dashed) |
| `label` | string | None | Text at the middle of the line, up to 256 characters |
| `color` | string (color) | Default link color | Overrides the lit color |

**Response:** `202 Accepted`, `{"ok":true,"seq":29,"type":"link.put","id":"relay-ship"}`.
**Errors:** `400 invalid_id`, `400 invalid_field`, `400 limit_reached`.

```bash
curl -sS -X PUT "$CV/api/links/relay-ship" -H 'Content-Type: application/json' \
  --data-binary '{"from":"relay-2","to":"starship-46","state":"up"}'
```

### 7.2 GET /api/links and GET /api/links/{id}

**Existing v0.2.** Request body: none. **Response:** `200 OK`, `{"seq":N,"links":[...]}` or
`{"seq":N,"link":{...}}`. **Errors:** `400 invalid_id`; `404 not_found`.

```bash
curl -sS "$CV/api/links"
curl -sS "$CV/api/links/relay-ship"
```

### 7.3 POST /api/links/{id}/flash

**Existing v0.2.** Command: `link.flash`. The body is optional. A flash is a one-time visual effect:
it is logged and sent to currently connected browsers, but is not stored in the snapshot.

| Field | Type | Default | Description |
|---|---|---|---|
| `color` | string (color) | `#ffffff` | Flash color |
| `duration_ms` | number | 1000 | Duration, 50–60000 milliseconds |
| `style` | string | `flash` | `flash`: whole link glows; `pulse`: a dot runs from `from` to `to` |

**Response:** `202 Accepted`, `{"ok":true,"seq":30,"type":"link.flash","id":"relay-ship"}`.
**Errors:** `400 invalid_field`; `404 not_found` if the link does not exist.

```bash
curl -sS -X POST "$CV/api/links/relay-ship/flash" -H 'Content-Type: application/json' \
  --data-binary '{"color":"#ff0000","duration_ms":1500,"style":"pulse"}'
```

### 7.4 DELETE /api/links/{id}

**Existing v0.2.** Command: `link.delete`. Request body: none. **Response:** `202 Accepted`,
`{"ok":true,"seq":31,"type":"link.delete","id":"relay-ship"}`. **Errors:** `404 not_found`. Deleting
a link does not delete its endpoints.

Create a temporary link and delete it.

```bash
curl -sS -X PUT "$CV/api/links/temp-link" --data-binary '{"from":"relay-2","to":"starship-46"}'
curl -sS -X DELETE "$CV/api/links/temp-link"
```

### 7.5 POST /api/transmissions

**Existing v0.2.** Command: `transmission.start`. Starts a streak of light with a bright tail
traveling from one object to another. No link is required. For a store-and-forward route, send one
transmission per hop. The 1000 most recent transmissions are kept; the viewer drops the one that
finished earliest first.

| Field | Type | Required / default | Description |
|---|---|---|---|
| `id` | string | Default: `tx-<seq>` | New transmission identifier |
| `from` | string | Required | Sending object identifier |
| `to` | string | Required | Receiving object identifier; must differ from `from` |
| `start_t` | number or string | Current simulated time | Departure time: sim seconds or ISO 8601 |
| `duration_s` | number | Light travel time at `start_t` | Duration in simulated seconds, 0–1e12 |
| `bytes` | integer | None | Non-negative byte count shown in the transmissions list |
| `label` | string | None | Text up to 256 characters shown in the transmissions list |
| `color` | string (color) | Default | Streak color |

**Response:** `202 Accepted`, `{"ok":true,"seq":32,"type":"transmission.start","id":"msg-1"}`.
**Errors:** `400 invalid_id`, `400 invalid_field` (unknown endpoint or invalid field), `409
already_exists` (delete the existing transmission first).

```bash
curl -sS -X POST "$CV/api/transmissions" -H 'Content-Type: application/json' \
  --data-binary '{"id":"msg-1","from":"relay-2","to":"starship-46","bytes":1200,"label":"bundle 42","color":"#ff0000"}'
```

The streak length is fixed by the viewer. There is no field for streak length.

### 7.6 Streak length — proposed (not yet implemented)

**Proposed (not yet implemented).** Add an optional numeric field `length_px` to `POST
/api/transmissions`, from 1 to 500 screen pixels, to control the drawn length of the streak. The
response remains `202 Accepted` as in section 7.5. **Errors:** same as section 7.5, plus `400
invalid_field` for an out-of-range length.

```bash
# Proposed (not yet implemented)
curl -sS -X POST "$CV/api/transmissions" -H 'Content-Type: application/json' \
  --data-binary '{"id":"msg-2","from":"relay-2","to":"starship-46","color":"#ff0000","length_px":40}'
```

### 7.7 GET /api/transmissions and GET /api/transmissions/{id}

**Existing v0.2.** Request body: none. **Response:** `200 OK`, `{"seq":N,"transmissions":[...]}` or
`{"seq":N,"transmission":{...}}`. Finished transmissions remain in the scene until deleted or
dropped by the limit. **Errors:** `404 not_found`.

```bash
curl -sS "$CV/api/transmissions"
curl -sS "$CV/api/transmissions/msg-1"
```

### 7.8 DELETE /api/transmissions/{id}

**Existing v0.2.** Command: `transmission.delete`. Request body: none. **Response:** `202 Accepted`,
`{"ok":true,"seq":33,"type":"transmission.delete","id":"msg-1"}`. **Errors:** `404 not_found`.

```bash
curl -sS -X DELETE "$CV/api/transmissions/msg-1"

# Delete the link (section 7.4)
curl -sS -X DELETE "$CV/api/links/relay-ship"
```

## 8. Camera and visibility

### 8.1 GET /api/view

**Existing v0.2.** Requirements: CV-UI-4, CV-UI-10, CV-UI-24

Request body: none. **Response:** `200 OK`, `{"seq":N,"view":{...}}`, with the fields in section 8.2
except `fit`, which is not stored. **Errors:** `405 method_not_allowed`.

```bash
curl -sS "$CV/api/view"
```

### 8.2 PUT /api/view

**Existing v0.2.** Requirements: CV-UI-4, CV-UI-6, CV-UI-10, CV-UI-12, CV-API-6, CV-UI-24, CV-UI-26,
CV-OBJ-14

Command: `view.set`. All fields are optional; omitted fields are unchanged.

| Field | Type | Description |
|---|---|---|
| `zoom` | number | Pixels per AU, 0.01–1e10 |
| `tilt` | number | Degrees, -90 to 90; 0 is top-down, 90 is edge-on |
| `rotation` | number | Degrees counterclockwise, -36000 to 36000 |
| `center` | vector | Center of the screen in AU; stops following |
| `follow` | string or null | Object identifier to keep centered; null stops following. Cannot combine with `center` |
| `fit` | boolean or array of strings | `true`: fit all objects; array: fit those objects. One-time action |
| `orbits` | boolean | Show Keplerian orbit ellipses |
| `paths` | boolean | Show waypoint paths |
| `trails` | boolean | Show trails |
| `labels` | boolean | Show all object labels |
| `grid` | boolean | Show the grid |

**Response:** `202 Accepted`, `{"ok":true,"seq":34,"type":"view.set"}`. **Errors:** `400
invalid_field` for bad values, unknown objects or combining `center` and `follow`.

```bash
curl -sS -X PUT "$CV/api/view" -H 'Content-Type: application/json' \
  --data-binary '{"fit":["earth","relay-2","starship-46"],"orbits":true,"trails":true}'
```

To hide only one object's label, send `{"label_visible":false}` to `PUT /api/objects/{id}`. To hide
that object's orbit or path, send `{"show_path":false}`. To hide the entire object while keeping it,
use the proposed `visible` field in section 4.5.

### 8.3 GET /api/ui

**Existing v0.2.** Requirements: CV-UI-16, CV-UI-17, CV-UI-18, CV-UI-25

Request body: none. **Response:** `200 OK`, for example:

```json
{"seq":35,"ui":{"status":true,"clock":true,"time":true,"view":true,"layers":true,"legend":true,"transmissions":true,"info":true,"replay":true,"gestures":true}}
```

**Errors:** `405 method_not_allowed`.

```bash
curl -sS "$CV/api/ui"
```

### 8.4 PUT /api/ui

**Existing v0.2.** Requirements: CV-UI-16, CV-UI-17, CV-UI-18, CV-API-6, CV-UI-25, CV-UI-26

Command: `ui.set`.

| Field | Type | Description |
|---|---|---|
| `all` | boolean | Applied first; sets every group below |
| `status` | boolean | Title, connection indicator and "Open replay…" button |
| `clock` | boolean | Date, time and rate display |
| `time` | boolean | Pause, step and rate controls |
| `view` | boolean | Zoom, tilt, rotation and follow panel |
| `layers` | boolean | Orbits, paths, trails, labels and grid toggles |
| `legend` | boolean | Legend |
| `transmissions` | boolean | Transmissions list |
| `info` | boolean | Object info card |
| `replay` | boolean | Replay bar (the replay-specific parts appear in replay mode) |
| `gestures` | boolean | Mouse, touch and keyboard camera control |

`true` shows or enables; `false` hides or disables. All groups default to `true`. Named groups
override `all`.

**Response:** `202 Accepted`, `{"ok":true,"seq":36,"type":"ui.set"}`. **Errors:** `400
invalid_field` for unknown groups or non-boolean values.

```bash
# Hide only the legend
curl -sS -X PUT "$CV/api/ui" -H 'Content-Type: application/json' --data-binary '{"legend":false}'

# Hide all controls, keeping the legend
curl -sS -X PUT "$CV/api/ui" -H 'Content-Type: application/json' \
  --data-binary '{"all":false,"legend":true,"gestures":true}'

# Show everything
curl -sS -X PUT "$CV/api/ui" -H 'Content-Type: application/json' --data-binary '{"all":true}'
```

Browsers opened with `?view=local` or `?ui=local` ignore remote view or UI changes.

### 8.5 Shared and local browser controls

**Existing v0.2.** Requirements: CV-UI-26, CV-UI-24, CV-UI-25

By default, camera, UI and clock settings are shared. On-screen camera changes stay in that browser
until the next applicable `view.set` command. On-screen time controls affect only that browser until
the next `clock.*` command or `reset`, or until the user presses sync. `?view=local` and `?ui=local`
make that browser ignore shared view and UI commands, including those parts of snapshots. `?hide=`
hides the listed panels at startup; later `ui.set` commands can still change them. Whether this
priority between the API and the person using the browser is final remains open.

### 8.6 Label placement priority — proposed (not yet implemented)

**Proposed (not yet implemented).** Requirements: CV-UI-12, CV-UI-13, CV-UI-29

There is no API field for label priority. Currently the viewer places the selected object's label
first, then orders labels by object kind. If a label collides, it is skipped unless the object is
selected or hovered. If a selected or hovered label is forced, it can overlap another label.

Proposed: place the selected object's label first and parent bodies before the objects that orbit
them. When a lower-priority label collides, move it to another position near its object instead of
hiding it, so that CV-UI-12 and CV-UI-13 are met.

## 9. Images

Requirements: CV-OBJ-2, CV-API-6, CV-OBJ-18, CV-OBJ-20, CV-API-28

**Existing v0.2.** Image storage is an optional part of the relay contract. Uploads are not stored
in snapshots or the event log. For offline replays, use relative image files distributed with the
viewer, such as `web/img/mars-simple.svg`.

Image names follow the identifier rule and end in `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` or
`.svg`. Limit: 16 MB per image and 128 MB total.

### 9.1 POST /api/images and PUT /api/images/{name}

**Request body:** raw image bytes (not JSON and not a multipart form), with the matching
`Content-Type`. `POST /api/images?name=mars.svg` takes the name from the query; without `name`, the
relay generates one from the `Content-Type`, such as `img-1.png`. `PUT /api/images/{name}` takes the
name from the path.

**Response:** `201 Created` for a new image, `200 OK` when replacing one:

```json
{"name":"mars.svg","url":"/api/images/mars.svg","bytes":123,"content_type":"image/svg+xml"}
```

**Errors:** `400 invalid_name`, `400 invalid_body`, `413 too_large`, `415 unsupported_media_type`.

Run this from the root of the cortex-view repository:

```bash
curl -sS -X POST "$CV/api/images?name=mars.svg" -H 'Content-Type: image/svg+xml' \
  --data-binary @web/img/mars-simple.svg

curl -sS -X PUT "$CV/api/images/mars-large.svg" -H 'Content-Type: image/svg+xml' \
  --data-binary @web/img/mars-detail.svg

curl -sS -X PUT "$CV/api/objects/starship-46" -H 'Content-Type: application/json' \
  --data-binary '{"image":{"url":"/api/images/mars.svg","size_px":22}}'
```

### 9.2 GET /api/images and GET /api/images/{name}

Request body: none. **Response:** `200 OK`. The list returns
`{"images":[{"name":"...","url":"...","bytes":123,"content_type":"..."}]}`. A single image returns
the raw bytes with its image `Content-Type`. **Errors:** `404 not_found`.

```bash
curl -sS "$CV/api/images"
curl -sS "$CV/api/images/mars.svg" -o /tmp/cortex-mars.svg
```

### 9.3 DELETE /api/images/{name}

Request body: none. **Response:** `200 OK`, `{"deleted":"mars-large.svg"}`. **Errors:** `404
not_found`.

```bash
curl -sS -X DELETE "$CV/api/images/mars-large.svg"
```

## 10. Snapshots, events and replay

### 10.1 GET /api/state

**Existing v0.2.** Requirements: CV-API-1, CV-API-3, CV-RPL-3, CV-API-23, CV-API-28, CV-API-30

Request body: none. **Response:** `200 OK` with `ETag`, containing the whole scene:

```json
{
  "api_version": "0.2",
  "seq": 42,
  "wall": "2026-12-30T17:50:13.000Z",
  "wall_ms": 1798653013000,
  "state": {
    "clock": {"t": 0, "rate": 1, "paused": true, "epoch": "2000-01-01T00:00:00Z", "anchor_wall_ms":
    1798653013000},
    "objects": [],
    "links": [],
    "transmissions": [],
    "view": {"zoom": null, "tilt": 0, "rotation": 0, "center": {"x": 0, "y": 0, "z": 0}, "follow":
    null, "orbits": true, "paths": true, "trails": true, "labels": true, "grid": true},
    "ui": {"status": true, "clock": true, "time": true, "view": true, "layers": true, "legend":
    true, "transmissions": true, "info": true, "replay": true, "gestures": true}
  }
}
```

**Existing v0.2.** Requirements: CV-API-28

A snapshot contains objects, links, transmissions, clock, view and UI settings. Objects keep their
image URLs, but a snapshot does not contain uploaded image bytes. One-shot link flashes are also
omitted; they remain in the event log. To move a scene offline, distribute relative image files with
the replay, or use `data:image/...` URIs.

**Proposed (not yet implemented).** Requirements: CV-API-28

If self-contained snapshots are required, add an optional query `GET /api/state?include=images`. It
would add a top-level `images` array with each referenced uploaded image's `name`, `content_type`
and base64 `data`. Whether this is needed is open; without it, v0.2 behavior remains unchanged.

The clock `t` is advanced to the response time unless paused. Snapshot times are numeric seconds and
durations are numeric seconds. The relay may return `304 Not Modified` if the request has
`If-None-Match: "<seq>"`; this is optional. **Errors:** `405 method_not_allowed`.

```bash
curl -sS "$CV/api/state" > /tmp/cortex-scene.json
```

### 10.2 PUT /api/state

**Existing v0.2.** Requirements: CV-UI-14, CV-API-6, CV-RPL-3, CV-API-24, CV-RPL-5

Command: `scene.replace`. Replaces the entire scene atomically.

**Request body:** the document returned by `GET /api/state`, or its `state` object alone, or a
subset. Maximum 16 MB.

| Field | Type | Description |
|---|---|---|
| `clock` | object | Fields from section 6.2; `anchor_wall_ms` is ignored on restore |
| `objects` | array of objects | Each object as in section 4.1, including `id` |
| `links` | array of objects | Each link as in section 7.1, including `id` |
| `transmissions` | array of objects | Each transmission as in section 7.5 |
| `view` | object | Fields from section 8.2; `fit` is ignored |
| `ui` | object | Fields from section 8.4 |
| `api_version`, `seq`, `wall`, `wall_ms` | various | Ignored |

Missing sections get defaults. Objects may be in any order, including moons before their planets.
The restored clock starts at the saved `t`.

**Response:** `200 OK`, `{"ok":true,"seq":43,"type":"scene.replace"}`. **Errors:** `400` for any
invalid part; the current scene remains unchanged. `413 too_large` above 16 MB.

```bash
curl -sS -X PUT "$CV/api/state" -H 'Content-Type: application/json' \
  --data-binary @/tmp/cortex-scene.json
```

### 10.3 GET /api/events

**Existing v0.2.** Requirements: CV-API-1, CV-API-12, CV-API-18, CV-API-22, CV-API-25, CV-API-30

Request body: none. **Response:** `200 OK`, a persistent `text/event-stream`:

* `hello`: `{"api_version":"0.2","server_wall_ms":...,"seq":...}`.
* `snapshot`: the scene at connection time, `{"seq":...,"wall":"...","wall_ms":...,"state":{...}}`.
* `event`: each later command, in the envelope format of section 10.4. A restore is sent as another
  `snapshot`.
* A `: keepalive` comment every 15 seconds.

The snapshot and subscription are taken together under the relay lock, so the first live event is
exactly the snapshot's `seq` + 1. The browser ignores duplicate or stale events and reconnects for a
fresh snapshot if it detects a gap.

Each reconnect starts with a fresh snapshot; `Last-Event-ID` is ignored. **Errors:** `405
method_not_allowed`. The following command stops after 3 seconds; curl then exits with status 28
because of the time limit.

```bash
curl -sS -N --max-time 3 "$CV/api/events"
```

### 10.4 GET /api/log — download a replay

**Existing v0.2.** Requirements: CV-UI-14, CV-UI-15, CV-RPL-1, CV-RPL-2, CV-RPL-3, CV-API-18,
CV-API-19, CV-API-29, CV-RPL-4, CV-RPL-5, CV-RPL-6

Request body: none. **Response:** `200 OK`, `Content-Type: application/x-ndjson`: every committed
event since the relay started. Strict JSON, one event per line:

| Field | Type | Description |
|---|---|---|
| `seq` | integer | Event sequence number |
| `wall` | string | Relay wall-clock time, ISO 8601 UTC |
| `wall_ms` | number | Same wall-clock time, Unix milliseconds |
| `type` | string | Command type |
| `data` | object | Command data, as sent |
| `client` | string | **Proposed (not yet implemented).** Optional `X-Cortex-Client` value, see section 2.2 |

**Errors:** `405 method_not_allowed`.

```bash
curl -sS "$CV/api/log" > /tmp/cortex-run.ndjson
```

Open the downloaded file in the viewer with **Open replay…**, or drag it onto the page. A served
file can also be opened with `index.html?replay=<URL>`.

A hand-written replay file only needs `type` and `data`. Use strict JSON; JSON5 is not accepted in
replay files. Blank lines and lines starting with `#` or `//` are ignored. Events follow their
recorded wall-clock spacing. An event without a timestamp uses the previous event's timestamp (the
first defaults to 0). The viewer also accepts a JSON array, `{"commands":[...]}`, or a saved
snapshot.

```ndjson
{"type":"clock.set","data":{"t":"2026-12-30T17:50:13Z","rate":"1h/s","paused":false},"wall_ms":0}
{"type":"object.put","data":{"id":"earth","kind":"planet","orbit":{"a":1}},"wall_ms":0}
{"type":"object.delete","data":{"id":"earth"},"wall_ms":5000}
```

Current replay limits: playback starts at the beginning of the file; the user can scrub with the
replay slider; replay playback speed ranges from ×0.25 to ×16. After the last event, playback
continues for 20 seconds and then stops. There is no HTTP endpoint to load, filter or control a
replay. Opening a replay disconnects that browser from the live relay.

**Existing v0.2.** Requirements: CV-RPL-4, CV-RPL-5, CV-RPL-6

A recorded `scene.replace` replaces the whole scene in both replay and poll modes. Restarting a
replay or scrubbing backwards preserves the current view and UI settings and any time scale the user
chose. Scrubbing forwards applies the intervening recorded events. Reopening the file restores the
view, UI and time scale recorded in that file. During replay, pressing sync restores the file's time
scale.

Polling: `index.html?poll=<URL>&interval=5` repeatedly fetches an append-only file in the same
NDJSON format and applies new commands. This allows static hosting without a relay.

### 10.5 Replay control — proposed (not yet implemented)

**Proposed (not yet implemented).** Requirements: CV-UI-8, CV-UI-14, CV-UI-15, CV-RPL-1, CV-RPL-2,
CV-RPL-3, CV-RPL-7

| Method and path | Request body | Result |
|---|---|---|
| `PUT /api/replay` | Replay definition below | Loads a replay and replaces the current scene |
| `GET /api/replay` | None | Returns the replay status |
| `POST /api/replay/seek` | `{"dtn": integer}` or `{"time": ISO 8601}` | Moves the replay to that time |
| `DELETE /api/replay` | None | Leaves replay mode; keeps the current scene paused |

`PUT /api/replay` body:

| Field | Type | Required / default | Description |
|---|---|---|---|
| `start` | object | Required | Exactly one of `{"dtn":integer}` or `{"time":"ISO 8601"}` |
| `end` | object or null | Default: null | Same form as `start`; null means continue until stopped or paused |
| `objects` | array of objects | Required | Complete initial object list, each with `id` |
| `select` | array of strings | Default: all | Identifiers of objects to display; other objects remain hidden |
| `events` | array of objects | Default: [] | Scheduled changes, each `{"at":{"dtn":integer},"command":{"type":"...","data":{...}}}` |
| `rate` | number or string | 1 | Simulated seconds per wall-clock second; negative plays backwards |
| `paused` | boolean | `true` | Initial paused state |

Event times are simulation times. Seeking backwards reconstructs the scene from the initial objects
and the events up to the requested time, so objects that were removed reappear when rewinding. A
recorded event log remains useful for exact reproduction; this new format is for replaying a time
range.

While in proposed replay mode, `POST /api/clock/pause`, `POST /api/clock/resume` and `PUT /api/time`
with `rate` control the replay. When a finite replay reaches `end`, it pauses at that end; when
reversing to `start`, it pauses at the start.

**Proposed (not yet implemented).** Requirements: CV-RPL-2, CV-RPL-7

When `end` is null, the replay scrubber starts at `start` and extends to the latest event or the
current playback time, whichever is later. The current implementation of file replay instead stops
20 seconds after the last recorded event.

**Response:** PUT, seek and DELETE return `202 Accepted` with the usual write response. GET returns
`200 OK`:

```json
{"seq":50,"replay":{"active":true,"dtn":851968213000,"start":851968213000,"end":null,"rate":3600,"paused":true}}
```

**Errors:** `400 invalid_field` for invalid objects, events or times, an `end` before `start`, or a
seek outside the range; `409` when seeking and no replay is active; `413 too_large`.

```bash
# Proposed (not yet implemented)
curl -sS -X PUT "$CV/api/replay" -H 'Content-Type: application/json' \
  --data-binary '{
    "start":{"time":"2026-12-30T17:50:13Z"},
    "end":null,
    "objects":[
      {"id":"earth","kind":"planet","name":"Earth","orbit":{"a":1}},
      {"id":"mars","kind":"planet","name":"Mars","orbit":{"a":1.524}}
    ],
    "select":["earth","mars"],
    "rate":"1d/s",
    "paused":false
  }'

# Proposed (not yet implemented)
curl -sS "$CV/api/replay"

# Proposed (not yet implemented)
curl -sS -X POST "$CV/api/replay/seek" -H 'Content-Type: application/json' \
  --data-binary '{"time":"2026-12-30T17:50:13Z"}'

# Proposed (not yet implemented)
curl -sS -X DELETE "$CV/api/replay"
```

## 11. Security: proposed (not yet implemented)

**Proposed (not yet implemented).** Requirements: CV-API-5, CV-API-12, CV-API-31

The existing relay contract defines plain HTTP, no authentication, and CORS open to every origin by
default. Unsecured local use can remain the default for a relay listening only on localhost.

Proposed relay options:

* `--tls-cert FILE --tls-key FILE`: serve HTTPS using PEM certificate and private-key files. Without
  these options, serve HTTP.
* `--token-file FILE`: require `Authorization: Bearer <token>` on every `/api` request. Require a
  token whenever the relay listens on a non-loopback address.
* Browser `EventSource` cannot set an Authorization header. Proposed: the browser first obtains an
  authenticated session through the relay's own page, or the relay issues a short-lived, single-use
  ticket for the event stream.

**Errors:** `401 unauthorized` for a missing or invalid token; `403 forbidden` for a disallowed
origin.

**Proposed (not yet implemented).** Requirements: CV-API-5, CV-API-31

The operator supplies the TLS certificate. The proposed relay generates no certificate and has no
default certificate: without the TLS options it serves plain HTTP. For remote access, use a
certificate issued by a certificate authority trusted by the client devices, or terminate TLS at a
reverse proxy. For local iPad or iPhone access, install and trust a private certificate on each
device or use a trusted certificate.

Safari blocks requests from an HTTPS page to a plain HTTP relay, including `http://localhost`. A
self-signed certificate that the browser does not trust also prevents the connection. In those
cases, serve both the viewer and the API from the same origin over HTTPS with a trusted certificate,
or use plain HTTP on localhost for local testing.

For a self-signed certificate, trust the certificate explicitly with curl's `--cacert`:

```bash
# Proposed (not yet implemented)
curl -sS --cacert "$HOME/cortex-cert.pem" \
  -H "Authorization: Bearer $(cat "$HOME/cortex-token")" \
  https://localhost:8443/api/state
```

## 12. Browsers, hosting, versioning and tests

### 12.1 Static hosting and JavaScript API

**Existing v0.2.** Requirements: CV-UI-27, CV-UI-28, CV-UI-30, CV-API-18

Upload `index.html` and the `web/` folder to any static host, including GitHub Pages, or open
`index.html` directly as a `file://` URL. The viewer needs no build step and loads nothing from a
CDN. With no input, it shows the default solar system at the current UTC time. A local replay file
can be opened with **Open replay…** or by dragging it onto the page.

```js
window.cortex.send({type: "clock.set", data: {rate: "-1h/s"}});
```

The proposed Safari, iPad and iPhone requirement is CV-UI-30. Touch gestures
already described for the viewer are pinch to zoom and two-finger twist to rotate.

### 12.2 API versioning

**Existing v0.2.** Requirements: CV-API-30

The current version is `"0.2"`. It is returned as `api_version` by `GET /api`, by the SSE `hello`
event, and in `GET /api/state` snapshots. There is no `GET /api/info` endpoint. On restore,
`PUT /api/state` ignores the incoming `api_version`.

**Proposed (not yet implemented).** Requirements: CV-API-30

Use versions of the form `MAJOR.MINOR`. Adding an optional field, command or endpoint increments
MINOR and remains backward compatible. Removing a field or endpoint, changing the meaning of an
existing one, or making an optional field required increments MAJOR and must be recorded in a
changes section. Clients must ignore unknown response fields so they can read compatible later
versions. The server continues to reject unknown command fields.

### 12.3 Tests and examples

**Existing v0.2.** Requirements: CV-API-4, CV-TST-1, CV-TST-3, CV-TST-4

Run these commands from the repository root:

```bash
node --test tests/
tests/relay-conformance.sh http://127.0.0.1:8080
./examples/demo.sh
./examples/horizons.sh 499 mars planet 2026-12-11 2026-12-21 "1 d"
```

Every relay or backend must pass `tests/relay-conformance.sh` when started fresh. `examples/demo.sh`
builds a demonstration scene; `examples/horizons.sh` fetches real positions from JPL Horizons and
needs internet access. The examples require a relay, which is not yet built.

## 13. Requirement traceability

| Requirements | API sections / status |
|---|---|
| CV-UI-1, CV-UI-2 | 1, 4.1: default scene and uploaded objects |
| CV-UI-3, CV-API-6, CV-API-13 | 4.1–4.3, 5, 7, 9; by-name access proposed in 4.4 |
| CV-UI-4, CV-UI-5, CV-UI-10 | 4.1, 8.1, 8.2 |
| CV-UI-6, CV-UI-7 | 8.2; keyboard behavior and hover text are browser UI features |
| CV-UI-8 | 6.2–6.4; reverse replay proposed in 10.5 |
| CV-UI-9 | 3; display selection proposed in 6.5 |
| CV-UI-11 | 7; configurable streak length proposed in 7.6 |
| CV-UI-12, CV-UI-13 | 4.1, 8.2; label placement is a browser UI feature |
| CV-UI-14, CV-UI-15, CV-RPL-1 to CV-RPL-3 | 10; HTTP replay control proposed in 10.5 |
| CV-UI-16, CV-UI-17, CV-UI-18 | 8.3, 8.4 |
| CV-UI-19 | 4.5, proposed |
| CV-API-1 to CV-API-4, CV-API-12 | 1, 2 and all endpoint examples |
| CV-API-5 | 11, proposed |
| CV-API-7 to CV-API-11 | 3, 6.2; DTN, leap seconds and local-time conversion: 6.5 proposed, leap seconds still open |
| CV-API-14 | 5.1; preserving time proposed in 5.3 |
| CV-API-15, CV-API-16, CV-API-17 | 6 |
| CV-OBJ-1, CV-OBJ-5, CV-OBJ-6, CV-OBJ-7 | 3, 4.1, 4.2; computed position read proposed in 4.6 |
| CV-OBJ-2 | 4.1, 9; separate brief image proposed in 4.5 |
| CV-OBJ-3, CV-OBJ-4, CV-OBJ-8 | 4.5, proposed |
| CV-OBJ-9, CV-OBJ-10 | 4.1; current hard limit 2000 objects |
| CV-OBJ-11, CV-OBJ-12 | 5.2, 6.3 |
| CV-TST-1, CV-TST-2 | 2; `tests/core.test.js` and `tests/relay-conformance.sh` |
| CV-UI-20 | 7.1, 7.2, 7.4 |
| CV-UI-21 | 7.3, 10.1 |
| CV-UI-22 | 7.5, 7.7, 7.8; streak length proposed in 7.6 |
| CV-UI-23 | 3.2 |
| CV-UI-24 | 8.1, 8.2 |
| CV-UI-25 | 8.3, 8.4 |
| CV-UI-26 | 1, 8.5 |
| CV-UI-27, CV-UI-28 | 1, 1.2, 10.4, 12.1 |
| CV-UI-29 | 8.6, proposed |
| CV-UI-30 | 1, 4.1, 11, 12.1; browser testing proposed |
| CV-API-18 | 2, 2.1, 4.1, 5.2, 10.3, 10.4 |
| CV-API-19 | 2, 2.1, 10.4 |
| CV-API-20 | 3.2, 6.1, 6.2; v0.2 clock, relationship to DTN time open |
| CV-API-21 | 6.3, 6.4 |
| CV-API-22 | 2, 5.2, 10.3 |
| CV-API-23 | 2, 5.2, 10.1 |
| CV-API-24 | 5.2, 10.2 |
| CV-API-25 | 10.3 |
| CV-API-26, CV-API-27 | 2 |
| CV-API-28 | 9, 10.1; including image bytes proposed in 10.1 |
| CV-API-29 | 2.2, 10.4, proposed |
| CV-API-30 | 1.1, 10.1, 10.3, 12.2; compatibility policy proposed in 12.2 |
| CV-API-31 | 11, proposed |
| CV-OBJ-13 | 3.1, 4.1; current heliocentric frame, barycentric frame open |
| CV-OBJ-14 | 3.1, 4.1–4.3; by-name access proposed in 4.4 |
| CV-OBJ-15, CV-OBJ-16, CV-OBJ-17 | 4.1 |
| CV-OBJ-18 | 4.1, 9 |
| CV-OBJ-19 | 4.1, 12.3; new frame-rate targets proposed |
| CV-OBJ-20 | 4.1, 7, 9 |
| CV-RPL-4, CV-RPL-6 | 10.4 |
| CV-RPL-5 | 10.2, 10.4 |
| CV-RPL-7 | 10.5, proposed |
| CV-TST-3, CV-TST-4 | 12.3 |
