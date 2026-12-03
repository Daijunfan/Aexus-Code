//! SQLite preference persistence and cached fleet filtering/sorting for `CloudHostsView`.

use std::collections::HashMap;
use std::sync::Arc;

use aexus_contract::{HostId, HostSpec};

use super::CloudHostsView;
use super::model::{
    CachedFleetSnapshot, HostKeyPolicy, PREF_DISTRO_OVERRIDES, PREF_HOST_KEY_POLICIES, PREF_PROBES,
    PREF_SORT_ORDER, PREF_VIEW_MODE, SortOrder, StatusFilter, TimedProbe, ViewMode,
    compute_fleet_kpis, distro_from_pref_str, distro_to_pref_str,
};
use crate::ui_utils::contains_ascii_ci;

impl CloudHostsView {
    pub(crate) fn load_persisted_state(&mut self) {
        if let Ok(Some(mode)) = self.ctx.store.get_pref::<ViewMode>(PREF_VIEW_MODE) {
            self.view_mode = mode;
        }
        if let Ok(Some(sort)) = self.ctx.store.get_pref::<SortOrder>(PREF_SORT_ORDER) {
            self.sort_order = sort;
        }
        if let Ok(Some(map)) = self
            .ctx
            .store
            .get_pref::<HashMap<String, String>>(PREF_DISTRO_OVERRIDES)
        {
            for (k, v) in map {
                if let Some(flavor) = distro_from_pref_str(&v) {
                    self.distro_overrides.insert(HostId::new(k), flavor);
                }
            }
        }
        if let Ok(Some(map)) = self
            .ctx
            .store
            .get_pref::<HashMap<String, HostKeyPolicy>>(PREF_HOST_KEY_POLICIES)
        {
            for (k, pol) in map {
                let id = HostId::new(k);
                self.host_key_policies.insert(id.clone(), pol);
                self.sync_host_policy_to_services(&id, pol);
            }
        }
        if let Ok(Some(map)) = self
            .ctx
            .store
            .get_pref::<HashMap<String, TimedProbe>>(PREF_PROBES)
        {
            for (k, tp) in map {
                self.ctx
                    .remote_service
                    .record_probe_result(tp.result.clone(), tp.checked_at_ms);
                self.probes.insert(HostId::new(k), tp);
            }
        }
        for (res, checked_at_ms) in self.ctx.remote_service.latest_probes() {
            self.probes.insert(
                res.host.clone(),
                TimedProbe {
                    result: res,
                    checked_at_ms,
                },
            );
        }
    }

    pub(crate) fn persist_view_mode(&self) {
        let _ = self
            .ctx
            .store
            .set_pref_async(PREF_VIEW_MODE, &self.view_mode);
    }

    pub(crate) fn persist_sort_order(&self) {
        let _ = self
            .ctx
            .store
            .set_pref_async(PREF_SORT_ORDER, &self.sort_order);
    }

    pub(crate) fn persist_distro_overrides(&self) {
        let map: HashMap<String, String> = self
            .distro_overrides
            .iter()
            .map(|(k, v)| (k.as_str().to_owned(), distro_to_pref_str(*v).to_owned()))
            .collect();
        let _ = self.ctx.store.set_pref_async(PREF_DISTRO_OVERRIDES, &map);
    }

    pub(crate) fn persist_host_key_policies(&self) {
        let map: HashMap<String, HostKeyPolicy> = self
            .host_key_policies
            .iter()
            .map(|(k, v)| (k.as_str().to_owned(), *v))
            .collect();
        let _ = self.ctx.store.set_pref_async(PREF_HOST_KEY_POLICIES, &map);
    }

    pub(crate) fn persist_probes(&self) {
        let map: HashMap<String, TimedProbe> = self
            .probes
            .iter()
            .map(|(k, v)| (k.as_str().to_owned(), v.clone()))
            .collect();
        let _ = self.ctx.store.set_pref_async(PREF_PROBES, &map);
    }

    pub(crate) fn ensure_fleet_snapshot_fresh(&mut self) {
        if self
            .cached_fleet
            .as_ref()
            .is_some_and(|c| c.generation == self.generation)
        {
            return;
        }
        let all_hosts = self.ctx.remote_service.list_hosts();
        let kpis = compute_fleet_kpis(&all_hosts, &self.probes, &self.probing_hosts);
        let q = self.search_query.trim();

        let mut visible: Vec<HostSpec> = all_hosts
            .iter()
            .filter(|h| {
                let effective_os = self
                    .probes
                    .get(&h.id)
                    .and_then(|tp| tp.result.os_detected)
                    .unwrap_or(h.os);
                if !self.os_filter.matches(effective_os) {
                    return false;
                }
                match self.status_filter {
                    StatusFilter::All => {}
                    StatusFilter::Online => {
                        if !self.probes.get(&h.id).is_some_and(|tp| tp.result.reachable) {
                            return false;
                        }
                    }
                    StatusFilter::Offline => {
                        if self.probes.get(&h.id).is_none_or(|tp| tp.result.reachable) {
                            return false;
                        }
                    }
                }
                if !q.is_empty() {
                    let hay_match = contains_ascii_ci(&h.alias, q)
                        || contains_ascii_ci(&h.name, q)
                        || contains_ascii_ci(&h.hostname, q)
                        || h.user.as_deref().is_some_and(|u| contains_ascii_ci(u, q))
                        || h.proxy_jump
                            .as_deref()
                            .is_some_and(|j| contains_ascii_ci(j, q));
                    if !hay_match {
                        return false;
                    }
                }
                true
            })
            .cloned()
            .collect();

        match self.sort_order {
            SortOrder::Name => {
                visible.sort_by(|a, b| {
                    a.alias
                        .to_ascii_lowercase()
                        .cmp(&b.alias.to_ascii_lowercase())
                        .then_with(|| {
                            a.name
                                .to_ascii_lowercase()
                                .cmp(&b.name.to_ascii_lowercase())
                        })
                });
            }
            SortOrder::Latency => {
                visible.sort_by_key(|h| {
                    self.probes
                        .get(&h.id)
                        .filter(|tp| tp.result.reachable)
                        .and_then(|tp| tp.result.latency_ms)
                        .unwrap_or(u64::MAX)
                });
            }
            SortOrder::LastChecked => {
                visible.sort_by(|a, b| {
                    let ta = self
                        .probes
                        .get(&a.id)
                        .map(|tp| tp.checked_at_ms)
                        .unwrap_or(0);
                    let tb = self
                        .probes
                        .get(&b.id)
                        .map(|tp| tp.checked_at_ms)
                        .unwrap_or(0);
                    tb.cmp(&ta)
                });
            }
        }

        let mut mounted_projects_by_host: HashMap<HostId, Vec<String>> = HashMap::new();
        for ws in self.ctx.workspaces() {
            if !ws.root.host.is_local() {
                mounted_projects_by_host
                    .entry(ws.root.host.clone())
                    .or_default()
                    .push(ws.name.clone());
            }
        }

        self.cached_fleet = Some(CachedFleetSnapshot {
            generation: self.generation,
            all_hosts,
            visible_hosts: Arc::from(visible),
            kpis,
            mounted_projects_by_host: Arc::new(mounted_projects_by_host),
        });
    }
}
