//! The browser's way back into the app: a listener on this computer that takes
//! exactly one sign-in's answer.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::account_auth::CancellationToken;
use super::{CallbackFactory, CallbackSession};

#[derive(Debug, Default)]
pub struct LoopbackCallbackFactory;

impl CallbackFactory for LoopbackCallbackFactory {
    fn bind(&self, fixed_port: Option<u16>) -> Result<Box<dyn CallbackSession>, String> {
        // The person closed the browser and asked again: the attempt this one
        // replaces lets go of the fixed port a moment later.
        let until = Instant::now() + CALLBACK_PORT_WAIT;
        let listener = loop {
            match TcpListener::bind(("127.0.0.1", fixed_port.unwrap_or(0))) {
                Ok(listener) => break listener,
                Err(error) if error.kind() == std::io::ErrorKind::AddrInUse && Instant::now() < until => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(_) => return Err("callback_unavailable".to_owned()),
            }
        };
        listener
            .set_nonblocking(true)
            .map_err(|_| "callback_unavailable".to_owned())?;
        let port = listener
            .local_addr()
            .map_err(|_| "callback_unavailable".to_owned())?
            .port();
        Ok(Box::new(LoopbackCallbackSession {
            listener,
            redirect_uri: format!("http://127.0.0.1:{port}/codevalanche/oidc/callback"),
        }))
    }
}

/// How long the browser half may take. Creating an account includes waiting for
/// the confirmation email; the provider keeps its own request for ten minutes.
const CALLBACK_WAIT: Duration = Duration::from_secs(10 * 60);
const CALLBACK_CONNECTIONS_MAX: usize = 32;
const CALLBACK_PORT_WAIT: Duration = Duration::from_secs(1);

struct LoopbackCallbackSession {
    listener: TcpListener,
    redirect_uri: String,
}

/// One request's head: two seconds for all of it. A limit per read would let a
/// connection that sends a byte at a time hold its place forever.
struct CallbackHead<'a> {
    socket: &'a TcpStream,
    until: Instant,
}

impl Read for CallbackHead<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let left = self.until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        self.socket.set_read_timeout(Some(left))?;
        let mut socket = self.socket;
        socket.read(buffer)
    }
}

impl LoopbackCallbackSession {
    /// One connection's answer. `None` for one that is not this sign-in's
    /// callback, including a socket that never sends a request: browsers open
    /// spare connections ahead of time, and security software probes new ports.
    /// None of those may end the sign-in the person is completing.
    fn handle(mut socket: TcpStream, expected_state: &str) -> Option<Result<String, String>> {
        // Windows and macOS hand the listener's non-blocking mode to the socket
        // it accepts; a request a moment behind its connection was then lost.
        socket.set_nonblocking(false).ok()?;
        socket.set_write_timeout(Some(Duration::from_secs(2))).ok()?;
        const REQUEST_HEAD_MAX: u64 = 8 * 1024;
        let head = CallbackHead { socket: &socket, until: Instant::now() + Duration::from_secs(2) };
        let mut reader = BufReader::new(head.take(REQUEST_HEAD_MAX));
        let mut request_line = String::new();
        reader.read_line(&mut request_line).ok()?;
        loop {
            let mut header = String::new();
            // The bound ends a head that is too long as the end of input does:
            // without its blank line, it is not a request.
            reader.read_line(&mut header).ok().filter(|read| *read > 0)?;
            if header == "\r\n" || header == "\n" {
                break;
            }
        }
        drop(reader);
        let target = request_line.split_whitespace().nth(1)?;
        let parsed = url::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
        let params: std::collections::BTreeMap<String, String> =
            parsed.query_pairs().into_owned().collect();
        let accepted = parsed.path() == "/codevalanche/oidc/callback"
            && params.get("state").map(String::as_str) == Some(expected_state);
        let (status, outcome) = if !accepted {
            ("400 Bad Request", None)
        } else if let Some(error) = params.get("error") {
            // The person pressed Cancel on the sign-in page: nothing failed.
            let reason = if error == "access_denied" { "sign_in_cancelled" } else { "idp_declined" };
            ("400 Bad Request", Some(Err(reason.to_owned())))
        } else if let Some(code) = params.get("code").filter(|code| !code.is_empty()) {
            // The browser is sent on to the product's own page rather than left
            // on a 127.0.0.1 URL: the last thing the user sees is Codevalanche,
            // not a loopback address (owner, 2026-09-09). The HTML body stays
            // as the fallback for a client that does not follow the redirect.
            ("302 Found", Some(Ok(code.clone())))
        } else {
            ("400 Bad Request", Some(Err("exchange_rejected".to_owned())))
        };
        let (body, location) = if status == "302 Found" {
            (OIDC_CALLBACK_ACCEPTED_PAGE, format!("location: {OIDC_CALLBACK_SIGNED_IN_URL}\r\n"))
        } else {
            (OIDC_CALLBACK_REJECTED_PAGE, String::new())
        };
        // `body` travels as an ARGUMENT, never as part of the format string, so
        // the braces in its inline CSS are bytes and not placeholders.
        // `str::len` is the UTF-8 byte length, which is what content-length is.
        let _ = write!(
            socket,
            "HTTP/1.1 {status}\r\n{location}content-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        outcome
    }
}

/// One document, two messages. A macro rather than `format!` so both pages are
/// `&'static str` constants with no runtime formatting of a body full of braces.
/// Defined before its two uses: `macro_rules!` is textually scoped.
macro_rules! oidc_callback_page {
    ($message:literal) => {
        concat!(
            "<!doctype html>\n",
            "<html lang=\"en\">\n",
            "<head>\n",
            "<meta charset=\"utf-8\">\n",
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n",
            "<meta name=\"color-scheme\" content=\"dark\">\n",
            "<title>Codevalanche</title>\n",
            "<style>\n",
            "html,body{margin:0;min-height:100%;background:#0B0F14;color:#E6EDF3;",
            "font:16px/1.5 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;}\n",
            "body{display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box;}\n",
            "main{max-width:420px;text-align:center;}\n",
            "h1{margin:0 0 12px;font-size:20px;font-weight:600;letter-spacing:.01em;}\n",
            "p{margin:0 0 24px;color:#9FB0C0;}\n",
            "button{appearance:none;border:1px solid #2A3644;border-radius:8px;background:#141B24;color:#E6EDF3;",
            "font:inherit;font-size:14px;padding:8px 16px;cursor:pointer;}\n",
            "button:hover{background:#1B2431;}\n",
            "button:focus-visible{outline:2px solid #5AB0FF;outline-offset:2px;}\n",
            "</style>\n",
            "</head>\n",
            "<body>\n",
            "<main>\n",
            "<h1>Codevalanche</h1>\n",
            "<p>", $message, "</p>\n",
            "<button type=\"button\" onclick=\"window.close()\">Close this window</button>\n",
            "</main>\n",
            "<script>setTimeout(function(){try{window.close()}catch(e){}},1500)</script>\n",
            "</body>\n",
            "</html>\n"
        )
    };
}

/// The page the system browser lands on after the identity provider redirects
/// back to the loopback listener.
///
/// Self-contained on purpose: the listener answers exactly one request and
/// closes, so the page can reference nothing — no stylesheet, no font, no
/// script file — and every byte it needs is in this constant. The ground is the
/// product's own (`#0B0F14`), the copy tells the user what happened and where
/// to go, and the script tries to close the tab itself a moment later; a
/// browser that refuses to close a tab it did not open leaves the button.
pub(super) const OIDC_CALLBACK_ACCEPTED_PAGE: &str =
    oidc_callback_page!("You're signed in. You can return to Codevalanche.");

/// Where an accepted callback sends the browser: the product's signed-in page.
/// Fixed to the public site on purpose — never derived from the request.
const OIDC_CALLBACK_SIGNED_IN_URL: &str = "https://codevalanche.com/account/signed-in/";

/// The same page for the refused branch (bad state, provider error, no code).
pub(super) const OIDC_CALLBACK_REJECTED_PAGE: &str =
    oidc_callback_page!("Sign-in was rejected. Return to Codevalanche and try again.");

impl CallbackSession for LoopbackCallbackSession {
    fn redirect_uri(&self) -> &str {
        &self.redirect_uri
    }

    fn wait_for_code(
        &self,
        expected_state: &str,
        cancellation: &CancellationToken,
    ) -> Result<String, String> {
        let deadline = Instant::now() + CALLBACK_WAIT;
        // Each connection is read on its own thread, so a silent one never
        // stands in front of the real callback.
        let (answer, answers) = std::sync::mpsc::channel();
        let open = Arc::new(());
        loop {
            if let Ok(outcome) = answers.try_recv() {
                return outcome;
            }
            if cancellation.is_cancelled() {
                return Err("operation_canceled".to_owned());
            }
            if Instant::now() >= deadline {
                return Err("timeout".to_owned());
            }
            match self.listener.accept() {
                Ok((socket, _)) => {
                    let (answer, state, held) = (answer.clone(), expected_state.to_owned(), open.clone());
                    // Past the bound a connection is closed unread.
                    if Arc::strong_count(&open) <= 1 + CALLBACK_CONNECTIONS_MAX {
                        let _ = std::thread::Builder::new().name("account-callback".into()).spawn(move || {
                            let _held = held;
                            if let Some(outcome) = Self::handle(socket, &state) {
                                let _ = answer.send(outcome);
                            }
                        });
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                // A connection its own side dropped before it was accepted.
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::Interrupted
                    ) => {}
                Err(_) => return Err("callback_unavailable".to_owned()),
            }
        }
    }
}
