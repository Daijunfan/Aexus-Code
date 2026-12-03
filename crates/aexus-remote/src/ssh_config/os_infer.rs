//! Operating system and fine-grained Linux distribution flavor inference for SSH hosts.

use aexus_contract::OsKind;

/// Fine-grained Linux distribution flavor recognized from host metadata or manual selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LinuxDistroFlavor {
    Kali,
    Ubuntu,
    Debian,
    Rocky,
    Alma,
    Arch,
    Alpine,
    Fedora,
    CentOs,
    Rhel,
    OpenSuse,
    NixOs,
    GenericLinux,
}

impl LinuxDistroFlavor {
    pub const SELECTABLE: [Self; 8] = [
        Self::Ubuntu,
        Self::Debian,
        Self::Kali,
        Self::Rocky,
        Self::Arch,
        Self::Alpine,
        Self::Fedora,
        Self::GenericLinux,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            Self::Kali => "Kali Linux",
            Self::Ubuntu => "Ubuntu",
            Self::Debian => "Debian",
            Self::Rocky => "Rocky Linux",
            Self::Alma => "AlmaLinux",
            Self::Arch => "Arch Linux",
            Self::Alpine => "Alpine",
            Self::Fedora => "Fedora",
            Self::CentOs => "CentOS",
            Self::Rhel => "RHEL",
            Self::OpenSuse => "openSUSE",
            Self::NixOs => "NixOS",
            Self::GenericLinux => "Linux",
        }
    }

    pub const fn short_tag(self) -> &'static str {
        match self {
            Self::Kali => "KALI",
            Self::Ubuntu => "UBUNTU",
            Self::Debian => "DEBIAN",
            Self::Rocky => "ROCKY",
            Self::Alma => "ALMA",
            Self::Arch => "ARCH",
            Self::Alpine => "ALPINE",
            Self::Fedora => "FEDORA",
            Self::CentOs => "CENTOS",
            Self::Rhel => "RHEL",
            Self::OpenSuse => "SUSE",
            Self::NixOs => "NIXOS",
            Self::GenericLinux => "LINUX",
        }
    }

    /// Brand tint RGB (`0xRRGGBB`) for distro squircles and chips.
    pub const fn accent_rgb(self) -> u32 {
        match self {
            Self::Kali => 0x2563EB,
            Self::Ubuntu => 0xE95420,
            Self::Debian => 0xD70A53,
            Self::Rocky => 0x10B981,
            Self::Alma => 0x0EA5E9,
            Self::Arch => 0x1793D1,
            Self::Alpine => 0x0D597F,
            Self::Fedora => 0x3C6EB4,
            Self::CentOs => 0x932279,
            Self::Rhel => 0xEE0000,
            Self::OpenSuse => 0x73BA25,
            Self::NixOs => 0x5277C3,
            Self::GenericLinux => 0x38BDF8,
        }
    }

    pub const fn to_os_kind(self) -> OsKind {
        match self {
            Self::Kali => OsKind::Kali,
            Self::Ubuntu => OsKind::Ubuntu,
            Self::Debian => OsKind::Debian,
            _ => OsKind::Linux,
        }
    }
}

pub(crate) fn detect_linux_flavor_from_lower(
    lower: &str,
    tokens: &[&str],
) -> Option<LinuxDistroFlavor> {
    if lower.contains("kali") {
        Some(LinuxDistroFlavor::Kali)
    } else if lower.contains("ubuntu") || tokens.contains(&"popos") || tokens.contains(&"mint") {
        Some(LinuxDistroFlavor::Ubuntu)
    } else if lower.contains("debian") || lower.contains("raspbian") {
        Some(LinuxDistroFlavor::Debian)
    } else if tokens.contains(&"rocky") || lower.contains("rockylinux") {
        Some(LinuxDistroFlavor::Rocky)
    } else if tokens.contains(&"alma") || lower.contains("almalinux") {
        Some(LinuxDistroFlavor::Alma)
    } else if tokens.contains(&"arch")
        || lower.contains("archlinux")
        || tokens.contains(&"manjaro")
    {
        Some(LinuxDistroFlavor::Arch)
    } else if tokens.contains(&"alpine") {
        Some(LinuxDistroFlavor::Alpine)
    } else if tokens.contains(&"fedora") {
        Some(LinuxDistroFlavor::Fedora)
    } else if tokens.contains(&"centos") {
        Some(LinuxDistroFlavor::CentOs)
    } else if tokens.contains(&"rhel") || lower.contains("redhat") {
        Some(LinuxDistroFlavor::Rhel)
    } else if tokens.contains(&"suse") || lower.contains("opensuse") {
        Some(LinuxDistroFlavor::OpenSuse)
    } else if tokens.contains(&"nixos") {
        Some(LinuxDistroFlavor::NixOs)
    } else if lower.contains("linux") || tokens.contains(&"gentoo") {
        Some(LinuxDistroFlavor::GenericLinux)
    } else {
        None
    }
}

/// Detects a fine-grained [`LinuxDistroFlavor`] when a host is Linux-family (or `Unknown` with Linux hints).
pub fn detect_distro_flavor(
    alias: &str,
    name: &str,
    hostname: &str,
    user: Option<&str>,
    os: OsKind,
) -> Option<LinuxDistroFlavor> {
    if matches!(os, OsKind::MacOs | OsKind::Windows) {
        return None;
    }
    match os {
        OsKind::Kali => return Some(LinuxDistroFlavor::Kali),
        OsKind::Ubuntu => return Some(LinuxDistroFlavor::Ubuntu),
        OsKind::Debian => return Some(LinuxDistroFlavor::Debian),
        _ => {}
    }

    let mut combined = String::with_capacity(alias.len() + name.len() + hostname.len() + 24);
    combined.push_str(alias);
    combined.push(' ');
    combined.push_str(name);
    combined.push(' ');
    combined.push_str(hostname);
    if let Some(u) = user {
        combined.push(' ');
        combined.push_str(u);
    }
    let lower = combined.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();

    detect_linux_flavor_from_lower(&lower, &tokens)
        .or_else(|| (os == OsKind::Linux).then_some(LinuxDistroFlavor::GenericLinux))
}

/// Sanitizes an arbitrary display name or hostname into a valid OpenSSH host alias.
pub fn sanitize_ssh_alias(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "cloud-host".to_owned();
    }
    let mut out = String::with_capacity(trimmed.len());
    let mut prev_ws = false;
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push('-');
            }
            prev_ws = true;
        } else {
            prev_ws = false;
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '@' | '-') {
                out.push(ch);
            } else {
                out.push('-');
            }
        }
    }
    let cleaned = out.trim_matches('-').to_owned();
    if cleaned.is_empty() {
        "cloud-host".to_owned()
    } else {
        cleaned
    }
}

/// Infers an [`OsKind`] from SSH alias, hostname, user, and optional metadata hints.
///
/// Checks macOS/Darwin before Windows so substrings like `"darwin"` never falsely match `"win"`.
pub fn infer_os_kind(
    alias: &str,
    hostname: &str,
    user: Option<&str>,
    extra_hints: &[&str],
) -> OsKind {
    let mut combined = String::new();
    combined.push_str(alias);
    combined.push(' ');
    combined.push_str(hostname);
    if let Some(u) = user {
        combined.push(' ');
        combined.push_str(u);
    }
    for hint in extra_hints {
        combined.push(' ');
        combined.push_str(hint);
    }

    let lower = combined.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();

    if lower.contains("macos")
        || lower.contains("darwin")
        || lower.contains("osx")
        || lower.contains("macbook")
        || tokens.contains(&"mac")
    {
        return OsKind::MacOs;
    }
    if lower.contains("windows")
        || lower.contains("win32")
        || lower.contains("win64")
        || tokens
            .iter()
            .any(|t| *t == "win" || t.starts_with("win10") || t.starts_with("win11"))
    {
        return OsKind::Windows;
    }
    detect_linux_flavor_from_lower(&lower, &tokens)
        .map(LinuxDistroFlavor::to_os_kind)
        .unwrap_or(OsKind::Unknown)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_rocky_arch_alpine_and_sanitizes_aliases() {
        assert_eq!(
            detect_distro_flavor("rocky-gpu", "Rocky 9", "10.0.0.1", None, OsKind::Linux),
            Some(LinuxDistroFlavor::Rocky)
        );
        assert_eq!(
            detect_distro_flavor("arch-dev", "Arch", "10.0.0.2", None, OsKind::Linux),
            Some(LinuxDistroFlavor::Arch)
        );
        assert_eq!(
            detect_distro_flavor("alpine-edge", "Alpine", "10.0.0.3", None, OsKind::Linux),
            Some(LinuxDistroFlavor::Alpine)
        );
        assert_eq!(sanitize_ssh_alias("  My GPU Server #1 "), "My-GPU-Server--1");
    }
}
