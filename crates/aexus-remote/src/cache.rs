use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{Duration, Instant};

use aexus_contract::{FileEntry, HostId};

/// Default fresh TTL (2 seconds): hits within this window return immediately without revalidation.
pub const DEFAULT_FRESH_TTL: Duration = Duration::from_secs(2);

/// Default stale-while-revalidate window (10 seconds): hits between `fresh_ttl` and `stale_ttl`
/// return the cached value immediately while signaling the caller to revalidate in the background.
pub const DEFAULT_STALE_TTL: Duration = Duration::from_secs(10);

/// Result of a stale-while-revalidate cache lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CacheLookup<V> {
    /// Entry is within `fresh_ttl` — serve immediately without I/O.
    Fresh(V),
    /// Entry is older than `fresh_ttl` but within `stale_ttl` — serve immediately and revalidate asynchronously.
    Stale(V),
    /// Entry is absent, expired beyond `stale_ttl`, or invalidated by path/generation.
    Miss,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    host: HostId,
    path: String,
    generation: u64,
}

#[derive(Debug, Clone)]
struct CacheEntry<V> {
    value: V,
    inserted_at: Instant,
}

#[derive(Debug)]
struct SwrInner<V> {
    generations: HashMap<HostId, u64>,
    entries: HashMap<CacheKey, CacheEntry<V>>,
}

impl<V> Default for SwrInner<V> {
    fn default() -> Self {
        Self {
            generations: HashMap::new(),
            entries: HashMap::new(),
        }
    }
}

/// Thread-safe Stale-While-Revalidate (SWR) cache keyed by `(HostId, normalized_path, generation)`.
///
/// Supports:
/// - 2s fresh TTL / 10s stale-while-revalidate window by default.
/// - Explicit per-path invalidation (`invalidate_path`).
/// - Monotonic per-host generation bumping (`bump_host_generation`) that immediately invalidates
///   all stale snapshots for that host.
#[derive(Debug)]
pub struct SwrCache<V: Clone> {
    fresh_ttl: Duration,
    stale_ttl: Duration,
    inner: RwLock<SwrInner<V>>,
}

impl<V: Clone> Default for SwrCache<V> {
    fn default() -> Self {
        Self::new(DEFAULT_FRESH_TTL, DEFAULT_STALE_TTL)
    }
}

impl<V: Clone> SwrCache<V> {
    pub fn new(fresh_ttl: Duration, stale_ttl: Duration) -> Self {
        let clamped_stale = if stale_ttl < fresh_ttl {
            fresh_ttl
        } else {
            stale_ttl
        };
        Self {
            fresh_ttl,
            stale_ttl: clamped_stale,
            inner: RwLock::new(SwrInner::default()),
        }
    }

    pub fn fresh_ttl(&self) -> Duration {
        self.fresh_ttl
    }

    pub fn stale_ttl(&self) -> Duration {
        self.stale_ttl
    }

    /// Returns the current generation counter for `host` (defaults to `0`).
    pub fn host_generation(&self, host: &HostId) -> u64 {
        let guard = self.inner.read().expect("SwrCache lock poisoned");
        guard.generations.get(host).copied().unwrap_or(0)
    }

    /// Inserts a value for `(host, path)` at the current generation and timestamp.
    pub fn insert(&self, host: &HostId, path: &str, value: V) {
        self.insert_at(host, path, value, Instant::now());
    }

    /// Deterministic variant of [`Self::insert`] accepting an explicit `Instant` (ideal for tests).
    pub fn insert_at(&self, host: &HostId, path: &str, value: V, now: Instant) {
        let normalized = normalize_cache_path(path);
        let mut guard = self.inner.write().expect("SwrCache lock poisoned");
        let generation = guard.generations.get(host).copied().unwrap_or(0);
        let key = CacheKey {
            host: host.clone(),
            path: normalized,
            generation,
        };
        guard.entries.insert(
            key,
            CacheEntry {
                value,
                inserted_at: now,
            },
        );
    }

    /// Looks up `(host, path)` at the current generation and timestamp.
    pub fn get(&self, host: &HostId, path: &str) -> CacheLookup<V> {
        self.get_at(host, path, Instant::now())
    }

    /// Deterministic variant of [`Self::get`] accepting an explicit `Instant`.
    pub fn get_at(&self, host: &HostId, path: &str, now: Instant) -> CacheLookup<V> {
        let normalized = normalize_cache_path(path);
        let guard = self.inner.read().expect("SwrCache lock poisoned");
        let generation = guard.generations.get(host).copied().unwrap_or(0);
        let key = CacheKey {
            host: host.clone(),
            path: normalized,
            generation,
        };
        let Some(entry) = guard.entries.get(&key) else {
            return CacheLookup::Miss;
        };

        let age = now.saturating_duration_since(entry.inserted_at);
        if age <= self.fresh_ttl {
            CacheLookup::Fresh(entry.value.clone())
        } else if age <= self.stale_ttl {
            CacheLookup::Stale(entry.value.clone())
        } else {
            CacheLookup::Miss
        }
    }

    /// Invalidates a specific `(host, path)` entry across all generations.
    pub fn invalidate_path(&self, host: &HostId, path: &str) {
        let normalized = normalize_cache_path(path);
        let mut guard = self.inner.write().expect("SwrCache lock poisoned");
        guard
            .entries
            .retain(|k, _| !(&k.host == host && k.path == normalized));
    }

    /// Increments the generation counter for `host` and evicts all older-generation entries.
    pub fn bump_host_generation(&self, host: &HostId) -> u64 {
        let mut guard = self.inner.write().expect("SwrCache lock poisoned");
        let next_gen = guard
            .generations
            .get(host)
            .copied()
            .unwrap_or(0)
            .saturating_add(1);
        guard.generations.insert(host.clone(), next_gen);
        guard
            .entries
            .retain(|k, _| &k.host != host || k.generation == next_gen);
        next_gen
    }

    /// Clears all cached entries (preserving host generation counters).
    pub fn clear(&self) {
        let mut guard = self.inner.write().expect("SwrCache lock poisoned");
        guard.entries.clear();
    }

    /// Returns the number of currently stored entries.
    pub fn len(&self) -> usize {
        let guard = self.inner.read().expect("SwrCache lock poisoned");
        guard.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Combined remote SWR cache for directory listings (`ls`) and file payloads (`read_bytes`).
#[derive(Debug, Default)]
pub struct RemoteCache {
    pub dirs: SwrCache<Vec<FileEntry>>,
    pub files: SwrCache<Vec<u8>>,
}

impl RemoteCache {
    pub fn new(fresh_ttl: Duration, stale_ttl: Duration) -> Self {
        Self {
            dirs: SwrCache::new(fresh_ttl, stale_ttl),
            files: SwrCache::new(fresh_ttl, stale_ttl),
        }
    }

    /// Invalidates both the target path and its parent directory in the dir/file caches.
    pub fn invalidate_path(&self, host: &HostId, path: &str) {
        self.files.invalidate_path(host, path);
        self.dirs.invalidate_path(host, path);
        if let Some(parent) = parent_cache_path(path) {
            self.dirs.invalidate_path(host, &parent);
        }
    }

    /// Bumps the host generation on both directory and file caches.
    pub fn bump_host_generation(&self, host: &HostId) -> u64 {
        let d = self.dirs.bump_host_generation(host);
        let f = self.files.bump_host_generation(host);
        d.max(f)
    }

    /// Called automatically on any remote write/copy mutation: invalidates the target path
    /// (and parent dir) AND bumps the host generation.
    pub fn on_mutation(&self, host: &HostId, path: &str) -> u64 {
        self.invalidate_path(host, path);
        self.bump_host_generation(host)
    }
}

pub(crate) fn normalize_cache_path(path: &str) -> String {
    let replaced = path.replace('\\', "/");
    let trimmed = replaced.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return "/".to_owned();
    }
    let mut out = String::with_capacity(trimmed.len());
    let mut prev_slash = false;
    for ch in trimmed.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    if out.len() > 1 && out.ends_with('/') {
        // Keep `C:/` or `/C:/` intact
        let bytes = out.as_bytes();
        let is_drive_root = (bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
            || (bytes.len() == 4
                && bytes[0] == b'/'
                && bytes[1].is_ascii_alphabetic()
                && bytes[2] == b':');
        if !is_drive_root {
            out.pop();
        }
    }
    out
}

fn parent_cache_path(path: &str) -> Option<String> {
    let norm = normalize_cache_path(path);
    if norm == "/" {
        return None;
    }
    let idx = norm.rfind('/')?;
    if idx == 0 {
        Some("/".to_owned())
    } else {
        Some(norm[..idx].to_owned())
    }
}
