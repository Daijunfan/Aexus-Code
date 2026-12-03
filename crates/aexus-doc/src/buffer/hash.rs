use std::borrow::Cow;

use aexus_contract::LineEnding;
use ropey::Rope;

const HASH_SEED_64: u64 = 0xcbf2_9ce4_8422_2325;
const HASH_MUL_64: u64 = 0x9e37_79b9_7f4a_7c15;

/// Chunk-invariant 8-byte streaming 64-bit content hasher (8x faster on multi-MB files).
struct FastHasher64 {
    state: u64,
    tail: [u8; 8],
    tail_len: usize,
    total_len: u64,
}

impl FastHasher64 {
    #[inline]
    fn new() -> Self {
        Self {
            state: HASH_SEED_64,
            tail: [0u8; 8],
            tail_len: 0,
            total_len: 0,
        }
    }

    #[inline]
    fn write(&mut self, mut bytes: &[u8]) {
        self.total_len += bytes.len() as u64;
        if self.tail_len > 0 {
            let need = 8 - self.tail_len;
            if bytes.len() < need {
                self.tail[self.tail_len..self.tail_len + bytes.len()].copy_from_slice(bytes);
                self.tail_len += bytes.len();
                return;
            }
            self.tail[self.tail_len..8].copy_from_slice(&bytes[..need]);
            let word = u64::from_le_bytes(self.tail);
            self.state = (self.state ^ word).wrapping_mul(HASH_MUL_64);
            self.tail_len = 0;
            bytes = &bytes[need..];
        }
        let mut chunks = bytes.chunks_exact(8);
        for chunk in &mut chunks {
            let word = u64::from_le_bytes(chunk.try_into().unwrap());
            self.state = (self.state ^ word).wrapping_mul(HASH_MUL_64);
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            self.tail[..rem.len()].copy_from_slice(rem);
            self.tail_len = rem.len();
        }
    }

    #[inline]
    fn finish(mut self) -> u64 {
        if self.tail_len > 0 {
            let mut last = [0u8; 8];
            last[..self.tail_len].copy_from_slice(&self.tail[..self.tail_len]);
            self.state = (self.state ^ u64::from_le_bytes(last)).wrapping_mul(HASH_MUL_64);
        }
        let mut h = self.state ^ self.total_len;
        h ^= h >> 30;
        h = h.wrapping_mul(0xbf58_476d_1ce4_e5b9);
        h ^= h >> 27;
        h = h.wrapping_mul(0x94d0_49bb_1331_11eb);
        h ^ (h >> 31)
    }
}

/// Fast, deterministic 64-bit content hash for external-write conflict detection.
pub fn content_hash_64(bytes: &[u8]) -> u64 {
    let mut hasher = FastHasher64::new();
    hasher.write(bytes);
    hasher.finish()
}

/// Zero-allocation deterministic 64-bit content hash over a `ropey::Rope`'s chunks.
pub fn rope_content_hash_64(rope: &Rope) -> u64 {
    let mut hasher = FastHasher64::new();
    for chunk in rope.chunks() {
        hasher.write(chunk.as_bytes());
    }
    hasher.finish()
}

/// Detect dominant line ending (`CrLf` if `\r\n` is present, else `Lf`).
pub fn detect_line_ending(text: &str) -> LineEnding {
    if text.contains("\r\n") {
        LineEnding::CrLf
    } else {
        LineEnding::Lf
    }
}

/// Normalize `\r\n` (and stray `\r`) to `\n` without allocating when already LF-only.
pub(super) fn normalize_newlines(text: &str) -> Cow<'_, str> {
    if !text.contains('\r') {
        Cow::Borrowed(text)
    } else {
        let replaced = text.replace("\r\n", "\n");
        if replaced.contains('\r') {
            Cow::Owned(replaced.replace('\r', "\n"))
        } else {
            Cow::Owned(replaced)
        }
    }
}
