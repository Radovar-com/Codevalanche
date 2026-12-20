//! Split only the new pipe bytes. Borrow whole lines and buffer only fragments.
//! Each protocol owns validation, including its UTF-8 and whitespace policies.

pub(crate) fn feed<E>(
    partial: &mut Vec<u8>,
    chunk: &[u8],
    limit: usize,
    too_large: impl Fn() -> E,
    mut receive: impl FnMut(&[u8]) -> Result<(), E>,
) -> Result<(), E> {
    for part in chunk.split_inclusive(|byte| *byte == b'\n') {
        let line = part.strip_suffix(b"\n");
        let bytes = line.unwrap_or(part);
        if bytes.len() > limit.saturating_sub(partial.len()) || partial.len() > limit {
            return Err(too_large());
        }
        if line.is_some() && partial.is_empty() {
            receive(bytes)?;
            continue;
        }
        let required = partial.len() + bytes.len();
        if required > partial.capacity() {
            let capacity = required
                .checked_next_power_of_two()
                .unwrap_or(limit)
                .min(limit);
            partial.reserve_exact(capacity - partial.len());
        }
        partial.extend_from_slice(bytes);
        if line.is_some() {
            receive(partial)?;
            if partial.capacity() > 32 * 1024 {
                *partial = Vec::new();
            } else {
                partial.clear();
            }
        }
    }
    Ok(())
}
