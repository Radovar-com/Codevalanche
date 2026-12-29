//! Native messaging framing. Sizes are byte counts, never UTF-16 lengths.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use uuid::Uuid;

const TO_CHROME: usize = 1 << 20;
const FROM_CHROME: usize = 64 << 20;
// Both peers additionally negotiate a smaller logical payload bound, including
// the reassembled JSON. One assembly per port, never one allocation per ID.
const MAX: usize = 16 << 20;
const PART: usize = 512 << 10;
const CHUNK_CHARS: usize = PART.div_ceil(3) * 4;

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid_browser_frame")
}

fn length(header: [u8; 4], max: usize) -> io::Result<usize> {
    let n = u32::from_ne_bytes(header) as usize;
    if n == 0 || n > max || n > MAX {
        return Err(invalid());
    }
    Ok(n)
}

fn header(n: usize, max: usize) -> io::Result<[u8; 4]> {
    let bytes = u32::try_from(n).map_err(|_| invalid())?.to_ne_bytes();
    length(bytes, max)?;
    Ok(bytes)
}

pub fn read_native(mut input: impl Read) -> io::Result<Vec<u8>> {
    let mut size = [0; 4];
    input.read_exact(&mut size)?;
    let mut bytes = vec![0; length(size, FROM_CHROME)?];
    input.read_exact(&mut bytes)?;
    Ok(bytes)
}

pub fn write_native(mut output: impl Write, bytes: &[u8]) -> io::Result<()> {
    output.write_all(&header(bytes.len(), TO_CHROME)?)?;
    output.write_all(bytes)?;
    output.flush()
}

async fn read_frame(input: &mut (impl AsyncRead + Unpin), max: usize) -> io::Result<Vec<u8>> {
    let mut size = [0; 4];
    input.read_exact(&mut size).await?;
    let mut bytes = vec![0; length(size, max)?];
    input.read_exact(&mut bytes).await?;
    Ok(bytes)
}

async fn write_frame(
    output: &mut (impl AsyncWrite + Unpin),
    bytes: &[u8],
    max: usize,
) -> io::Result<()> {
    output.write_all(&header(bytes.len(), max)?).await?;
    output.write_all(bytes).await?;
    output.flush().await
}

pub async fn receive_from_broker(input: &mut (impl AsyncRead + Unpin)) -> io::Result<Vec<u8>> {
    read_frame(input, TO_CHROME).await
}

pub async fn forward_to_broker(
    output: &mut (impl AsyncWrite + Unpin),
    bytes: &[u8],
) -> io::Result<()> {
    write_frame(output, bytes, FROM_CHROME).await
}

pub fn encode(value: &Value) -> io::Result<Vec<u8>> {
    let raw = serde_json::to_vec(value)?;
    if raw.len() > MAX {
        return Err(invalid());
    }
    Ok(raw)
}

pub async fn send(output: &mut (impl AsyncWrite + Unpin), raw: &[u8]) -> io::Result<()> {
    if raw.len() <= TO_CHROME {
        return write_frame(output, raw, TO_CHROME).await;
    }
    if raw.len() > MAX {
        return Err(invalid());
    }
    let id = Uuid::new_v4().to_string();
    let total = raw.len().div_ceil(PART);
    for (index, bytes) in raw.chunks(PART).enumerate() {
        let frame = serde_json::to_vec(&json!({
            "v":1,"type":"chunk","id":id,"index":index,"total":total,"data":STANDARD.encode(bytes)
        }))?;
        write_frame(output, &frame, TO_CHROME).await?;
    }
    Ok(())
}

pub async fn receive(input: &mut (impl AsyncRead + Unpin)) -> io::Result<Value> {
    let mut id = String::new();
    let mut total = 0;
    let mut assembled = Vec::new();
    for index in 0..MAX / PART {
        let bytes = read_frame(input, FROM_CHROME).await?;
        let msg: Value = serde_json::from_slice(&bytes)?;
        if index == 0 && msg["type"] != "chunk" {
            return Ok(msg);
        }
        if bytes.len() > TO_CHROME
            || msg["type"] != "chunk"
            || msg["v"] != 1
            || msg["index"] != index
        {
            return Err(invalid());
        }
        let count = msg["total"].as_u64().ok_or_else(invalid)?;
        let key = msg["id"].as_str().ok_or_else(invalid)?;
        if index == 0 {
            if !(2..=(MAX / PART) as u64).contains(&count) || key.is_empty() || key.len() > 256 {
                return Err(invalid());
            }
            total = count;
            id = key.to_owned();
        }
        if count != total || key != id {
            return Err(invalid());
        }
        let data = msg["data"]
            .as_str()
            .filter(|s| s.len() <= CHUNK_CHARS)
            .ok_or_else(invalid)?;
        let part = STANDARD.decode(data).map_err(|_| invalid())?;
        let last = index as u64 + 1 == total;
        if part.is_empty() || part.len() > PART || (!last && part.len() != PART) {
            return Err(invalid());
        }
        assembled.extend_from_slice(&part);
        if last {
            let value: Value = serde_json::from_slice(&assembled)?;
            if value["type"] == "chunk" {
                return Err(invalid());
            }
            return Ok(value);
        }
    }
    Err(invalid())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_length_counts_binary_bytes_and_rejects_bad_headers() {
        let bytes = "{\"a\":\"文😀ț\"}\r\n".as_bytes();
        let mut output = Vec::new();
        write_native(&mut output, bytes).unwrap();
        assert_eq!(&output[..4], &(bytes.len() as u32).to_ne_bytes());
        assert_eq!(read_native(output.as_slice()).unwrap(), bytes);
        for size in [0u32, MAX as u32 + 1, FROM_CHROME as u32 + 1, u32::MAX] {
            assert_eq!(
                read_native(size.to_ne_bytes().as_slice())
                    .unwrap_err()
                    .kind(),
                io::ErrorKind::InvalidData
            );
        }
        assert!(read_native(&output[..6]).is_err());
        assert!(write_native(io::sink(), &vec![0; TO_CHROME + 1]).is_err());
        assert!(write_native(io::sink(), &vec![0; TO_CHROME]).is_ok());
    }
    #[tokio::test]
    async fn payload_crossing_unicode_boundary_is_reassembled_exactly_once() {
        let value = json!({"name":"😃ă三".repeat(220_000)});
        let mut bytes = Vec::new();
        send(&mut bytes, &encode(&value).unwrap()).await.unwrap();
        let mut frames = bytes.as_slice();
        let mut count = 0;
        while !frames.is_empty() {
            let frame = receive_from_broker(&mut frames).await.unwrap();
            let chunk: Value = serde_json::from_slice(&frame).unwrap();
            assert!(frame.len() <= TO_CHROME);
            assert_eq!(chunk["index"], count);
            count += 1;
        }
        assert!(count >= 3);
        assert_eq!(receive(&mut bytes.as_slice()).await.unwrap(), value);
    }
    #[tokio::test]
    async fn rejects_invalid_chunk_sequences_and_oversize_payloads() {
        for (total, index, data) in [
            (0, 0, "e30="),
            (33, 0, "e30="),
            (1, 1, "e30="),
            (1, 0, "!.."),
            (2, 0, "e30="),
        ] {
            let frame =
                json!({"v":1,"type":"chunk","id":"a","total":total,"index":index,"data":data});
            let mut out = Vec::new();
            write_native(&mut out, &encode(&frame).unwrap()).unwrap();
            assert!(receive(&mut out.as_slice()).await.is_err());
        }
        let mut out = Vec::new();
        for (index, id, part) in [(0, "a", vec![b' '; PART]), (1, "b", b"{}".to_vec())] {
            let frame = json!({"v":1,"type":"chunk","id":id,"total":2,"index":index,"data":STANDARD.encode(part)});
            write_native(&mut out, &encode(&frame).unwrap()).unwrap();
        }
        assert!(receive(&mut out.as_slice()).await.is_err());
        assert!(send(&mut Vec::new(), &vec![0; MAX + 1]).await.is_err());
    }
}
