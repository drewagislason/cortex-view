# cortex-view-relay

Copyright (c) 2026 Drew Gislason

The Cortex-View relay: a small Rust HTTP server that holds the scene, accepts REST commands from
curl, and forwards every change to browsers over Server-Sent Events. Version 0.1.0 is the first
milestone: loopback only, adding and deleting objects, plus snapshots and the live event stream.
The API is defined in [docs/cortex-view-api.md](../docs/cortex-view-api.md).

## Build and run

```bash
cd relay
cargo build --release
./target/release/cortex-view-relay
```

The relay listens on `127.0.0.1:9171` and `[::1]:9171`. If either address cannot be bound (for
example the port is in use), it prints the address and exits; it never picks another port.

| Option | Meaning |
|---|---|
| `--port PORT` | Port on both loopback addresses (default 9171) |
| `--web DIR` | Directory served at `/` (see "Static files" below) |
| `--version` | Print the version |
| `--help` | Print usage |

## Static files

By default the relay serves the current directory if it contains `index.html`. Otherwise, if the
binary lives under `relay/target/`, it serves the repository root (the parent of `relay/`). If
neither applies, it serves the current directory. `--web DIR` overrides this.

## Try it

```bash
curl -sS -X PUT http://localhost:9171/api/objects/mars \
  --data-binary '{"kind":"planet","name":"Mars","pos":{"x":1.524,"y":0}}'
curl -sS -N http://localhost:9171/api/events
curl -sS -X DELETE http://localhost:9171/api/objects/mars
```

Open `http://localhost:9171/` in a browser, or open `index.html` as a file with
`?server=http://localhost:9171`.

## Milestone limits

* `PUT /api/objects/{id}` on an existing object returns 409 `already_exists`; modifying objects
  comes later.
* LAN mode, passwords, clock, links, images, batches and state restore are not implemented yet.
  Unimplemented `/api` endpoints return 404 `not_found`.

## Tests

```bash
cd relay
cargo test
```
