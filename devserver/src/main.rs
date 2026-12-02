//! Development server: serves the built frontend and exposes the same core
//! dispatch as the desktop app over HTTP, so the UI can be driven in an
//! ordinary browser. Binds to 127.0.0.1 only and is not part of the app.
//!
//!   trellis-devserver [--port 5198] [--fixture <dir>]
//!
//! `--fixture` (re)creates a throwaway demo repository in <dir> and prints the
//! URL that opens it.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tiny_http::{Header, Method, Response, Server};

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("json") => "application/json",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let value_of = |flag: &str| {
        args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).cloned()
    };
    let port = value_of("--port").unwrap_or_else(|| "5198".into());
    let dist = PathBuf::from(value_of("--dist").unwrap_or_else(|| "dist".into()));

    let mut open = String::new();
    if let Some(dir) = value_of("--fixture") {
        let dir = PathBuf::from(dir);
        // Only ever replace a previous fixture; never delete an arbitrary directory.
        let is_fixture = dir.join("origin.git").is_dir() && dir.join("work").is_dir();
        let is_empty = std::fs::read_dir(&dir).map(|mut d| d.next().is_none()).unwrap_or(true);
        if is_fixture {
            let _ = std::fs::remove_dir_all(&dir);
        } else if !is_empty {
            eprintln!(
                "{} exists and is not a Trellis fixture; choose an empty or new directory.",
                dir.display()
            );
            std::process::exit(1);
        }
        match trellis_core::fixture::build(&dir) {
            Ok(work) => open = format!("?repo={}", work.display()),
            Err(e) => {
                eprintln!("Could not build fixture: {e}");
                std::process::exit(1);
            }
        }
    }

    // What connecting an agent makes its hooks run: the `trellis` tool
    // built next to this server (TRELLIS_HOOK_PROGRAM names another).
    let tool = std::env::var_os("TRELLIS_HOOK_PROGRAM").map(PathBuf::from).or_else(|| {
        let exe = std::env::current_exe().ok()?;
        Some(exe.with_file_name(if cfg!(windows) { "trellis.exe" } else { "trellis" }))
    });
    if let Some(tool) = tool.filter(|t| t.is_file()) {
        trellis_core::connect::set_hook_program(tool);
    }

    let server = Server::http(format!("127.0.0.1:{port}")).expect("port is free");
    println!("Trellis dev server: http://127.0.0.1:{port}/{open}");

    for mut request in server.incoming_requests() {
        let url = request.url().split('?').next().unwrap_or("/").to_string();
        if request.method() == &Method::Post && url == "/invoke" {
            // Only this server's own page may issue commands.
            let own = [format!("http://127.0.0.1:{port}"), format!("http://localhost:{port}")];
            let foreign = request
                .headers()
                .iter()
                .find(|h| h.field.equiv("Origin"))
                .is_some_and(|h| !own.iter().any(|o| o == h.value.as_str()));
            // Refuse rebinding (unexpected Host) and simple cross-site form posts
            // (which cannot send a JSON content type without a preflight).
            let header_is = |name: &'static str, ok: &dyn Fn(&str) -> bool| {
                request.headers().iter().find(|h| h.field.equiv(name)).is_some_and(|h| ok(h.value.as_str()))
            };
            let hosts = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
            let good_host = header_is("Host", &|v| hosts.iter().any(|h| h == v));
            let json = header_is("Content-Type", &|v| v.starts_with("application/json"));
            if foreign || !good_host || !json {
                let _ = request.respond(Response::from_string("Forbidden").with_status_code(403));
                continue;
            }
            let mut body = String::new();
            let _ = request.as_reader().read_to_string(&mut body);
            let reply = match serde_json::from_str::<Value>(&body) {
                Ok(msg) => {
                    let cmd = msg.get("cmd").and_then(Value::as_str).unwrap_or_default();
                    let args = msg.get("args").cloned().unwrap_or(json!({}));
                    match trellis_core::dispatch(cmd, &args) {
                        Ok(value) => json!({ "ok": true, "value": value }),
                        Err(error) => json!({ "ok": false, "error": error }),
                    }
                }
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            };
            let response = Response::from_string(reply.to_string())
                .with_header(header("Content-Type", "application/json"));
            let _ = request.respond(response);
            continue;
        }

        let rel = url.trim_start_matches('/');
        let rel = if rel.is_empty() { "index.html" } else { rel };
        // Resolve symlinks and `..`, then require the result to stay inside dist.
        let file = std::fs::canonicalize(dist.join(rel)).unwrap_or_default();
        let inside = std::fs::canonicalize(&dist).is_ok_and(|root| file.starts_with(root));
        match std::fs::read(&file) {
            Ok(bytes) if inside => {
                let response = Response::from_data(bytes)
                    .with_header(header("Content-Type", content_type(&file)))
                    .with_header(header("Cache-Control", "no-store"));
                let _ = request.respond(response);
            }
            _ => {
                let _ = request.respond(Response::from_string("Not found").with_status_code(404));
            }
        }
    }
}
