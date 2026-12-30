# Cortex-View User Guide

2026/12/30

Version 0.1.0

Copyright (c) 2026 Drew Gislason

> Relay not built yet; steps follow the proposed CLI spec and will be confirmed when Rusty's relay
> lands.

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
cortex-view-relay v0.1.0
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
the current folder if that folder contains `index.html`.

The relay prints its startup message and runs in the foreground:

```text
cortex-view-relay v0.1.0
Mode: loopback
Listening on http://127.0.0.1:9171/
Listening on http://[::1]:9171/
Viewer: /Users/drew/cortex-view
Press Ctrl-C to stop.
```

Only this computer can connect to these addresses. Leave the relay running and open a second
terminal to check that it is listening:

```bash
lsof -nP -iTCP:9171 -sTCP:LISTEN
```

The output shows two `LISTEN` entries for the relay, one for `127.0.0.1:9171` and one for
`[::1]:9171`. Use this second terminal for the curl commands below.

To stop the relay, press Ctrl-C in its terminal. It prints `cortex-view-relay stopped.` and exits.
The relay keeps its objects only in memory, so each new start begins with an empty scene.

## 4 - Open the Viewer

Open <http://127.0.0.1:9171/> in Safari. Brave and DuckDuckGo work the same way. The status at the
top left shows **LIVE**, and a newly started relay gives an empty scene.

You can also open `index.html` directly. From the `cortex-view` root folder:

```bash
open -a Safari index.html
```

A file opened this way does not connect to the relay and shows the built-in solar system. Add the
relay port to the end of the address in the browser and press Return:

```text
file:///Users/drew/cortex-view/index.html?relay_port=9171
```

Keep your own file path. `?relay_port=9171` connects to `http://localhost:9171`. You can give the
full address instead with `?server=http://127.0.0.1:9171`. Both Brave and DuckDuckGo accept the
same parameters.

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
{"ok":true,"seq":1,"type":"object.put","id":"mars"}
```

`seq` counts the changes made since the relay started, so it is higher than 1 if you have already
made other changes.

Watch the browser. Without reloading, a red-orange planet appears with the label **Mars**, and the
view adjusts to show it.

## 6 - Delete the Object

Delete Mars using the same identifier:

```bash
curl -sS -X DELETE http://127.0.0.1:9171/api/objects/mars
```

The relay answers with HTTP `202 Accepted` and prints:

```json
{"ok":true,"seq":2,"type":"object.delete","id":"mars"}
```

Mars and its label disappear from the browser immediately, leaving the empty scene. Deleting the
same object again returns an error with the code `not_found`.

## 7 - Troubleshooting

**Port in use.** The relay exits with `Cannot listen on 127.0.0.1:9171: address already in use`.
Run `lsof -nP -iTCP:9171 -sTCP:LISTEN` to see which program has the port, and stop that program or
use the relay that is already running.

To check whether the relay answers over IPv6:

```bash
curl -sS -g 'http://[::1]:9171/api'
```

The `-g` option turns off curl's special meaning of square brackets.

**Page does not update.** Check that the status at the top left shows **LIVE**. If you opened
`index.html` as a file, make sure the address includes `?relay_port=9171`, or open
<http://127.0.0.1:9171/>. Check that curl returned `"ok":true`, then reload the page. If the relay
was started outside the repository root, start it again with `--web` pointing to that folder.

**Connection refused.** Curl prints `Failed to connect` when no relay is listening. Start the relay
as in section 3, and check that the URL uses port `9171`.
