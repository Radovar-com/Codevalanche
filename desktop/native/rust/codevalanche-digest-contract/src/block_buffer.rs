/// Emit full input blocks in order and retain only the unconsumed suffix.
pub(crate) fn feed<const N: usize>(
    pending: &mut [u8; N],
    filled: &mut usize,
    mut rest: &[u8],
    mut consume: impl FnMut(&[u8; N]),
) {
    if *filled != 0 {
        let take = (N - *filled).min(rest.len());
        pending[*filled..*filled + take].copy_from_slice(&rest[..take]);
        *filled += take;
        if *filled < N {
            return;
        }
        consume(pending);
        rest = &rest[take..];
    }

    let mut chunks = rest.chunks_exact(N);
    for chunk in &mut chunks {
        let mut block = [0u8; N];
        block.copy_from_slice(chunk);
        consume(&block);
    }
    let tail = chunks.remainder();
    pending[..tail.len()].copy_from_slice(tail);
    *filled = tail.len();
}
