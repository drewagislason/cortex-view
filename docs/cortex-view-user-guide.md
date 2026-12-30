# Cortex-View User Guide

2026/12/30

Version 0.1.0

Copyright (c) 2026 Drew Gislason

## 1 - Overview

Cortex-View is a browser display for the solar system and other objects in it. The cortex-view-relay
program serves the viewer page, receives commands from curl or Cortex-Sim, and sends each change to
the connected browsers. This guide covers milestone 1, adding and deleting objects.

## 2 - Build the Relay

You need Git and stable Rust, which includes Cargo (see <https://rustup.rs>). Clone the repository:

```bash
git clone https://github.com/drewagislason/cortex-view.git
cd cortex-view
```

If you already have a copy, run `git pull` in the `cortex-view` folder instead.

Build the relay and check its version:

```bash
cd relay
cargo build --release
cd ..
relay/target/release/cortex-view-relay --version
```

The binary is `cortex-view/relay/target/release/cortex-view-relay`. The last command prints:

```text
cortex-view-relay 0.1.0
```

Optionally, copy the binary to `~/bin`:

```bash
mkdir -p ~/bin
cp relay/target/release/cortex-view-relay ~/bin/
```

Add `--help` to list all command-line options.

## 3 - Run the Relay

From the `cortex-view` root folder, start the relay:

```bash
relay/target/release/cortex-view-relay --web .
```

If you copied the relay to `~/bin`, start it from the same folder with `cortex-view-relay --web .`.
The `--web` option names the folder containing `index.html` and `web/`. Without it, the relay uses
the current folder if that folder contains `index.html`. Otherwise, if the binary is still under
`relay/target/`, the relay uses the repository root that contains that binary.

The relay prints its startup message and runs in the foreground:

```text
cortex-view-relay 0.1.0 listening on http://127.0.0.1:9171 and http://[::1]:9171
serving the viewer from .
```

Only this computer can connect to these addresses. Leave the relay running and open a second
terminal to check that it is listening:

```bash
lsof -nP -iTCP:9171 -sTCP:LISTEN
```

The output shows two `LISTEN` entries for the relay, one for `127.0.0.1:9171` and one for
`[::1]:9171`. Use this second terminal for the curl commands below.

To stop the relay, press Ctrl-C in its terminal. The relay exits without printing a message.
The relay keeps its objects only in memory, so each new start begins with an empty scene.

## 4 - Open the Viewer

Open <http://127.0.0.1:9171/> in Safari. Brave and DuckDuckGo work the same way. The status at the
top left shows **LIVE**, and a newly started relay gives an empty scene.

You can also open `index.html` directly. From the `cortex-view` root folder:

```bash
open -a Safari index.html
```

A file opened this way connects automatically to `http://localhost:9171`, with no parameters needed
in its address. If the relay is not running, the page shows the built-in solar system and
**demo**, and retries every 2.5 seconds. Once the relay starts, the page connects and switches to
**LIVE** by itself. If the relay stops later, the page shows **reconnecting…** and reloads the
scene when the relay is back.

To use a relay started on another port, for example with `--port 9271`, add the port to the end of
the address in the browser and press Return:

```text
file:///Users/drew/cortex-view/index.html?relay_port=9271
```

Keep your own file path. `?relay_port=9271` connects to `http://localhost:9271`. The port must be a
whole number from 1 to 65535; otherwise the page shows an error and does not connect. You can give
the full address instead with `?server=http://127.0.0.1:9271`. If both are given, `?server=` wins.
Both Brave and DuckDuckGo accept the same parameters. The parameters `?replay=` and `?poll=` use a
replay or a command file instead of the live relay, and they take precedence over `?server=` and
`?relay_port=`.

Safari note: Safari blocks an HTTPS page from connecting to a plain HTTP relay, and may block a
`file://` page too. If a directly opened file does not show **LIVE**, use <http://127.0.0.1:9171/>.

## 5 - Add an Object

Add Mars with a label. The last part of the URL, `mars`, is the object's identifier. The position is
in astronomical units (AU):

```bash
curl -sS -X PUT http://127.0.0.1:9171/api/objects/mars \
  -H 'Content-Type: application/json' \
  --data-binary '{"kind":"planet","name":"Mars","label":"Mars",
    "color":"#ff7b5c","radius_hint":12,"pos":{"x":1.524,"y":0,"z":0}}'
```

The relay answers with HTTP `202 Accepted` and prints:

```json
{"id":"mars","ok":true,"seq":1,"type":"object.put"}
```

`seq` counts the changes made since the relay started, so it is higher than 1 if you have already
made other changes. This milestone can only add and delete objects. If you add an object whose
identifier already exists, the relay returns HTTP `409 Conflict` with the error code
`already_exists` and keeps the existing object.

Watch the browser. Without reloading, a red-orange planet appears with the label **Mars**, and the
view adjusts to show it.

## 6 - Delete the Object

Delete Mars using the same identifier:

```bash
curl -sS -X DELETE http://127.0.0.1:9171/api/objects/mars
```

The relay answers with HTTP `202 Accepted` and prints:

```json
{"id":"mars","ok":true,"seq":2,"type":"object.delete"}
```

Mars and its label disappear from the browser immediately, leaving the empty scene. Deleting the
same object again returns HTTP `404 Not Found` with the error code `not_found`.

## 7 - Troubleshooting

**Port in use.** The relay exits with a message like this:

```text
cortex-view-relay: cannot listen on 127.0.0.1:9171: Address already in use (os error ...)
```

The number inside `(os error ...)` depends on the operating system.
Run `lsof -nP -iTCP:9171 -sTCP:LISTEN` to see which program has the port, and stop that program or
use the relay that is already running.

To check whether the relay answers over IPv6:

```bash
curl -sS -g 'http://[::1]:9171/api'
```

The `-g` option turns off curl's special meaning of square brackets.

**Page does not update.** Check that the status at the top left shows **LIVE**. The relay runs on
port `9171` unless you start it with `--port`. A `file://` copy of `index.html` connects to
`http://localhost:9171` automatically; open it with no parameters after `index.html`. If you started
the relay on another port, add `?relay_port=` and that port to the address. Remove any `?replay=`
or `?poll=` parameters, because those modes do not show live changes. You can also open
<http://127.0.0.1:9171/>. If the page was opened before the relay started, wait a few seconds for it
to connect automatically. Check that curl returned `"ok":true`, then reload the page. If the page
or its script files are missing because the relay serves the wrong folder, start it again with
`--web` pointing to the repository root.

**Connection refused.** Curl prints `Failed to connect` when no relay is listening. Start the relay
as in section 3, and check that the URL uses port `9171`.
