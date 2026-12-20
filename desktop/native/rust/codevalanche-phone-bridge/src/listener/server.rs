//! The socket: bind, accept, serve HTTP/1.1 (over TLS when there is an
//! identity), and close everything on stop.
//!
//! Port of `bridge.server.listen(port, host)` / `server.close()` +
//! `closeAllConnections()` in host.mjs, with the Node defaults made explicit:
//! a header deadline (Node `headersTimeout`, 60 s) and a whole-request deadline
//! (Node `requestTimeout`, 300 s, for receiving the request body). Added here:
//! a TLS handshake deadline and a cap on open connections, so a peer on the
//! Wi-Fi cannot hold sockets open for free.

use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::Request;
use hyper_util::rt::{TokioIo, TokioTimer};
use rustls::ServerConfig;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::Sleep;
use tokio_rustls::TlsAcceptor;

use super::handler::{
    internal_error_response, BoxError, BridgeHandler, BridgeResponse, ConnectionInfo,
};

/// Deadlines and caps for one listener.
#[derive(Debug, Clone, Copy)]
pub struct ListenerLimits {
    /// Time to receive a request's headers, and the idle allowance between
    /// keep-alive requests (Node `headersTimeout`).
    pub header_read_timeout: Duration,
    /// Time to receive a whole request body (Node `requestTimeout`).
    pub request_timeout: Duration,
    /// Time for a TLS client to finish its handshake.
    pub tls_handshake_timeout: Duration,
    /// Open connections at once; a new one past this is closed unanswered.
    pub max_connections: usize,
}

impl Default for ListenerLimits {
    fn default() -> Self {
        Self {
            header_read_timeout: Duration::from_secs(60),
            request_timeout: Duration::from_secs(300),
            tls_handshake_timeout: Duration::from_secs(10),
            max_connections: 512,
        }
    }
}

/// Where and how to listen.
#[derive(Clone)]
pub struct ListenerConfig {
    pub host: IpAddr,
    /// 0 asks the system for a free port (tests); the runtime refuses 0.
    pub port: u16,
    pub tls: Option<Arc<ServerConfig>>,
    pub limits: ListenerLimits,
}

/// Why a bind failed, in host.mjs's vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BindError {
    /// `EADDRINUSE`: another process is on the port.
    PortInUse,
    /// Anything else (a reserved port, a missing address, no permission).
    Failed(io::ErrorKind),
}

impl BindError {
    fn from_io(error: &io::Error) -> Self {
        if error.kind() == io::ErrorKind::AddrInUse {
            Self::PortInUse
        } else {
            Self::Failed(error.kind())
        }
    }
}

/// A live listener. Dropping it closes the socket and every connection too;
/// `stop` does the same and waits until they are all gone.
pub struct RunningListener {
    local_addr: SocketAddr,
    shutdown: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl RunningListener {
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Close the listening socket and every open connection, in-flight or
    /// idle (`server.close()` + `closeAllConnections()`), and wait for it.
    pub async fn stop(mut self) {
        let _ = self.shutdown.send(true);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for RunningListener {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
        if let Some(task) = self.task.take() {
            // Aborting the accept task drops its JoinSet, which aborts every
            // connection task with it: no socket outlives its listener.
            task.abort();
        }
    }
}

/// Bind and start serving. Must be called inside a tokio runtime.
pub async fn bind(
    config: ListenerConfig,
    handler: Arc<dyn BridgeHandler>,
) -> Result<RunningListener, BindError> {
    let listener = TcpListener::bind(SocketAddr::new(config.host, config.port))
        .await
        .map_err(|error| BindError::from_io(&error))?;
    let local_addr = listener
        .local_addr()
        .map_err(|error| BindError::from_io(&error))?;
    let (shutdown, signal) = watch::channel(false);
    let task = tokio::spawn(accept_loop(listener, config, handler, signal));
    Ok(RunningListener {
        local_addr,
        shutdown,
        task: Some(task),
    })
}

async fn accept_loop(
    listener: TcpListener,
    config: ListenerConfig,
    handler: Arc<dyn BridgeHandler>,
    mut signal: watch::Receiver<bool>,
) {
    let acceptor = config.tls.clone().map(TlsAcceptor::from);
    let slots = Arc::new(Semaphore::new(config.limits.max_connections.max(1)));
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            changed = signal.changed() => {
                if changed.is_err() || *signal.borrow() {
                    break;
                }
            }
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept() => {
                let Ok((stream, remote)) = accepted else {
                    // A failed accept (the peer reset before we got to it, or
                    // the process is out of handles) is not fatal to the port.
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    continue;
                };
                let Ok(permit) = Arc::clone(&slots).try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let local = stream.local_addr().unwrap_or(SocketAddr::new(config.host, 0));
                let _ = stream.set_nodelay(true);
                let handler = Arc::clone(&handler);
                let acceptor = acceptor.clone();
                let limits = config.limits;
                connections.spawn(async move {
                    let _permit = permit;
                    serve_connection(stream, remote, local, acceptor, handler, limits).await;
                });
            }
        }
    }
    // The listening socket closes first, then every connection.
    drop(listener);
    connections.shutdown().await;
}

async fn serve_connection(
    stream: TcpStream,
    remote: SocketAddr,
    local: SocketAddr,
    acceptor: Option<TlsAcceptor>,
    handler: Arc<dyn BridgeHandler>,
    limits: ListenerLimits,
) {
    match acceptor {
        Some(acceptor) => {
            let Ok(Ok(stream)) =
                tokio::time::timeout(limits.tls_handshake_timeout, acceptor.accept(stream)).await
            else {
                return;
            };
            let info = ConnectionInfo {
                remote,
                local,
                tls: true,
            };
            serve_http(stream, info, handler, limits).await;
        }
        None => {
            let info = ConnectionInfo {
                remote,
                local,
                tls: false,
            };
            serve_http(stream, info, handler, limits).await;
        }
    }
}

async fn serve_http<S>(
    stream: S,
    info: ConnectionInfo,
    handler: Arc<dyn BridgeHandler>,
    limits: ListenerLimits,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let service = service_fn(move |request: Request<Incoming>| {
        let handler = Arc::clone(&handler);
        async move {
            Ok::<BridgeResponse, std::convert::Infallible>(
                dispatch(handler, request, info, limits.request_timeout).await,
            )
        }
    });
    let _ = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(limits.header_read_timeout)
        .keep_alive(true)
        .serve_connection(TokioIo::new(stream), service)
        .await;
}

/// Run one request on its own task: a handler that panics answers 500
/// (`safeHandleRequest`) instead of killing the connection mid-protocol.
async fn dispatch(
    handler: Arc<dyn BridgeHandler>,
    request: Request<Incoming>,
    info: ConnectionInfo,
    request_timeout: Duration,
) -> BridgeResponse {
    let mut request = request.map(|body| {
        DeadlineBody {
            inner: body,
            deadline: Box::pin(tokio::time::sleep(request_timeout)),
        }
        .boxed()
    });
    request.extensions_mut().insert(info);
    match tokio::spawn(handler.handle(request)).await {
        Ok(response) => response,
        Err(_) => internal_error_response(),
    }
}

/// The request body with Node's `requestTimeout`: past the deadline the body
/// fails, which the bounded readers turn into a dropped request.
struct DeadlineBody {
    inner: Incoming,
    deadline: Pin<Box<Sleep>>,
}

#[derive(Debug)]
struct RequestTimedOut;

impl std::fmt::Display for RequestTimedOut {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("request_timeout")
    }
}

impl std::error::Error for RequestTimedOut {}

impl Body for DeadlineBody {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
        if self.deadline.as_mut().poll(context).is_ready() {
            return Poll::Ready(Some(Err(Box::new(RequestTimedOut))));
        }
        Pin::new(&mut self.inner)
            .poll_frame(context)
            .map(|frame| frame.map(|result| result.map_err(|error| Box::new(error) as BoxError)))
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}
