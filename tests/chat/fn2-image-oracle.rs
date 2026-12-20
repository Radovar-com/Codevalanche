use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_ai_connections::{
    image_proxy::{normalize_url, sniff_type, ImageProxy},
    Request,
};
use serde_json::{json, Value};
use std::sync::Arc;
#[path = "fn2-image-oracle-support.rs"]
mod support;
mod original {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/chat/fn2-image-oracle-data.rs"
    ));
}
