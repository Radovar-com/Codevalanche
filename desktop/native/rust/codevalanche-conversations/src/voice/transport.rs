//! Native TLS broker around the existing downloader; it retains Range and publication.
use super::{
    catalog::Asset,
    fs,
    outbound::{self, Kind},
};
use crate::{Error, Result};
use codevalanche_voice::transcription::{
    HttpResponse, PreparedRequest, Transport, TransportFailure,
};
use futures_util::StreamExt;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
fn runtime() -> &'static tokio::runtime::Runtime {
    static R: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    R.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("native voice HTTP runtime")
    })
}
async fn cancelled(signal: &AtomicBool) {
    while !signal.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(10)).await
    }
}
pub struct NativeTransport;
impl Transport for NativeTransport {
    fn post(
        &mut self,
        request: &PreparedRequest,
        signal: &AtomicBool,
    ) -> std::result::Result<HttpResponse, TransportFailure> {
        if signal.load(Ordering::Acquire) {
            return Err(TransportFailure::Aborted);
        }
        std::thread::scope(|scope| {
            scope.spawn(||runtime().block_on(async{
        let operation=async{
            let boundary=format!("codevalanche-voice-{}",uuid::Uuid::new_v4().simple());let body=request.encode_multipart(&boundary).map_err(|_|TransportFailure::Unavailable)?;let mut headers=request.headers.clone();headers.push(("content-type".into(),format!("multipart/form-data; boundary={boundary}")));
            let checked=outbound::send(&request.url,reqwest::Method::POST,headers,Some(body),Kind::Speech,request.follow_redirects).await?;let response=checked.response;
            if response.content_length().is_some_and(|n|n>1024*1024){return Err(TransportFailure::Unavailable)}let status=response.status().as_u16();let mut stream=response.bytes_stream();let mut body=Vec::new();
            while let Some(chunk)=tokio::time::timeout(Duration::from_secs(30),stream.next()).await.map_err(|_|TransportFailure::Unavailable)?{let chunk=chunk.map_err(|_|TransportFailure::Unavailable)?;if body.len().saturating_add(chunk.len())>1024*1024{return Err(TransportFailure::Unavailable)}body.extend_from_slice(&chunk)}Ok(HttpResponse{status,body})};
        tokio::select!{_ = cancelled(signal)=>Err(TransportFailure::Aborted), result=tokio::time::timeout(Duration::from_millis(request.timeout_ms.min(120_000)),operation)=>result.unwrap_or(Err(TransportFailure::Aborted))}
    })).join().unwrap_or(Err(TransportFailure::Unavailable))
        })
    }
}
pub fn probe(url: &str, timeout: Duration, signal: &AtomicBool) -> Result<bool> {
    if signal.load(Ordering::Acquire) {
        return Ok(false);
    }
    Ok(std::thread::scope(|scope| {
        scope.spawn(||runtime().block_on(async{
        let operation=async{outbound::send(url,reqwest::Method::GET,vec![],None,Kind::Loopback,false).await.is_ok()};
        tokio::select!{_ = cancelled(signal)=>false,result=tokio::time::timeout(timeout,operation)=>result.unwrap_or(false)}
    })).join().unwrap_or(false)
    }))
}
fn transfer_error(message: impl Into<String>) -> Error {
    Error::new(500, "transfer-failed", message)
}
fn bounded_line(reader: &mut BufReader<TcpStream>) -> Result<String> {
    let mut bytes = Vec::new();
    (&mut *reader).take(8193).read_until(b'\n', &mut bytes)?;
    if bytes.len() > 8192 || !bytes.ends_with(b"\r\n") {
        return Err(transfer_error(
            "Native voice download header is malformed or oversized.",
        ));
    }
    String::from_utf8(bytes)
        .map_err(|_| transfer_error("Native voice download header is not UTF-8."))
}
fn serve(
    mut socket: TcpStream,
    key: &str,
    asset: &Asset,
    signal: &AtomicBool,
    relay_stop: &AtomicBool,
    deadline: Instant,
) -> Result<()> {
    // Winsock accepts inherit the listener's nonblocking mode. This broker
    // uses bounded blocking header/writes and must reset that mode explicitly.
    socket.set_nonblocking(false)?;
    socket.set_read_timeout(Some(Duration::from_secs(5)))?;
    socket.set_write_timeout(Some(Duration::from_secs(1)))?;
    let mut reader = BufReader::new(socket.try_clone()?);
    let first = bounded_line(&mut reader)?;
    if first.len() > 8192 {
        return Err(transfer_error(
            "Native voice download request is oversized.",
        ));
    }
    let mut words = first.split_whitespace();
    let method = words.next().unwrap_or("");
    let path = words.next().unwrap_or("");
    if !["GET", "HEAD"].contains(&method) || path != format!("/{key}") {
        socket.write_all(
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )?;
        return Ok(());
    }
    let mut headers = Vec::new();
    let mut size = first.len();
    loop {
        let line = bounded_line(&mut reader)?;
        size += line.len();
        if size > 64 * 1024 {
            return Err(transfer_error(
                "Native voice download headers are oversized.",
            ));
        }
        if line == "\r\n" {
            break;
        }
        if line.is_empty() {
            return Err(transfer_error(
                "Native voice download request was truncated.",
            ));
        }
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| transfer_error("Native voice download header is malformed."))?;
        if ["range", "if-range"]
            .iter()
            .any(|n| name.eq_ignore_ascii_case(n))
        {
            headers.push((name.to_owned(), value.trim().to_owned()))
        }
    }
    runtime().block_on(async{
        let operation=async{
            let checked=outbound::send(&asset.url,if method=="HEAD"{reqwest::Method::HEAD}else{reqwest::Method::GET},headers,None,Kind::Artifact{loopback_fixture:asset.url.starts_with("http://")},true).await.map_err(|_|transfer_error("Speech model transfer failed."))?;let response=checked.response;let status=response.status().as_u16();let phrase=response.status().canonical_reason().unwrap_or("Download");let length=response.content_length();write!(socket,"HTTP/1.1 {status} {phrase}\r\nConnection: close\r\n")?;
            for name in ["content-length","content-range","accept-ranges","etag","last-modified","content-type"]{if let Some(value)=response.headers().get(name).and_then(|v|v.to_str().ok()){write!(socket,"{name}: {value}\r\n")?;}}
            let chunked=length.is_none();if chunked{socket.write_all(b"Transfer-Encoding: chunked\r\n")?}socket.write_all(b"\r\n")?;
            if method=="HEAD"{return Ok(())}let mut stream=response.bytes_stream();while let Some(chunk)=tokio::time::timeout(Duration::from_secs(60),stream.next()).await.map_err(|_|transfer_error("Speech model body idle deadline exceeded."))?{let chunk=chunk.map_err(|e|transfer_error(e.to_string()))?;if chunked{write!(socket,"{:x}\r\n",chunk.len())?}socket.write_all(&chunk)?;if chunked{socket.write_all(b"\r\n")?;}}if chunked{socket.write_all(b"0\r\n\r\n")?}Ok(())
        };
        let remaining=deadline.saturating_duration_since(Instant::now());tokio::select!{_ = cancelled(signal)=>Err(Error::new(409,"canceled","Voice download canceled.")),_ = cancelled(relay_stop)=>Err(transfer_error("Native downloader settled.")),result=tokio::time::timeout(remaining,operation)=>result.unwrap_or_else(|_|Err(transfer_error("Voice download deadline exceeded.")))}
    })
}
pub fn download_verified(
    asset: &Asset,
    staging: &Path,
    destination: &Path,
    signal: &AtomicBool,
    progress: &dyn Fn(u64),
) -> Result<()> {
    if signal.load(Ordering::Acquire) {
        return Err(Error::new(409, "canceled", "Voice download canceled."));
    }
    if !staging.is_absolute()
        || !destination.is_absolute()
        || asset.bytes == 0
        || asset.sha256.len() != 64
    {
        return Err(transfer_error("Invalid voice download contract."));
    }
    let url =
        url::Url::parse(&asset.url).map_err(|_| transfer_error("Invalid voice asset URL."))?;
    if url.scheme() != "https"
        && !(url.scheme() == "http"
            && url.host_str().is_some_and(|h| {
                h == "localhost"
                    || h.parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback())
            }))
    {
        return Err(transfer_error(
            "Voice model downloads require HTTPS or an explicit loopback fixture.",
        ));
    }
    fs::ensure(staging)?;
    if let Some(parent) = destination.parent() {
        fs::ensure(parent)?
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let address = listener.local_addr()?;
    let key = uuid::Uuid::new_v4().simple().to_string();
    let stop = AtomicBool::new(false);
    let active = Mutex::new(None::<TcpStream>);
    let deadline = Instant::now() + Duration::from_secs(24 * 60 * 60);
    let request = codevalanche_download_protocol::DownloadRequest {
        protocol_version: codevalanche_download_protocol::DOWNLOAD_PROTOCOL_VERSION,
        url: format!("http://{address}/{key}"),
        expected_sha256: asset.sha256.clone(),
        expected_size_bytes: asset.bytes,
        staging_dir: staging.to_string_lossy().into_owned(),
        destination_path: destination.to_string_lossy().into_owned(),
    };
    let job = codevalanche_downloader::DownloadJob::from_request(&request)
        .map_err(|e| transfer_error(e.detail))?;
    let outcome = std::thread::scope(|scope| {
        let worker_stop = &stop;
        let worker_key = &key;
        let worker_active = &active;
        let close_active = &active;
        let close_stop = &stop;
        let closer = scope.spawn(move || {
            while !close_stop.load(Ordering::Acquire)
                && !signal.load(Ordering::Acquire)
                && Instant::now() < deadline
            {
                std::thread::sleep(Duration::from_millis(5));
            }
            if let Some(socket) = close_active
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
            {
                let _ = socket.shutdown(Shutdown::Both);
            }
        });
        let worker = scope.spawn(move || {
            while !worker_stop.load(Ordering::Acquire)
                && !signal.load(Ordering::Acquire)
                && Instant::now() < deadline
            {
                match listener.accept() {
                    Ok((socket, _)) => {
                        match socket.try_clone() {
                            Ok(clone) => {
                                *worker_active.lock().unwrap_or_else(|p| p.into_inner()) =
                                    Some(clone)
                            }
                            Err(_) => break,
                        }
                        if worker_stop.load(Ordering::Acquire) || signal.load(Ordering::Acquire) {
                            let _ = socket.shutdown(Shutdown::Both);
                            worker_active
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .take();
                            break;
                        }
                        let _ = serve(socket, worker_key, asset, signal, worker_stop, deadline);
                        worker_active
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .take();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(_) => break,
                }
            }
        });
        let outcome =
            codevalanche_downloader::run_download(&job, &mut |completed, _| progress(completed));
        stop.store(true, Ordering::Release);
        let _ = closer.join();
        let _ = worker.join();
        outcome
    });
    if signal.load(Ordering::Acquire) {
        return Err(Error::new(409, "canceled", "Voice download canceled."));
    }
    match outcome {
        codevalanche_downloader::DownloadOutcome::Published {
            path,
            digest,
            bytes,
            ..
        } if path == destination && bytes == asset.bytes && digest.to_string() == asset.sha256 => {
            Ok(())
        }
        codevalanche_downloader::DownloadOutcome::Refused { code, detail, .. } => Err(Error::new(
            500,
            serde_json::to_value(code)
                .ok()
                .and_then(|v| v.as_str().map(String::from))
                .unwrap_or_else(|| "transfer_failed".into()),
            detail,
        )),
        _ => Err(transfer_error(
            "Native voice download did not return an exact verified publication.",
        )),
    }
}
