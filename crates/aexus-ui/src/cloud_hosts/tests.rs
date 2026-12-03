//! Pure unit tests for `cloud_hosts::model` (KPIs, latency tiers, validation, SSH quick-paste,
//! OS icon resolution, breadcrumbs, and keyboard selection wrap).

use std::collections::{HashMap, HashSet};

use aexus_contract::{HostId, HostProbeResult, HostSource, HostSpec, OsKind};
use aexus_design::OsIconKind;
use aexus_remote::parse_ssh_command_str;

use super::model::{
    LatencyTier, TimedProbe, breadcrumb_segments, classify_latency_tier, compute_fleet_kpis,
    parent_remote_dir, resolve_host_os_visuals_pure, step_host_selection, validate_drawer_draft,
};

fn sample_host(id: &str, alias: &str, os: OsKind, source: HostSource) -> HostSpec {
    HostSpec {
        id: HostId::new(id),
        alias: alias.to_owned(),
        name: alias.to_owned(),
        hostname: format!("{alias}.example.com"),
        port: 22,
        user: Some("root".to_owned()),
        identity_file: None,
        os,
        default_dir: Some("/srv/app".to_owned()),
        source,
        proxy_jump: None,
    }
}

#[test]
fn fleet_kpis_and_latency_tiers_work() {
    let hosts = vec![
        sample_host("h1", "prod-1", OsKind::Ubuntu, HostSource::User),
        sample_host("h2", "kali-box", OsKind::Kali, HostSource::SshConfig),
        sample_host("h3", "mac-mini", OsKind::MacOs, HostSource::SshConfig),
    ];
    let mut probes = HashMap::new();
    probes.insert(
        HostId::new("h1"),
        TimedProbe {
            result: HostProbeResult {
                host: HostId::new("h1"),
                reachable: true,
                latency_ms: Some(25),
                os_detected: Some(OsKind::Ubuntu),
                remote_home: Some("/home/ubuntu".to_owned()),
                error: None,
            },
            checked_at_ms: 1000,
        },
    );
    probes.insert(
        HostId::new("h2"),
        TimedProbe {
            result: HostProbeResult {
                host: HostId::new("h2"),
                reachable: false,
                latency_ms: None,
                os_detected: None,
                remote_home: None,
                error: Some("timeout".to_owned()),
            },
            checked_at_ms: 1000,
        },
    );
    let mut probing = HashSet::new();
    probing.insert(HostId::new("h3"));
    let kpis = compute_fleet_kpis(&hosts, &probes, &probing);
    assert_eq!(kpis.total, 3);
    assert_eq!(kpis.online, 1);
    assert_eq!(kpis.offline, 1);
    assert_eq!(kpis.probing, 1);
    assert_eq!(kpis.ssh_config_count, 2);
    assert_eq!(kpis.avg_latency_ms, Some(25));
    assert_eq!(
        classify_latency_tier(Some(&probes[&HostId::new("h1")].result)),
        LatencyTier::Fast
    );
    assert_eq!(
        classify_latency_tier(Some(&probes[&HostId::new("h2")].result)),
        LatencyTier::Offline
    );
}

#[test]
fn drawer_validation_and_ssh_quick_paste_work() {
    assert!(!validate_drawer_draft("", "22", "").is_empty());
    assert!(!validate_drawer_draft("host.dev", "99999", "").is_empty());
    assert!(!validate_drawer_draft("host.dev", "22", "bad alias").is_empty());
    assert!(validate_drawer_draft("10.0.0.8", "2222", "gpu-1").is_empty());

    let parsed =
        parse_ssh_command_str("ssh -p 2222 -i ~/.ssh/id_ed25519 -J jump.dev root@10.0.0.8")
            .expect("parsed");
    assert_eq!(parsed.port, Some(2222));
    assert_eq!(parsed.user.as_deref(), Some("root"));
    assert_eq!(parsed.hostname.as_deref(), Some("10.0.0.8"));
    assert_eq!(parsed.proxy_jump.as_deref(), Some("jump.dev"));
}

#[test]
fn os_icon_resolution_and_breadcrumbs_work() {
    let kali = sample_host("h1", "kali-red", OsKind::Kali, HostSource::User);
    let vis = resolve_host_os_visuals_pure(&kali, None, None);
    assert_eq!(vis.os_icon, OsIconKind::Kali);

    let segs = breadcrumb_segments("/srv/projects/aexus");
    assert_eq!(segs.len(), 4);
    assert_eq!(segs[0], ("/".to_owned(), "/".to_owned()));
    assert_eq!(
        segs[3],
        ("aexus".to_owned(), "/srv/projects/aexus".to_owned())
    );
    assert_eq!(parent_remote_dir("/srv/projects/aexus"), "/srv/projects");
    assert_eq!(parent_remote_dir("/"), "/");
}

#[test]
fn keyboard_selection_wraps_cleanly() {
    let hosts = vec![
        sample_host("a", "a", OsKind::Linux, HostSource::User),
        sample_host("b", "b", OsKind::MacOs, HostSource::User),
        sample_host("c", "c", OsKind::Windows, HostSource::User),
    ];
    assert_eq!(step_host_selection(None, &hosts, 1), Some(HostId::new("a")));
    assert_eq!(
        step_host_selection(Some(&HostId::new("a")), &hosts, -1),
        Some(HostId::new("c"))
    );
    assert_eq!(
        step_host_selection(Some(&HostId::new("c")), &hosts, 1),
        Some(HostId::new("a"))
    );
}
