//! Pure view-model types, KPI aggregation, OS/distro resolution, path helpers, and unit tests
//! for `CloudHostsView`.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use aexus_contract::{FileEntry, HostId, HostProbeResult, HostSource, HostSpec, OsKind};
use aexus_design::OsIconKind;
use aexus_remote::{LinuxDistroFlavor, detect_distro_flavor, format_ssh_command_preview};
use gpui::{Pixels, Point};
use serde::{Deserialize, Serialize};

pub(crate) const PREF_VIEW_MODE: &str = "cloud_hosts.view_mode";
pub(crate) const PREF_SORT_ORDER: &str = "cloud_hosts.sort_order";
pub(crate) const PREF_DISTRO_OVERRIDES: &str = "cloud_hosts.distro_overrides";
pub(crate) const PREF_HOST_KEY_POLICIES: &str = "cloud_hosts.host_key_policies";
pub(crate) const PREF_PROBES: &str = "cloud_hosts.probes";

pub(crate) const GRID_CARD_HEIGHT_PX: f32 = 108.0;
pub(crate) const GRID_ROW_HEIGHT_PX: f32 = GRID_CARD_HEIGHT_PX + 10.0;
pub(crate) const LIST_ROW_HEIGHT_PX: f32 = 42.0;
pub(crate) const SFTP_ROW_HEIGHT_PX: f32 = 24.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewMode {
    #[default]
    Grid,
    List,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SortOrder {
    #[default]
    Name,
    Latency,
    LastChecked,
}

impl SortOrder {
    pub const ALL: [Self; 3] = [Self::Name, Self::Latency, Self::LastChecked];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Name => "Name",
            Self::Latency => "Latency",
            Self::LastChecked => "Last checked",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OsFilter {
    #[default]
    All,
    Linux,
    MacOs,
    Windows,
}

impl OsFilter {
    pub const ALL: [Self; 4] = [Self::All, Self::Linux, Self::MacOs, Self::Windows];

    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "All OS",
            Self::Linux => "Linux",
            Self::MacOs => "macOS",
            Self::Windows => "Windows",
        }
    }

    pub const fn matches(self, os: OsKind) -> bool {
        match self {
            Self::All => true,
            Self::Linux => matches!(
                os,
                OsKind::Linux | OsKind::Ubuntu | OsKind::Debian | OsKind::Kali | OsKind::Unknown
            ),
            Self::MacOs => matches!(os, OsKind::MacOs),
            Self::Windows => matches!(os, OsKind::Windows),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StatusFilter {
    #[default]
    All,
    Online,
    Offline,
}

impl StatusFilter {
    pub const ALL: [Self; 3] = [Self::All, Self::Online, Self::Offline];

    pub const fn label(self) -> &'static str {
        match self {
            Self::All => "All Status",
            Self::Online => "Online",
            Self::Offline => "Offline",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LatencyTier {
    Fast,
    Medium,
    Slow,
    Offline,
    Unknown,
}

pub const fn classify_latency_tier(probe: Option<&HostProbeResult>) -> LatencyTier {
    match probe {
        None => LatencyTier::Unknown,
        Some(p) if !p.reachable => LatencyTier::Offline,
        Some(p) => match p.latency_ms {
            Some(ms) if ms < 60 => LatencyTier::Fast,
            Some(ms) if ms <= 180 => LatencyTier::Medium,
            Some(_) => LatencyTier::Slow,
            None => LatencyTier::Fast,
        },
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimedProbe {
    pub result: HostProbeResult,
    pub checked_at_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FleetKpis {
    pub total: usize,
    pub online: usize,
    pub offline: usize,
    pub probing: usize,
    pub ssh_config_count: usize,
    pub avg_latency_ms: Option<u64>,
    pub p95_latency_ms: Option<u64>,
}

pub fn compute_fleet_kpis(
    hosts: &[HostSpec],
    probes: &HashMap<HostId, TimedProbe>,
    probing_hosts: &HashSet<HostId>,
) -> FleetKpis {
    let mut kpis = FleetKpis {
        total: hosts.len(),
        ..FleetKpis::default()
    };
    let mut latencies: Vec<u64> = Vec::new();
    for h in hosts {
        if h.source == HostSource::SshConfig {
            kpis.ssh_config_count += 1;
        }
        if probing_hosts.contains(&h.id) {
            kpis.probing += 1;
        }
        if let Some(tp) = probes.get(&h.id) {
            if tp.result.reachable {
                kpis.online += 1;
                if let Some(ms) = tp.result.latency_ms {
                    latencies.push(ms);
                }
            } else {
                kpis.offline += 1;
            }
        }
    }
    if !latencies.is_empty() {
        latencies.sort_unstable();
        let sum: u64 = latencies.iter().sum();
        kpis.avg_latency_ms = Some(sum / (latencies.len() as u64));
        let idx = ((latencies.len() * 95).div_ceil(100)).saturating_sub(1);
        kpis.p95_latency_ms = latencies.get(idx).copied();
    }
    kpis
}

/// Per-host `StrictHostKeyChecking` policy persisted in SQLite and applied to both
/// `aexus_remote::RemoteService` and `aexus_terminal::TerminalRegistry`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostKeyPolicy {
    #[default]
    AcceptNew,
    Strict,
    Off,
    Inherit,
}

impl HostKeyPolicy {
    pub const ALL: [Self; 4] = [Self::AcceptNew, Self::Strict, Self::Off, Self::Inherit];

    pub const fn label(self) -> &'static str {
        match self {
            Self::AcceptNew => "accept-new",
            Self::Strict => "yes (strict)",
            Self::Off => "no (lab)",
            Self::Inherit => "inherit",
        }
    }

    pub const fn ssh_value(self) -> Option<&'static str> {
        match self {
            Self::AcceptNew => Some("accept-new"),
            Self::Strict => Some("yes"),
            Self::Off => Some("no"),
            Self::Inherit => None,
        }
    }

    pub fn from_ssh_value(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "yes" | "strict" => Self::Strict,
            "no" | "off" => Self::Off,
            "inherit" | "" => Self::Inherit,
            _ => Self::AcceptNew,
        }
    }

    pub const fn to_remote(self) -> aexus_remote::SshHostKeyPolicy {
        match self {
            Self::AcceptNew => aexus_remote::SshHostKeyPolicy::AcceptNew,
            Self::Strict => aexus_remote::SshHostKeyPolicy::Strict,
            Self::Off => aexus_remote::SshHostKeyPolicy::Off,
            Self::Inherit => aexus_remote::SshHostKeyPolicy::Inherit,
        }
    }

    pub const fn to_terminal(self) -> aexus_terminal::SshHostKeyPolicy {
        match self {
            Self::AcceptNew => aexus_terminal::SshHostKeyPolicy::AcceptNew,
            Self::Strict => aexus_terminal::SshHostKeyPolicy::Strict,
            Self::Off => aexus_terminal::SshHostKeyPolicy::Off,
            Self::Inherit => aexus_terminal::SshHostKeyPolicy::Inherit,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OsPlatformChoice {
    #[default]
    Linux,
    MacOs,
    Windows,
}

impl OsPlatformChoice {
    pub const ALL: [Self; 3] = [Self::Linux, Self::MacOs, Self::Windows];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Linux => "Linux",
            Self::MacOs => "macOS",
            Self::Windows => "Windows",
        }
    }

    pub const fn from_os_kind(os: OsKind) -> Self {
        match os {
            OsKind::MacOs => Self::MacOs,
            OsKind::Windows => Self::Windows,
            _ => Self::Linux,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DrawerMode {
    Create,
    Edit { host_id: HostId, source: HostSource },
    Duplicate { from_alias: String },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DraftValidationErrors {
    pub hostname: Option<String>,
    pub port: Option<String>,
    pub alias: Option<String>,
}

impl DraftValidationErrors {
    pub fn is_empty(&self) -> bool {
        self.hostname.is_none() && self.port.is_none() && self.alias.is_none()
    }
}

/// Validates host drawer inputs (`hostname`, `port`, optional `alias`).
pub fn validate_drawer_draft(hostname: &str, port_raw: &str, alias: &str) -> DraftValidationErrors {
    let mut errs = DraftValidationErrors::default();
    let host_trim = hostname.trim();
    if host_trim.is_empty() {
        errs.hostname = Some("Hostname or IP address is required.".to_owned());
    } else if host_trim.chars().any(char::is_whitespace) {
        errs.hostname = Some("Hostname cannot contain whitespace.".to_owned());
    }
    let port_trim = port_raw.trim();
    if !port_trim.is_empty() {
        match port_trim.parse::<u16>() {
            Ok(p) if p > 0 => {}
            _ => errs.port = Some("Port must be a number between 1 and 65535.".to_owned()),
        }
    }
    if alias.trim().chars().any(char::is_whitespace) {
        errs.alias = Some("Alias cannot contain whitespace.".to_owned());
    }
    errs
}

/// Pure form metadata for the Add/Edit Host drawer (text values live in `NativeTextInput`s).
#[derive(Debug, Clone)]
pub struct HostDrawerState {
    pub mode: DrawerMode,
    pub os_platform: OsPlatformChoice,
    pub distro: LinuxDistroFlavor,
    pub host_key_policy: HostKeyPolicy,
    pub quick_paste_feedback: Option<String>,
    pub validation: DraftValidationErrors,
    pub test_probing: bool,
    pub test_result: Option<HostProbeResult>,
}

impl HostDrawerState {
    pub fn new_create() -> Self {
        Self {
            mode: DrawerMode::Create,
            os_platform: OsPlatformChoice::Linux,
            distro: LinuxDistroFlavor::Ubuntu,
            host_key_policy: HostKeyPolicy::AcceptNew,
            quick_paste_feedback: None,
            validation: DraftValidationErrors::default(),
            test_probing: false,
            test_result: None,
        }
    }

    pub fn from_host(
        mode: DrawerMode,
        host: &HostSpec,
        distro_override: Option<LinuxDistroFlavor>,
        policy: HostKeyPolicy,
    ) -> Self {
        let os_platform = OsPlatformChoice::from_os_kind(host.os);
        let distro = distro_override.unwrap_or_else(|| {
            detect_distro_flavor(
                &host.alias,
                &host.name,
                &host.hostname,
                host.user.as_deref(),
                host.os,
            )
            .unwrap_or(LinuxDistroFlavor::GenericLinux)
        });
        Self {
            mode,
            os_platform,
            distro,
            host_key_policy: policy,
            quick_paste_feedback: None,
            validation: DraftValidationErrors::default(),
            test_probing: false,
            test_result: None,
        }
    }

    pub fn effective_os_kind(&self) -> OsKind {
        match self.os_platform {
            OsPlatformChoice::MacOs => OsKind::MacOs,
            OsPlatformChoice::Windows => OsKind::Windows,
            OsPlatformChoice::Linux => self.distro.to_os_kind(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostVisuals {
    pub os_icon: OsIconKind,
    pub label: &'static str,
    pub accent_rgb: u32,
}

pub const fn distro_to_os_icon(distro: LinuxDistroFlavor) -> OsIconKind {
    match distro {
        LinuxDistroFlavor::Kali => OsIconKind::Kali,
        LinuxDistroFlavor::Ubuntu => OsIconKind::Ubuntu,
        LinuxDistroFlavor::Debian => OsIconKind::Debian,
        LinuxDistroFlavor::Rocky => OsIconKind::Rocky,
        LinuxDistroFlavor::Arch => OsIconKind::Arch,
        LinuxDistroFlavor::Alpine => OsIconKind::Alpine,
        _ => OsIconKind::Ubuntu,
    }
}

pub fn distro_from_pref_str(raw: &str) -> Option<LinuxDistroFlavor> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "kali" => Some(LinuxDistroFlavor::Kali),
        "ubuntu" => Some(LinuxDistroFlavor::Ubuntu),
        "debian" => Some(LinuxDistroFlavor::Debian),
        "rocky" => Some(LinuxDistroFlavor::Rocky),
        "alma" => Some(LinuxDistroFlavor::Alma),
        "arch" => Some(LinuxDistroFlavor::Arch),
        "alpine" => Some(LinuxDistroFlavor::Alpine),
        "fedora" => Some(LinuxDistroFlavor::Fedora),
        "centos" => Some(LinuxDistroFlavor::CentOs),
        "rhel" => Some(LinuxDistroFlavor::Rhel),
        "opensuse" | "suse" => Some(LinuxDistroFlavor::OpenSuse),
        "nixos" => Some(LinuxDistroFlavor::NixOs),
        "linux" | "generic" => Some(LinuxDistroFlavor::GenericLinux),
        _ => None,
    }
}

pub const fn distro_to_pref_str(d: LinuxDistroFlavor) -> &'static str {
    match d {
        LinuxDistroFlavor::Kali => "kali",
        LinuxDistroFlavor::Ubuntu => "ubuntu",
        LinuxDistroFlavor::Debian => "debian",
        LinuxDistroFlavor::Rocky => "rocky",
        LinuxDistroFlavor::Alma => "alma",
        LinuxDistroFlavor::Arch => "arch",
        LinuxDistroFlavor::Alpine => "alpine",
        LinuxDistroFlavor::Fedora => "fedora",
        LinuxDistroFlavor::CentOs => "centos",
        LinuxDistroFlavor::Rhel => "rhel",
        LinuxDistroFlavor::OpenSuse => "opensuse",
        LinuxDistroFlavor::NixOs => "nixos",
        LinuxDistroFlavor::GenericLinux => "linux",
    }
}

pub fn resolve_host_os_visuals_pure(
    host: &HostSpec,
    probe: Option<&HostProbeResult>,
    distro_override: Option<LinuxDistroFlavor>,
) -> HostVisuals {
    let effective_os = probe
        .and_then(|p| p.os_detected)
        .filter(|os| *os != OsKind::Unknown)
        .unwrap_or(host.os);

    match effective_os {
        OsKind::MacOs => HostVisuals {
            os_icon: OsIconKind::MacOs,
            label: "macOS",
            accent_rgb: 0x94A3B8,
        },
        OsKind::Windows => HostVisuals {
            os_icon: OsIconKind::Windows,
            label: "Windows",
            accent_rgb: 0x00A4EF,
        },
        _ => {
            let flavor = distro_override
                .or_else(|| {
                    detect_distro_flavor(
                        &host.alias,
                        &host.name,
                        &host.hostname,
                        host.user.as_deref(),
                        effective_os,
                    )
                })
                .unwrap_or(LinuxDistroFlavor::GenericLinux);
            HostVisuals {
                os_icon: distro_to_os_icon(flavor),
                label: flavor.label(),
                accent_rgb: flavor.accent_rgb(),
            }
        }
    }
}

pub fn parse_proxy_jump_hops(proxy_jump: Option<&str>) -> Vec<String> {
    proxy_jump
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

pub fn format_auth_label(host: &HostSpec) -> String {
    if let Some(id_file) = host
        .identity_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let base = id_file.rsplit(['/', '\\']).next().unwrap_or(id_file);
        format!("Key: {base}")
    } else if host.source == HostSource::SshConfig {
        "SSH config".to_owned()
    } else {
        "Agent / default key".to_owned()
    }
}

pub fn format_ssh_command_for_host(host: &HostSpec, policy: HostKeyPolicy) -> String {
    format_ssh_command_preview(
        &host.hostname,
        host.user.as_deref(),
        host.port,
        host.identity_file.as_deref(),
        host.proxy_jump.as_deref(),
        policy.ssh_value(),
    )
}

pub fn format_checked_ago(checked_at_ms: i64, now_ms: i64) -> String {
    let delta_secs = ((now_ms - checked_at_ms).max(0)) / 1000;
    if delta_secs < 10 {
        "just now".to_owned()
    } else if delta_secs < 60 {
        format!("{delta_secs}s ago")
    } else if delta_secs < 3600 {
        format!("{}m ago", delta_secs / 60)
    } else if delta_secs < 86_400 {
        format!("{}h ago", delta_secs / 3600)
    } else {
        format!("{}d ago", delta_secs / 86_400)
    }
}

pub fn format_byte_size(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * 1024;
    const GB: u64 = 1024 * 1024 * 1024;
    if bytes >= GB {
        format!("{:.1} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.1} KB", bytes as f64 / KB as f64)
    } else {
        format!("{bytes} B")
    }
}

pub fn parent_remote_dir(current: &str) -> String {
    let trimmed = current.trim();
    if trimmed.is_empty() || trimmed == "/" || trimmed == "~" || trimmed == "." {
        return "/".to_owned();
    }
    let normalized = trimmed.replace('\\', "/");
    let stripped = normalized.trim_end_matches('/');
    if let Some((parent, _)) = stripped.rsplit_once('/') {
        if parent.is_empty() {
            "/".to_owned()
        } else {
            parent.to_owned()
        }
    } else {
        "/".to_owned()
    }
}

/// Splits a remote path into `(label, full_path)` clickable breadcrumb segments.
pub fn breadcrumb_segments(path: &str) -> Vec<(String, String)> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return vec![("/".to_owned(), "/".to_owned())];
    }
    if trimmed == "~" || trimmed == "~/" {
        return vec![("~".to_owned(), "~".to_owned())];
    }
    let norm = trimmed.replace('\\', "/");
    let is_abs = norm.starts_with('/');
    let mut out = Vec::new();
    let mut acc = String::new();
    if is_abs {
        out.push(("/".to_owned(), "/".to_owned()));
        acc.push('/');
    }
    for seg in norm.split('/').filter(|s| !s.is_empty()) {
        if !acc.is_empty() && !acc.ends_with('/') {
            acc.push('/');
        }
        acc.push_str(seg);
        out.push((seg.to_owned(), acc.clone()));
    }
    if out.is_empty() {
        out.push(("/".to_owned(), "/".to_owned()));
    }
    out
}

pub fn step_host_selection(
    current: Option<&HostId>,
    visible: &[HostSpec],
    delta: isize,
) -> Option<HostId> {
    if visible.is_empty() {
        return None;
    }
    let cur_idx = current.and_then(|id| visible.iter().position(|h| &h.id == id));
    let next_idx = match cur_idx {
        None => {
            if delta < 0 {
                visible.len() - 1
            } else {
                0
            }
        }
        Some(idx) => {
            let len = visible.len() as isize;
            ((idx as isize + delta).rem_euclid(len)) as usize
        }
    };
    visible.get(next_idx).map(|h| h.id.clone())
}

#[derive(Debug, Clone)]
pub struct BrowseState {
    pub host_id: HostId,
    pub current_dir: String,
    pub entries: Arc<[FileEntry]>,
    pub loading: bool,
    pub error: Option<String>,
    pub request_seq: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BannerKind {
    Info,
    Success,
    Error,
}

#[derive(Debug, Clone)]
pub struct StatusBanner {
    pub kind: BannerKind,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct HostContextMenu {
    pub host_id: HostId,
    pub position: Point<Pixels>,
}

#[derive(Debug, Clone)]
pub struct CachedFleetSnapshot {
    pub generation: u64,
    pub all_hosts: Vec<HostSpec>,
    pub visible_hosts: Arc<[HostSpec]>,
    pub kpis: FleetKpis,
    pub mounted_projects_by_host: Arc<HashMap<HostId, Vec<String>>>,
}
