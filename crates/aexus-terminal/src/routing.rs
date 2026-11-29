use std::collections::HashMap;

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
    if let Some(host) = ctx.sidebar_selected_host.as_ref().filter(|h| !h.as_str().trim().is_empty()) {
        let cwd = resolve_cwd_for_host(host, ctx, hosts);
        return (host.clone(), cwd, TerminalRoutingLevel::ExplicitTarget);
    }

    // Level 2: Active Cloud Host Studio host
    if let Some(host) = ctx.active_cloud_host.as_ref().filter(|h| !h.as_str().trim().is_empty()) {
        let cwd = resolve_cwd_for_host(host, ctx, hosts);
        return (host.clone(), cwd, TerminalRoutingLevel::ActiveCloudHost);
    }

    // Level 3: Active AI session remote/local cwd
    if let Some(session_res) = &ctx.active_session_cwd {
        let cwd = if !session_res.path.trim().is_empty() {
            session_res.path.clone()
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
            workspace_res.path.clone()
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

fn resolve_cwd_for_host(
    host: &HostId,
    ctx: &TerminalRouteContext,
    hosts: Option<&HashMap<HostId, HostSpec>>,
) -> String {
    if let Some(session_res) = &ctx.active_session_cwd
        && &session_res.host == host
        && !session_res.path.trim().is_empty()
    {
        return session_res.path.clone();
    }

    if let Some(workspace_res) = &ctx.active_file_workspace
        && &workspace_res.host == host
        && !workspace_res.path.trim().is_empty()
    {
        return workspace_res.path.clone();
    }

    if let Some(spec) = hosts.and_then(|map| map.get(host))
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
