mod app;
mod cache;
mod config;
mod jobs;
mod kv;
mod riapi;
mod security;
mod server;
mod source;
mod transform;
mod types;

use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use tracing::level_filters::LevelFilter;
use tracing_appender::non_blocking::NonBlockingBuilder;

// musl's allocator serializes threads; image work allocates on all of them.
#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// CONSOLA_LEVEL keeps the numbers of the logger it was named after.
fn log_level(level: u64) -> LevelFilter {
    match level {
        0 => LevelFilter::ERROR,
        1 => LevelFilter::WARN,
        2 | 3 => LevelFilter::INFO,
        4 => LevelFilter::DEBUG,
        _ => LevelFilter::TRACE,
    }
}

fn run() -> Result<(), String> {
    let config = config::Config::from_env(|name| std::env::var(name).ok())?;
    // A thread of its own writes the log, and drops lines before a request waits for it. The guard
    // lives until the runtime is down, so that the last lines are written.
    let (log, _guard) = NonBlockingBuilder::default()
        .lossy(true)
        .buffered_lines_limit(4096)
        .finish(std::io::stdout());
    tracing_subscriber::fmt()
        .with_max_level(log_level(config.log_level))
        .with_ansi(false)
        .with_writer(log)
        .init();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let served = runtime.block_on(async {
        let app = Arc::new(app::App::new(config)?);
        server::serve(app).await.map_err(|e| e.to_string())
    });
    // A transform still running on the blocking pool must not delay the exit.
    runtime.shutdown_timeout(Duration::from_millis(500));
    served
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

/// An empty directory for one test.
#[cfg(test)]
fn test_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("images-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("test dir");
    dir
}
