//! Digest representations for native frames and verified downloads.
//! Pure bytes in, canonical wire text out. No filesystem, transport or
//! downloader state is available here.
#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

mod block_buffer;
mod encoding;
pub use encoding::{to_base64, to_hex};

mod digest {
    use super::{block_buffer, to_hex};
    include!("sha256.rs");
}
pub use digest::sha256_hex;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_encodings_keep_case_width_and_padding() {
        assert_eq!(to_hex(&[0x0a; 32]), "0a".repeat(32));
        assert_eq!(to_base64(&[0xff; 64]), format!("{}w==", "/".repeat(85)));
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
