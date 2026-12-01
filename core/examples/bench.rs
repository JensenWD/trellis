//! Times repository loading. Read-only.
//!   cargo run --release -p trellis-core --example bench -- /path/to/repo
use serde_json::json;
use std::time::Instant;
use trellis_core::dispatch;

fn median_ms(runs: usize, mut f: impl FnMut()) -> f64 {
    let mut times: Vec<f64> = (0..runs)
        .map(|_| {
            let t = Instant::now();
            f();
            t.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    times[times.len() / 2]
}

fn main() {
    let repo = std::env::args().nth(1).expect("usage: bench <repo>");
    let call = |cmd: &str, args: serde_json::Value| dispatch(cmd, &args);
    let supports = |cmd: &str, args: serde_json::Value| call(cmd, args).is_ok();

    let full = median_ms(15, || {
        call("resolve", json!({ "path": repo })).unwrap();
        call("snapshot", json!({ "root": repo, "limit": 3000 })).unwrap();
    });
    println!("{full:8.2} ms  full load (resolve + complete snapshot)");

    if supports("cached", json!({ "path": repo })) {
        let fast = median_ms(15, || {
            call("snapshot", json!({ "root": repo, "limit": 400, "fast": true })).unwrap();
        });
        println!("{fast:8.2} ms  first paint, cold (fast snapshot, no cache)");
        let cached = median_ms(200, || {
            call("cached", json!({ "path": repo })).unwrap();
        });
        println!("{cached:8.2} ms  first paint, cached (reopen)");
    }
}
