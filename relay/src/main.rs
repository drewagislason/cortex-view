// Copyright (c) 2026 Drew Gislason

//! Command-line entry point of cortex-view-relay.

#![warn(missing_docs)]

use std::path::PathBuf;
use std::process::ExitCode;

use cortex_view_relay::http::{Config, serve};

const USAGE: &str = "usage: cortex-view-relay [--port PORT] [--web DIR] [--version] [--help]

  --port PORT  TCP port on 127.0.0.1 and [::1] (default 9171)
  --web DIR    directory served at / (default: the current directory if it has
               index.html, otherwise the parent of the relay/ folder)
  --version    print the version and exit
  --help       print this help and exit
";

/// Picks the default web root: the current directory if it contains `index.html`,
/// otherwise the repository root when the executable lives under `relay/target/...`.
fn default_web_root() -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    if cwd.join("index.html").is_file() {
        return cwd;
    }
    if let Ok(exe) = std::env::current_exe() {
        // .../relay/target/<profile>/cortex-view-relay -> .../
        let mut dir = exe.parent();
        while let Some(d) = dir {
            if d.file_name().is_some_and(|n| n == "relay") {
                if let Some(parent) = d.parent()
                    && parent.join("index.html").is_file()
                {
                    return parent.to_path_buf();
                }
                break;
            }
            dir = d.parent();
        }
    }
    cwd
}

fn main() -> ExitCode {
    let mut port: u16 = 9171;
    let mut web: Option<PathBuf> = None;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--help" | "-h" => {
                print!("{USAGE}");
                return ExitCode::SUCCESS;
            }
            "--version" | "-V" => {
                println!("cortex-view-relay {}", env!("CARGO_PKG_VERSION"));
                return ExitCode::SUCCESS;
            }
            "--port" | "--web" => {
                let Some(v) = args.get(i + 1) else {
                    eprintln!("cortex-view-relay: {} needs a value\n{USAGE}", args[i]);
                    return ExitCode::from(2);
                };
                if args[i] == "--port" {
                    match v.parse::<u16>() {
                        Ok(p) if p > 0 => port = p,
                        _ => {
                            eprintln!("cortex-view-relay: bad port '{v}' (1-65535)");
                            return ExitCode::from(2);
                        }
                    }
                } else {
                    web = Some(PathBuf::from(v));
                }
                i += 1;
            }
            other => {
                eprintln!("cortex-view-relay: unknown option '{other}'\n{USAGE}");
                return ExitCode::from(2);
            }
        }
        i += 1;
    }
    let web_root = web.unwrap_or_else(default_web_root);
    if !web_root.join("index.html").is_file() {
        eprintln!(
            "cortex-view-relay: warning: no index.html in {}; the API still works",
            web_root.display()
        );
    }
    match serve(&Config { port, web_root }) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("cortex-view-relay: {e}");
            ExitCode::FAILURE
        }
    }
}
