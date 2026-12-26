//! Import the public surface exactly as the two protocol crates do.
use codevalanche_digest_contract::{sha256_hex, to_base64, to_hex};

#[test]
fn empty_frame_and_digest_representations_remain_interoperable() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    let digest = std::array::from_fn(|index| index as u8);
    assert_eq!(
        to_hex(&digest),
        "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
    );
    assert_eq!(to_base64(&[]), "");
    assert_eq!(to_base64(&[0xfb]), "+w==");
    assert_eq!(to_base64(&[0xfb, 0xff]), "+/8=");
    assert_eq!(to_base64(&[0xfb, 0xff, 0xff]), "+///");
}
