// Copyright (c) 2026 Drew Gislason

//! cortex-view-relay: the Cortex-View relay.
//!
//! The relay is a small HTTP server. It holds the scene (the objects shown by Cortex-View),
//! accepts REST commands from curl or Cortex-Sim, and forwards every change to the browsers
//! over Server-Sent Events (`GET /api/events`). It also serves the static viewer
//! (`index.html` and `web/`).
//!
//! This version is the first milestone: loopback only, adding and deleting objects.
//!
//! Modules:
//!
//! * [`http`]: listeners, request parsing, routing, CORS, static files and the event stream.
//! * [`scene`]: the objects, validation, sequence numbers and snapshots.
//! * [`json5`]: turns JSON5 request bodies into strict JSON.

#![warn(missing_docs)]

pub mod http;
pub mod json5;
pub mod scene;
