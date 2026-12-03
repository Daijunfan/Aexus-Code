//! Shared generic bounded two-generation cache (`TwoGenCache<K, V>`).
//!
//! Rotates `current` into `previous` upon hitting capacity instead of clearing
//! everything at once, avoiding cache-clear latency cliffs while maintaining an
//! exact upper bound of `2 * capacity` entries.

use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::Hash;

/// Bounded two-generation key-value cache with strictly disjoint `current` and
/// `previous` generations.
#[derive(Debug, Clone)]
pub struct TwoGenCache<K, V> {
    current: HashMap<K, V>,
    previous: HashMap<K, V>,
    capacity: usize,
}

impl<K, V> TwoGenCache<K, V> {
    /// Creates a new two-generation cache with per-generation capacity `capacity`
    /// (clamped to at least `1`).
    pub fn new(capacity: usize) -> Self {
        Self {
            current: HashMap::new(),
            previous: HashMap::new(),
            capacity: capacity.max(1),
        }
    }

    /// Returns the configured per-generation capacity.
    #[inline]
    pub const fn capacity(&self) -> usize {
        self.capacity
    }

    /// Looks up `key` across `current` and `previous` without mutating generations.
    pub fn get<Q>(&self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q> + Eq + Hash,
        Q: Hash + Eq + ?Sized,
    {
        self.current.get(key).or_else(|| self.previous.get(key))
    }

    /// Looks up `key` mutably across `current` and `previous` without rotating.
    pub fn get_mut<Q>(&mut self, key: &Q) -> Option<&mut V>
    where
        K: Borrow<Q> + Eq + Hash,
        Q: Hash + Eq + ?Sized,
    {
        if self.current.contains_key(key) {
            return self.current.get_mut(key);
        }
        self.previous.get_mut(key)
    }

    /// Looks up `key`, promoting a hit from `previous` into `current` so hot entries
    /// survive the next generation rotation.
    pub fn get_promote<Q>(&mut self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q> + Eq + Hash,
        Q: Hash + Eq + ?Sized,
    {
        if self.current.contains_key(key) {
            return self.current.get(key);
        }
        let (owned_key, value) = self.previous.remove_entry(key)?;
        if self.current.len() >= self.capacity {
            self.previous = std::mem::take(&mut self.current);
        }
        self.current.insert(owned_key, value);
        self.current.get(key)
    }

    /// Returns `true` if `key` exists in either generation.
    pub fn contains_key<Q>(&self, key: &Q) -> bool
    where
        K: Borrow<Q> + Eq + Hash,
        Q: Hash + Eq + ?Sized,
    {
        self.current.contains_key(key) || self.previous.contains_key(key)
    }

    /// Inserts `(key, value)` into the `current` generation, rotating `current` -> `previous`
    /// if `current` is already at capacity for a new key. Returns any replaced value.
    pub fn insert(&mut self, key: K, value: V) -> Option<V>
    where
        K: Eq + Hash,
    {
        let prev_old = self.previous.remove(&key);
        if self.current.len() >= self.capacity && !self.current.contains_key(&key) {
            self.previous = std::mem::take(&mut self.current);
        }
        let cur_old = self.current.insert(key, value);
        cur_old.or(prev_old)
    }

    /// Removes `key` from whichever generation holds it.
    pub fn remove<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q> + Eq + Hash,
        Q: Hash + Eq + ?Sized,
    {
        self.current
            .remove(key)
            .or_else(|| self.previous.remove(key))
    }

    /// Retains only entries satisfying `predicate` across both generations.
    pub fn retain<F>(&mut self, mut predicate: F)
    where
        F: FnMut(&K, &mut V) -> bool,
    {
        self.current.retain(|k, v| predicate(k, v));
        self.previous.retain(|k, v| predicate(k, v));
    }

    /// Explicitly rotates `current` into `previous` if `current` has reached capacity.
    pub fn rotate_if_needed(&mut self) {
        if self.current.len() >= self.capacity {
            self.previous = std::mem::take(&mut self.current);
        }
    }

    /// Removes all entries from both generations.
    pub fn clear(&mut self) {
        self.current.clear();
        self.previous.clear();
    }

    /// Returns the total number of unique cached entries across both generations.
    #[inline]
    pub fn len(&self) -> usize {
        self.current.len() + self.previous.len()
    }

    /// Returns `true` when both generations are empty.
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.current.is_empty() && self.previous.is_empty()
    }
}

impl<K, V> Default for TwoGenCache<K, V> {
    fn default() -> Self {
        Self::new(256)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotation_preserves_previous_generation_and_bounds_size() {
        let mut cache = TwoGenCache::new(2);
        assert!(cache.is_empty());
        assert_eq!(cache.len(), 0);

        assert_eq!(cache.insert("a".to_string(), 1), None);
        assert_eq!(cache.insert("b".to_string(), 2), None);
        assert_eq!(cache.len(), 2);

        // Inserting 3rd key rotates {a, b} into previous and puts {c} in current.
        assert_eq!(cache.insert("c".to_string(), 3), None);
        assert_eq!(cache.len(), 3);
        assert_eq!(cache.get("a"), Some(&1));
        assert_eq!(cache.get("b"), Some(&2));
        assert_eq!(cache.get("c"), Some(&3));

        // Promote "a" from previous -> current (current now {c, a}, previous {b}).
        assert_eq!(cache.get_promote("a"), Some(&1));
        assert_eq!(cache.len(), 3);

        // Inserting "d" rotates {c, a} into previous (evicting old previous {b}).
        assert_eq!(cache.insert("d".to_string(), 4), None);
        assert_eq!(cache.get("b"), None);
        assert_eq!(cache.get("a"), Some(&1));
        assert_eq!(cache.get("c"), Some(&3));
        assert_eq!(cache.get("d"), Some(&4));
        assert_eq!(cache.len(), 3);
    }

    #[test]
    fn reinsert_remove_retain_and_clear_maintain_exact_len() {
        let mut cache = TwoGenCache::new(2);
        cache.insert(1_u32, "one");
        cache.insert(2_u32, "two");
        cache.insert(3_u32, "three"); // 1,2 in previous; 3 in current
        assert_eq!(cache.len(), 3);

        // Re-inserting key from previous updates value without duplicating len.
        assert_eq!(cache.insert(1_u32, "ONE"), Some("one"));
        assert_eq!(cache.len(), 3);
        assert_eq!(cache.get(&1), Some(&"ONE"));

        assert_eq!(cache.remove(&2), Some("two"));
        assert_eq!(cache.len(), 2);
        assert!(!cache.contains_key(&2));

        cache.retain(|k, _| *k == 1);
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.get(&1), Some(&"ONE"));

        cache.clear();
        assert!(cache.is_empty());
        assert_eq!(cache.len(), 0);
    }
}
