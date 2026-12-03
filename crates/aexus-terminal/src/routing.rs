use std::collections::HashMap;
use std::path::Path;

use aexus_contract::{HostId, HostSpec, TerminalRouteContext, TerminalRoutingLevel};

/// Resolves the target `(HostId, cwd, TerminalRoutingLevel)` using the exact
/// 5-level smart terminal routing priority:
///
/// 1. Left sidebar selected host (`sidebar_selected_host`)
/// 2. Active Cloud Host Studio host (`active_cloud_host`)
/// 3. Active AI session cwd (`active_session_cwd`)
/// 4. Active editor file workspace (`active_file_workspace`)
/// 5. Fallback workspace / user home dir (`fallback_cwd`)
pub fn resolve_terminal_target(
    ctx: &TerminalRouteContext,
) -> (HostId, String, TerminalRoutingLevel) {
    resolve_terminal_target_with_hosts(ctx, None)
}

/// Same 5-level smart routing as [`resolve_terminal_target`], with optional
/// host metadata lookup (for `HostSpec::default_dir` on remote hosts).
pub fn resolve_terminal_target_with_hosts(
    ctx: &TerminalRouteContext,
    hosts: Option<&HashMap<HostId, HostSpec>>,
) -> (HostId, String, TerminalRoutingLevel) {
    // Level 1: Left sidebar selected host / explicit target
    if let Some(host) = ctx
        .sidebar_selected_host
        .as_ref()
        .filter(|h| !h.as_str().trim().is_empty())
    {
        let cwd = resolve_cwd_for_host(host, ctx, hosts);
        return (host.clone(), cwd, TerminalRoutingLevel::ExplicitTarget);
    }

    // Level 2: Active Cloud Host Studio host
    if let Some(host) = ctx
        .active_cloud_host
        .as_ref()
        .filter(|h| !h.as_str().trim().is_empty())
    {
        let cwd = resolve_cwd_for_host(host, ctx, hosts);
        return (host.clone(), cwd, TerminalRoutingLevel::ActiveCloudHost);
    }

    // Level 3: Active AI session remote/local cwd
    if let Some(session_res) = &ctx.active_session_cwd {
        let cwd = if !session_res.path.trim().is_empty() {
            normalize_dir_if_local_file(&session_res.host, &session_res.path)
        } else {
            resolve_cwd_for_host(&session_res.host, ctx, hosts)
        };
        return (
            session_res.host.clone(),
            cwd,
            TerminalRoutingLevel::ActiveSessionCwd,
        );
    }

    // Level 4: Active editor file workspace
    if let Some(workspace_res) = &ctx.active_file_workspace {
        let cwd = if !workspace_res.path.trim().is_empty() {
            normalize_dir_if_local_file(&workspace_res.host, &workspace_res.path)
        } else {
            resolve_cwd_for_host(&workspace_res.host, ctx, hosts)
        };
        return (
            workspace_res.host.clone(),
            cwd,
            TerminalRoutingLevel::ActiveFileWorkspace,
        );
    }

    // Level 5: Fallback workspace / user home directory
    (
        HostId::local(),
        normalize_local_fallback(&ctx.fallback_cwd),
        TerminalRoutingLevel::FallbackCwd,
    )
}

fn normalize_dir_if_local_file(host: &HostId, raw_path: &str) -> String {
    let trimmed = raw_path.trim();
    if host.is_local() {
        let p = Path::new(trimmed);
        if std::fs::metadata(p).is_ok_and(|m| m.is_file())
            && let Some(parent) = p.parent()
        {
            return parent.to_string_lossy().into_owned();
        }
    }
    trimmed.to_owned()
}

fn resolve_cwd_for_host(
    host: &HostId,
    ctx: &TerminalRouteContext,
    hosts: Option<&HashMap<HostId, HostSpec>>,
) -> String {
    if let Some(session_res) = &ctx.active_session_cwd
        && hosts_match(&session_res.host, host, hosts)
        && !session_res.path.trim().is_empty()
    {
        return normalize_dir_if_local_file(host, &session_res.path);
    }

    if let Some(workspace_res) = &ctx.active_file_workspace
        && hosts_match(&workspace_res.host, host, hosts)
        && !workspace_res.path.trim().is_empty()
    {
        return normalize_dir_if_local_file(host, &workspace_res.path);
    }

    if let Some(spec) = hosts.and_then(|map| lookup_host_spec(map, host))
        && let Some(default_dir) = spec.default_dir.as_ref().filter(|d| !d.trim().is_empty())
    {
        return default_dir.clone();
    }

    if host.is_local() {
        normalize_local_fallback(&ctx.fallback_cwd)
    } else {
        "~".to_owned()
    }
}

fn hosts_match(
    a: &HostId,
    b: &HostId,
    hosts: Option<&HashMap<HostId, HostSpec>>,
) -> bool {
    if a == b {
        return true;
    }
    let Some(map) = hosts else {
        return false;
    };
    match (lookup_host_spec(map, a), lookup_host_spec(map, b)) {
        (Some(sa), Some(sb)) => sa.id == sb.id,
        _ => false,
    }
}

fn normalize_local_fallback(fallback_cwd: &str) -> String {
    let trimmed = fallback_cwd.trim();
    if !trimmed.is_empty() {
        return trimmed.to_owned();
    }
    if let Some(home) = dirs::home_dir() {
        return home.to_string_lossy().into_owned();
    }
    std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".to_owned())
}

/// Resolves a `HostSpec` by exact `id`, then exact `alias`, case-insensitive `alias`,
/// exact `hostname`, and case-insensitive `name` (matching `HostCatalog::resolve`).
pub(crate) fn lookup_host_spec<'a>(
    hosts: &'a HashMap<HostId, HostSpec>,
    host: &HostId,
) -> Option<&'a HostSpec> {
    if let Some(spec) = hosts.get(host) {
        return Some(spec);
    }
    let query = host.as_str().trim();
    if query.is_empty() {
        return None;
    }
    hosts
        .values()
        .find(|h| h.alias == query)
        .or_else(|| hosts.values().find(|h| h.alias.eq_ignore_ascii_case(query)))
        .or_else(|| hosts.values().find(|h| h.hostname == query))
        .or_else(|| hosts.values().find(|h| h.name.eq_ignore_ascii_case(query)))
}

#[cfg(test)]
mod tests {
    use aexus_contract::ResourceId;

    use super::*;

    fn sample_remote_spec(id: &str, alias: &str, default_dir: Option<&str>) -> HostSpec {
        HostSpec {
            id: HostId::new(id),
            alias: alias.to_owned(),
            name: alias.to_owned(),
            hostname: "10.0.0.8".to_owned(),
            port: 22,
            user: Some("djf".to_owned()),
            identity_file: None,
            os: aexus_contract::OsKind::Linux,
            default_dir: default_dir.map(ToOwned::to_owned),
            source: aexus_contract::HostSource::SshConfig,
            proxy_jump: None,
        }
    }

    #[test]
    fn remote_project_folder_routes_to_selected_remote_path_over_default_dir_and_local_fallback() {
        let remote = HostId::new("bupt208");
        let mut hosts = HashMap::new();
        let spec = sample_remote_spec("host-bupt208", "bupt208", Some("/home/djf"));
        hosts.insert(spec.id.clone(), spec);

        let ctx = TerminalRouteContext {
            sidebar_selected_host: Some(remote.clone()),
            active_cloud_host: Some(remote.clone()),
            active_session_cwd: Some(ResourceId::local("/Users/djf/develop/local-repo")),
            active_file_workspace: Some(ResourceId::remote(
                remote.clone(),
                "/home/djf/develop/hacking-opensource",
            )),
            fallback_cwd: "/Users/djf/develop/local-repo".to_owned(),
        };

        let (host, cwd, level) = resolve_terminal_target_with_hosts(&ctx, Some(&hosts));
        assert_eq!(host, remote);
        assert_eq!(cwd, "/home/djf/develop/hacking-opensource");
        assert_eq!(level, TerminalRoutingLevel::ExplicitTarget);
    }

    #[test]
    fn remote_project_matches_alias_against_canonical_host_id() {
        let mut hosts = HashMap::new();
        let spec = sample_remote_spec("host-bupt208", "bupt208", Some("/home/djf"));
        hosts.insert(spec.id.clone(), spec);

        let ctx = TerminalRouteContext {
            sidebar_selected_host: Some(HostId::new("bupt208")),
            active_cloud_host: None,
            active_session_cwd: None,
            active_file_workspace: Some(ResourceId::remote(
                HostId::new("host-bupt208"),
                "/home/djf/develop/hacking-opensource",
            )),
            fallback_cwd: "/Users/djf".to_owned(),
        };

        let (host, cwd, level) = resolve_terminal_target_with_hosts(&ctx, Some(&hosts));
        assert_eq!(host, HostId::new("bupt208"));
        assert_eq!(cwd, "/home/djf/develop/hacking-opensource");
        assert_eq!(level, TerminalRoutingLevel::ExplicitTarget);
    }

    #[test]
    fn local_project_folder_routes_to_local_host_and_directory() {
        let ctx = TerminalRouteContext {
            sidebar_selected_host: None,
            active_cloud_host: None,
            active_session_cwd: None,
            active_file_workspace: Some(ResourceId::local("/tmp/my-local-project")),
            fallback_cwd: "/tmp/my-local-project".to_owned(),
        };

        let (host, cwd, level) = resolve_terminal_target(&ctx);
        assert!(host.is_local());
        assert_eq!(cwd, "/tmp/my-local-project");
        assert_eq!(level, TerminalRoutingLevel::ActiveFileWorkspace);
    }
}
