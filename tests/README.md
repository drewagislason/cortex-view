# Cortex-View Tests

Copyright (c) 2026 Drew Gislason

The first milestone covers adding and deleting objects, error handling, default loopback binding,
and live updates in the browser. Replay tests and other features are deferred.

## Running the tests

Run these commands from the repository root. The API and core tests need curl and Node.js 18 or
later on macOS or Linux. Playwright versions may require a newer Node.js. macOS already provides
`lsof`, which the loopback test uses; Linux reads `/proc`.

```bash
tests/run-all.sh
tests/run-all.sh http://127.0.0.1:9171
tests/relay-conformance.sh --objects
tests/relay-conformance.sh --objects http://127.0.0.1:9171
tests/relay-conformance.sh --loopback
```

Without a URL, `tests/run-all.sh` builds `relay/`, starts it on a free loopback port, and stops
it afterwards. It also starts a separate relay with no arguments to test the default port 9171.
If that port is already occupied, the default-binding checks are skipped and the existing process
is left alone. If the relay does not exist yet, relay-dependent tests are skipped. Supplying a URL
tests that existing relay and skips the startup checks.

The standalone `--objects` command defaults to `http://127.0.0.1:9171`. The tests create uniquely
named objects and delete only those objects. Run the suite when no other client is changing the
scene, because several checks verify exact sequence numbers.

Each result is one line beginning with `PASS`, `FAIL` or `SKIP`, followed by requirement IDs.
The exit status is nonzero if any check fails. Set `CORTEX_REQUIRE_ALL=1` to make skipped checks
fail the run as well, for example before accepting a change.

Environment variables:

- `CORTEX_RELAY_BIN`: use an existing relay executable instead of building `relay/`.
- `CORTEX_BROWSERS`: comma-separated browser list; default `chromium,firefox,webkit`.
- `CORTEX_PLAYWRIGHT`: path to a Playwright installation.

Chromium stands in for Brave. WebKit stands in for Safari; testing on Drew's actual Safari and
DuckDuckGo browsers remains a separate manual check.

## Installing Playwright

Playwright is only needed for browser tests. Install it outside the repository:

```bash
mkdir -p ~/.local/cortex-view-playwright
cd ~/.local/cortex-view-playwright
npm install playwright
npx playwright install chromium firefox webkit
```

On Linux, missing browser system libraries can be installed with
`npx playwright install-deps chromium firefox webkit`. You can also install Playwright normally
in the project; do not commit `node_modules/`.

## Earlier tests

`node --test tests/core.test.js` runs all viewer core tests. The combined runner runs only the
core tests tagged for this milestone.

`tests/relay-conformance.sh [relay-url]`, without `--objects`, runs the earlier broader API checks.
Those checks reset and restore the scene and use fixed files under `/tmp`, so use a disposable
relay. The combined runner does not run these broader checks during the first milestone.

## Integration points

- Rusty: provide a single executable built from `relay/Cargo.toml`. With no arguments it must
  listen on both loopback addresses at port 9171. Other ports are selected with `--port PORT`,
  or with the documented `--listen ADDR` if `--help` lists that option instead.
  Tests on another port pass `--web DIR` pointing to the repository root. For multiple
  executables, name the relay `cortex-view-relay` or set `CORTEX_RELAY_BIN`.
- Webster: retain root `index.html`, the `?server=URL` parameter, and `window.cortex.state()`,
  `mode`, `seq()` and `errors`. The browser test observes text drawn on `canvas#stage`.
  If labels move to the DOM, mark each label element with `data-object-label` and use the object
  name as its text.

## Traceability

Based on [cortex-view-requirements.md](../docs/cortex-view-requirements.md), revision 6, and
[cortex-view-api.md](../docs/cortex-view-api.md). The browser test names below run once in each
browser.

| Requirement | First-milestone coverage |
|---|---|
| CV-UI-1 | Not in this milestone |
| CV-UI-2 | Not in this milestone |
| CV-UI-3 | Partial: `api-add`, `api-delete`, `browser-static`, `browser-file`, core add/delete |
| CV-UI-4 | Not in this milestone |
| CV-UI-5 | Not in this milestone |
| CV-UI-6 | Not in this milestone |
| CV-UI-7 | Not in this milestone |
| CV-UI-8 | Not in this milestone |
| CV-UI-9 | Not in this milestone |
| CV-UI-10 | Not in this milestone |
| CV-UI-11 | Not in this milestone |
| CV-UI-12 | Not in this milestone |
| CV-UI-13 | Not in this milestone |
| CV-UI-14 | Not in this milestone |
| CV-UI-15 | Partial: `api-delete`, `api-live`, browser tests and core tests |
| CV-UI-16 | Not in this milestone |
| CV-UI-17 | Not in this milestone |
| CV-UI-18 | Not in this milestone |
| CV-UI-19 | Not in this milestone |
| CV-UI-30 | Partial: live tests in Chromium, Firefox and WebKit; mobile not tested |
| CV-UI-31 | Not in this milestone |
| CV-UI-32 | Not in this milestone |
| CV-UI-33 | Not in this milestone |
| CV-UI-34 | Not in this milestone |
| CV-API-1 | Partial: `api-live` checks the relay's initial scene and changes sent to viewers |
| CV-API-2 | `api-add`, `api-delete` |
| CV-API-3 | `api-add`, `api-delete` |
| CV-API-4 | Not in this milestone |
| CV-API-5 | Partial: `loopback-default-IPv4`, `loopback-default-IPv6`; LAN not in this milestone |
| CV-API-6 | Partial: `api-add`, `api-delete`, `api-id-boundaries`, `browser-relay` |
| CV-API-7 | Not in this milestone |
| CV-API-8 | Not in this milestone |
| CV-API-9 | Not in this milestone |
| CV-API-10 | Not in this milestone |
| CV-API-11 | Not in this milestone |
| CV-API-12 | `api-live`, default IPv4/IPv6 loopback tests, static and file browser tests |
| CV-API-13 | Not in this milestone: current tests use `id`; by-name access is proposed |
| CV-API-14 | Not in this milestone |
| CV-API-15 | Not in this milestone |
| CV-API-16 | Not in this milestone |
| CV-API-17 | Not in this milestone |
| CV-API-19 | `api-curl-default`, `api-live` |
| CV-API-20 | Not in this milestone |
| CV-API-24 | Not in this milestone |
| CV-API-26 | Partial: `api-add-error`, `api-delete-error`, `api-add-existing` |
| CV-API-30 | Not in this milestone |
| CV-API-32 | Not in this milestone |
| CV-RLY-1 | Partial: `loopback-default`, all API object tests and browser tests |
| CV-RLY-2 | Partial: portable tests; run the suite on each target platform |
| CV-RLY-3 | Not in this milestone |
| CV-RLY-21 | Not in this milestone |
| CV-RLY-4 | `loopback-default`, default IPv4/IPv6 tests, `loopback-isolation` |
| CV-RLY-5 | Default IPv4/IPv6 tests, `loopback-isolation`, `loopback-custom` |
| CV-RLY-6 | Not in this milestone |
| CV-RLY-7 | Not in this milestone |
| CV-RLY-10 | Partial: `loopback-custom` selects another loopback port |
| CV-RLY-11 | Not in this milestone |
| CV-RLY-12 | Not in this milestone |
| CV-RLY-14 | Not in this milestone |
| CV-RLY-19 | Not in this milestone |
| CV-OBJ-1 | `api-add`, `api-curl-default`, `api-id-boundaries`, core add/delete |
| CV-OBJ-2 | Not in this milestone |
| CV-OBJ-3 | Not in this milestone |
| CV-OBJ-4 | Not in this milestone |
| CV-OBJ-5 | Partial: core motion test only |
| CV-OBJ-6 | Not in this milestone |
| CV-OBJ-7 | Partial: `api-add` stores a fixed position; core motion test |
| CV-OBJ-8 | Not in this milestone |
| CV-OBJ-9 | Not in this milestone |
| CV-OBJ-10 | Not in this milestone |
| CV-OBJ-11 | Not in this milestone |
| CV-OBJ-12 | Not in this milestone |
| CV-OBJ-13 | Not in this milestone |
| CV-OBJ-19 | Not in this milestone |
| CV-RPL-1 | Not in this milestone |
| CV-RPL-2 | Not in this milestone |
| CV-RPL-3 | Not in this milestone |
| CV-RPL-8 | Not in this milestone |
| CV-RPL-9 | Not in this milestone |
| CV-RPL-10 | Not in this milestone |
| CV-TST-1 | Partial: identifier limits and invalid-input checks; performance tests come later |
| CV-TST-2 | Partial: `api-add-error` invalid inputs and core validation; no randomized fuzzing |
| CV-TST-3 | Core tests and `tests/run-all.sh` for the first milestone |

## Ambiguities and limits

- CV-API-13 says objects are addressed by name, while the API uses an `id`; names need not be
  unique, and access by name is only proposed.
- CV-API-26 requires 409 for conflicting existing resources. The API specification defines a
  repeated object PUT as an update, while the first-milestone relay returns 409 because updates
  are deferred. `api-add-existing` accepts either behavior as long as only one object remains.
- CV-API-19 says requests use plain JSON; both API documents also allow JSON5. These tests send
  plain JSON.
- CV-RLY-5 can only be probed locally: the tests inspect listening sockets and try the computer's
  non-loopback addresses. A test from a second machine would be stronger.
- CV-RLY-2 and CV-UI-30 need real macOS and mobile devices for full verification.
- CV-RLY-10 leaves exact command-line flags to the implementation.
- CV-API-7, CV-API-8, CV-API-9, CV-API-11, CV-API-15 and CV-API-32 concern DTN time. The current
  API uses simulation seconds, and the handling of leap seconds remains open.
- CV-OBJ-13 specifies barycentric coordinates, while the current viewer is heliocentric.
- CV-UI-12 and CV-UI-13 require every nearby object's name to remain visible without overlap; the
  current viewer may hide colliding labels.
- CV-OBJ-9 and CV-OBJ-19 do not define a hardware baseline or the minimum frame rate for large
  scenes.
- CV-API-30 requires major.minor.patch versions, but the API documents report `0.2`.
- CV-RPL-8 and CV-RPL-9 depend on the missing `docs/cortex-view-replay.md`.
- CV-RLY-6, CV-RLY-7, CV-RLY-12, CV-RLY-14 and CV-RLY-19 are LAN features and do not yet define
  command-line options or authentication details.
- CV-API-1, CV-UI-18 and CV-UI-32 are descriptions. CV-RLY-21 is optional.
