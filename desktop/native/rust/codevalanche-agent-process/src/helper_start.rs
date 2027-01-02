//! The first contact between the helper and the host that started it.
use super::constant_time_eq;
use std::{
    io::{self, Read},
    net::{TcpListener, TcpStream},
    time::{Duration, Instant},
};

/// How long a helper that is alive may still be starting. On a slow or very busy PC it
/// takes longer than the 15 s it once had, and the agent then never started. One that
/// ended is refused at once: this only bounds one that hangs.
pub const STILL_STARTING: Duration = Duration::from_secs(120);
/// The message of a spawn error whose helper was alive and still starting at the limit:
/// the PC was too busy, whatever is installed on it.
pub const START_TIMED_OUT: &str = "contained helper still starting at the limit";
pub const HELPER_EXITED: &str = "contained helper exited during handshake";
/// The error of a start that reached the limit.
pub(crate) fn timed_out() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, START_TIMED_OUT)
}
/// Connections that have not shown the helper's token yet; the oldest gives way.
const UNKNOWN_CONNECTIONS: usize = 64;

/// The one connection that brings the token. A busy PC can hold the helper between its
/// connection and its token, so a silent connection is kept, not closed: the helper
/// has only this one.
pub(crate) fn helper_connection(
    listener: &TcpListener,
    token: &[u8; 32],
    limit: Duration,
    ended: impl Fn() -> bool,
) -> io::Result<TcpStream> {
    let deadline = Instant::now() + limit;
    let mut unknown: Vec<TcpStream> = Vec::new();
    loop {
        if ended() {
            return Err(io::Error::other(HELPER_EXITED));
        }
        if Instant::now() >= deadline {
            return Err(timed_out());
        }
        match listener.accept() {
            Ok((socket, peer)) if peer.ip().is_loopback() => {
                socket.set_nonblocking(true)?;
                if unknown.len() == UNKNOWN_CONNECTIONS {
                    unknown.remove(0);
                }
                unknown.push(socket);
            }
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
            Err(e) => return Err(e),
        }
        let mut supplied = [0u8; 32];
        let mut index = 0;
        while index < unknown.len() {
            match unknown[index].peek(&mut supplied) {
                Ok(32) => {
                    let mut socket = unknown.remove(index);
                    if constant_time_eq(token, &supplied) {
                        socket.set_nonblocking(false)?;
                        socket.read_exact(&mut supplied)?;
                        socket.set_nodelay(true)?;
                        return Ok(socket);
                    }
                }
                Ok(1..) => index += 1,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => index += 1,
                Ok(0) | Err(_) => drop(unknown.remove(index)),
            }
        }
        std::thread::sleep(Duration::from_millis(if unknown.is_empty() { 5 } else { 1 }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn listener() -> TcpListener {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        listener
    }

    #[test]
    fn a_helper_held_between_its_connection_and_its_token_is_still_taken() {
        let listener = listener();
        let address = listener.local_addr().unwrap();
        let (token, wrong) = ([7u8; 32], [8u8; 32]);
        // A stranger with a wrong token, one that says nothing, one that left.
        let mut liar = TcpStream::connect(address).unwrap();
        liar.write_all(&wrong).unwrap();
        let _silent = TcpStream::connect(address).unwrap();
        drop(TcpStream::connect(address).unwrap());
        let helper = std::thread::spawn(move || {
            let mut helper = TcpStream::connect(address).unwrap();
            helper.write_all(&token[..5]).unwrap();
            std::thread::park_timeout(Duration::from_millis(700)); // The PC runs something else.
            helper.write_all(&token[5..]).unwrap();
            helper.write_all(b"next").unwrap();
            helper
        });
        let mut host = helper_connection(&listener, &token, Duration::from_secs(20), || false).unwrap();
        let mut next = [0u8; 4];
        host.read_exact(&mut next).unwrap();
        assert_eq!(&next, b"next", "the token was read off, nothing more");
        drop(helper.join().unwrap());
    }

    #[test]
    fn a_helper_that_ended_is_refused_at_once_and_one_that_hangs_at_the_limit() {
        let began = Instant::now();
        let ended = helper_connection(&listener(), &[7; 32], STILL_STARTING, || true).unwrap_err();
        assert_eq!(ended.to_string(), "contained helper exited during handshake");
        assert!(began.elapsed() < Duration::from_secs(5));
        let hangs = helper_connection(&listener(), &[7; 32], Duration::from_millis(50), || false).unwrap_err();
        assert_eq!((hangs.kind(), hangs.to_string().as_str()), (io::ErrorKind::TimedOut, START_TIMED_OUT));
    }
}
