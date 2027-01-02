//! The listener: HTTP/1.1 only, with the peer address, timeouts and graceful shutdown.

use std::io;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::Arc;
use std::time::Duration;

use axum::{Extension, Router};
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::graceful::GracefulShutdown;
use hyper_util::service::TowerToHyperService;
use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};
use tokio_io_timeout::TimeoutStream;

use crate::app::{self, App, Peer};

// Covers idle keep-alive connections too.
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
// A client that takes no byte of its response for this long is dropped.
const WRITE_STALL_TIMEOUT: Duration = Duration::from_secs(30);
// A `kv.db` that another process has locked must not keep this one past `docker stop`.
const SAVE_TIMEOUT: Duration = Duration::from_millis(500);
/// With `SAVE_TIMEOUT` and `main`'s half second for the runtime, the exit takes at most 9 seconds:
/// `docker stop` kills after 10.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(8000);

async fn listen(port: u16) -> io::Result<TcpListener> {
    // Linux's `[::]` also takes IPv4 unless the host sets net.ipv6.bindv6only.
    match TcpListener::bind((Ipv6Addr::UNSPECIFIED, port)).await {
        Ok(listener) => Ok(listener),
        Err(e) => {
            tracing::warn!(target: "app", "IPv6 unavailable, listening on IPv4 only: {e}");
            TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await
        }
    }
}

/// Serves until SIGINT or SIGTERM, then lets open requests and running jobs finish.
pub async fn serve(app: Arc<App>) -> io::Result<()> {
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let listener = listen(app.config.port).await?;
    let router = Router::new().fallback(app::handle).with_state(app.clone());
    let graceful = GracefulShutdown::new();
    tracing::info!(target: "app", "Images app listening on port {}", app.config.port);
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            _ = terminate.recv() => break,
            _ = interrupt.recv() => break,
        };
        let (stream, peer) = match accepted {
            Ok(accepted) => accepted,
            Err(e) => {
                // Out of descriptors or a reset handshake: wait, do not spin or exit.
                tracing::warn!(target: "app", "accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let service = router
            .clone()
            .layer(Extension(Peer(peer.ip().to_canonical())));
        let mut stream = TimeoutStream::new(stream);
        stream.set_write_timeout(Some(WRITE_STALL_TIMEOUT));
        let connection = http1::Builder::new()
            .timer(TokioTimer::new())
            .header_read_timeout(HEADER_READ_TIMEOUT)
            .serve_connection(
                TokioIo::new(Box::pin(stream)),
                TowerToHyperService::new(service),
            );
        let connection = graceful.watch(connection);
        tokio::spawn(async move {
            if let Err(e) = connection.await {
                tracing::debug!(target: "app", "connection from {} ended: {e}", peer.ip());
            }
        });
    }
    drop(listener);
    tracing::info!(target: "app", "Stopping: finishing open requests");
    let _ = tokio::time::timeout(SHUTDOWN_TIMEOUT, async {
        tokio::join!(graceful.shutdown(), app.jobs.stop());
        // Both may have started uploads.
        app.flush().await;
    })
    .await;
    // Here, so that it also runs when the time above ran out.
    if tokio::time::timeout(SAVE_TIMEOUT, app.save())
        .await
        .is_err()
    {
        tracing::warn!(target: "app", "the last save did not finish in time");
    }
    Ok(())
}
