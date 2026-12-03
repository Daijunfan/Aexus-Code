use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use aexus_contract::{FileEntry, HostId, HostSource, HostSpec, OsKind, ResourceId};
use uuid::Uuid;

use crate::{
    CacheLookup, ControlMasterBuilder, ControlMasterConfig, DEFAULT_FRESH_TTL, DEFAULT_STALE_TTL,
    HostCatalog, RemoteCache, RemoteError, SwrCache, TransportChannel, infer_os_kind,
    is_windows_drive_path, join_remote_path, load_ssh_config_hosts, normalize_display_path,
    normalize_sftp_path, parse_probe_output, parse_sftp_ls_output, parse_ssh_config_str,
};
#[cfg(unix)]
use crate::RemoteService;

fn sample_host(alias: &str, hostname: &str, os: OsKind, source: HostSource) -> HostSpec {
    HostSpec {
        id: HostId::new(alias),
        alias: alias.to_owned(),
        name: alias.to_owned(),
        hostname: hostname.to_owned(),
        port: 22,
        user: Some("dev".to_owned()),
        identity_file: Some("~/.ssh/id_ed25519".to_owned()),
        os,
        default_dir: Some("/home/dev".to_owned()),
        source,
        proxy_jump: None,
    }
}

fn temp_test_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("aexus-remote-{prefix}-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

// ============================================================================
// 1. SSH Config Parser & OS Inference Tests
// ============================================================================

#[test]
fn ssh_config_parses_directives_proxyjump_and_skips_wildcards() {
    let cfg = r#"
# Global defaults
Host *
    User globaluser
    Port 2200
    IdentityFile ~/.ssh/id_global
    ServerAliveInterval 60

Host kali-lab
    HostName 10.10.0.50
    User kali
    Port 2222
    IdentityFile ~/.ssh/kali_ed25519
    ProxyJump bastion.example.com

Host prod-ubuntu
    HostName=192.168.1.20
    User=ubuntu

Host *.internal !ignored-host
    User nobody

Match host *.internal
    User matchuser

Host web-1 web-2
    HostName 10.0.0.10
    ProxyJump none
"#;

    let hosts = parse_ssh_config_str(cfg);
    let aliases: Vec<&str> = hosts.iter().map(|h| h.alias.as_str()).collect();
    assert_eq!(aliases, vec!["kali-lab", "prod-ubuntu", "web-1", "web-2"]);

    let kali = &hosts[0];
    assert_eq!(kali.hostname, "10.10.0.50");
    assert_eq!(kali.user.as_deref(), Some("kali"));
    assert_eq!(kali.port, 2222);
    assert_eq!(kali.proxy_jump.as_deref(), Some("bastion.example.com"));
    assert_eq!(kali.os, OsKind::Kali);
    assert_eq!(kali.source, HostSource::SshConfig);
    assert!(kali
        .identity_file
        .as_deref()
        .unwrap()
        .ends_with("kali_ed25519"));

    // Inherits Port + IdentityFile from `Host *`, keeps own User
    let ubuntu = &hosts[1];
    assert_eq!(ubuntu.hostname, "192.168.1.20");
    assert_eq!(ubuntu.user.as_deref(), Some("ubuntu"));
    assert_eq!(ubuntu.port, 2200);
    assert_eq!(ubuntu.os, OsKind::Ubuntu);
    assert!(ubuntu
        .identity_file
        .as_deref()
        .unwrap()
        .ends_with("id_global"));

    // Multi-alias host inherits global user/port, ignores `ProxyJump none`
    let web1 = &hosts[2];
    let web2 = &hosts[3];
    assert_eq!(web1.user.as_deref(), Some("globaluser"));
    assert_eq!(web2.user.as_deref(), Some("globaluser"));
    assert_eq!(web1.proxy_jump, None);
    assert_eq!(web2.proxy_jump, None);
}

#[test]
fn ssh_config_resolves_include_globs_and_prevents_cycles() {
    let dir = temp_test_dir("include");
    let conf_d = dir.join("config.d");
    fs::create_dir_all(&conf_d).unwrap();

    let main_cfg = dir.join("config");
    let sub_a = conf_d.join("01-debian.conf");
    let sub_b = conf_d.join("02-win.conf");

    fs::write(
        &main_cfg,
        r#"
Include config.d/*.conf

Host mac-mini
    HostName 10.0.0.99
    User djf
"#,
    )
    .unwrap();

    // Include main config back to verify cycle guard
    fs::write(
        &sub_a,
        format!(
            "Include {}\nHost deb-box\n  HostName 10.0.0.11\n  User debian\n",
            main_cfg.display()
        ),
    )
    .unwrap();

    fs::write(
        &sub_b,
        "Host win11-gpu\n  HostName 10.0.0.12\n  User administrator\n  ProxyJump jump-box\n",
    )
    .unwrap();

    let hosts = load_ssh_config_hosts(Some(&main_cfg)).unwrap();
    let aliases: Vec<&str> = hosts.iter().map(|h| h.alias.as_str()).collect();
    assert_eq!(aliases, vec!["deb-box", "win11-gpu", "mac-mini"]);

    assert_eq!(hosts[0].os, OsKind::Debian);
    assert_eq!(hosts[1].os, OsKind::Windows);
    assert_eq!(hosts[1].proxy_jump.as_deref(), Some("jump-box"));
    assert_eq!(hosts[2].os, OsKind::MacOs);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn os_inference_handles_all_distros_and_avoids_darwin_win_collision() {
    assert_eq!(infer_os_kind("kali-sec", "10.0.0.1", None, &[]), OsKind::Kali);
    assert_eq!(
        infer_os_kind("srv-1", "10.0.0.2", Some("ubuntu"), &[]),
        OsKind::Ubuntu
    );
    assert_eq!(
        infer_os_kind("debian-arm", "10.0.0.3", None, &[]),
        OsKind::Debian
    );
    assert_eq!(
        infer_os_kind("win-build", "10.0.0.4", None, &[]),
        OsKind::Windows
    );
    assert_eq!(
        infer_os_kind("dev", "windows-vm.local", None, &[]),
        OsKind::Windows
    );
    // "darwin" contains "win" — must resolve to MacOs, NOT Windows!
    assert_eq!(
        infer_os_kind("darwin-arm64", "10.0.0.5", None, &[]),
        OsKind::MacOs
    );
    assert_eq!(
        infer_os_kind("mac-studio", "10.0.0.6", None, &[]),
        OsKind::MacOs
    );
    assert_eq!(
        infer_os_kind("alpine-edge", "10.0.0.7", None, &[]),
        OsKind::Linux
    );
    assert_eq!(
        infer_os_kind("mystery", "10.0.0.8", Some("root"), &[]),
        OsKind::Unknown
    );
}

// ============================================================================
// 2. HostCatalog Deduplication & URI Routing Tests
// ============================================================================

#[test]
fn catalog_deduplicates_by_alias_with_user_priority_and_routes_uris() {
    let mut user_ubuntu = sample_host("prod-ubuntu", "10.20.30.40", OsKind::Ubuntu, HostSource::User);
    user_ubuntu.port = 2222;
    user_ubuntu.name = "Production Ubuntu".to_owned();

    let legacy_kali = sample_host("kali-box", "10.20.30.50", OsKind::Kali, HostSource::LegacyImport);

    let ssh_ubuntu = sample_host("prod-ubuntu", "10.0.0.1", OsKind::Ubuntu, HostSource::SshConfig);
    let ssh_mac = sample_host("mac-mini", "10.0.0.2", OsKind::MacOs, HostSource::SshConfig);

    let catalog = HostCatalog::from_hosts(
        vec![user_ubuntu.clone(), legacy_kali],
        vec![ssh_ubuntu, ssh_mac],
    );

    let list = catalog.list();
    assert_eq!(list.len(), 3);
    // User host wins over ssh-config duplicate
    let resolved = catalog.resolve("prod-ubuntu").unwrap();
    assert_eq!(resolved.hostname, "10.20.30.40");
    assert_eq!(resolved.port, 2222);
    assert_eq!(resolved.source, HostSource::User);

    // Resolve by case-insensitive alias, hostname, and name
    assert_eq!(catalog.resolve("PROD-UBUNTU").unwrap().id, user_ubuntu.id);
    assert_eq!(catalog.resolve("10.0.0.2").unwrap().alias, "mac-mini");
    assert_eq!(
        catalog.resolve("production ubuntu").unwrap().alias,
        "prod-ubuntu"
    );

    // URI routing
    let remote_res = ResourceId::from_uri("aexus-ssh://prod-ubuntu/srv/app/Cargo.toml").unwrap();
    let uri_host = catalog.resolve_uri_host(&remote_res).unwrap();
    assert_eq!(uri_host.hostname, "10.20.30.40");

    let local_res = ResourceId::local("/Users/djf/file.rs");
    assert!(matches!(
        catalog.resolve_uri_host(&local_res),
        Err(RemoteError::LocalResourceUnsupported(_))
    ));

    let missing_res = ResourceId::remote("nonexistent", "/tmp");
    assert!(matches!(
        catalog.resolve_uri_host(&missing_res),
        Err(RemoteError::HostNotFound(_))
    ));
}

// ============================================================================
// 3. ControlMaster Interactive vs Batch & Windows Fallback Tests
// ============================================================================

#[test]
fn control_master_splits_interactive_vs_batch_sockets_on_unix() {
    let cfg = ControlMasterConfig {
        ctl_dir: PathBuf::from("/tmp/aexus-test-ctl"),
        use_unix_control_master: true,
        ..Default::default()
    };
    let builder = ControlMasterBuilder::new(cfg);

    let mut host = sample_host("prod", "10.0.0.5", OsKind::Ubuntu, HostSource::User);
    host.port = 2202;
    host.proxy_jump = Some("bastion".to_owned());

    let i_sock = builder
        .socket_path(&host, TransportChannel::Interactive)
        .unwrap();
    let b_sock = builder.socket_path(&host, TransportChannel::Batch).unwrap();
    assert_ne!(i_sock, b_sock);
    assert!(i_sock
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("i-"));
    assert!(b_sock
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("b-"));

    let batch_args = builder.build_ssh_exec_args(&host, "uname -a");
    assert!(batch_args.contains(&"BatchMode=yes".to_owned()));
    assert!(batch_args.contains(&"ControlMaster=auto".to_owned()));
    assert!(batch_args.contains(&"ControlPersist=120".to_owned()));
    assert!(batch_args.contains(&"ConnectTimeout=5".to_owned()));
    assert!(batch_args.contains(&"StrictHostKeyChecking=accept-new".to_owned()));
    assert!(batch_args.contains(&format!("ControlPath={}", b_sock.display())));
    assert!(batch_args.contains(&"ProxyJump=bastion".to_owned()));
    assert!(batch_args.contains(&"-T".to_owned()));
    assert!(batch_args.contains(&"-p".to_owned()));
    assert!(batch_args.contains(&"2202".to_owned()));
    assert_eq!(batch_args.last().unwrap(), "uname -a");

    let interactive_args = builder.build_ssh_interactive_args(&host, Some("/srv/app"));
    assert!(!interactive_args.contains(&"BatchMode=yes".to_owned()));
    assert!(interactive_args.contains(&"ControlMaster=auto".to_owned()));
    assert!(interactive_args.contains(&format!("ControlPath={}", i_sock.display())));
    assert!(interactive_args.contains(&"-t".to_owned()));
    assert!(interactive_args.last().unwrap().contains("cd '/srv/app'"));

    let sftp_args = builder.build_sftp_args(&host);
    assert!(sftp_args.contains(&"BatchMode=yes".to_owned()));
    assert!(sftp_args.contains(&"-P".to_owned()));
    assert!(sftp_args.contains(&"2202".to_owned()));
    assert!(sftp_args.contains(&"-b".to_owned()));
    assert!(sftp_args.contains(&format!("ControlPath={}", b_sock.display())));

    // Per-host StrictHostKeyChecking policy overrides must propagate to exec/interactive/sftp:
    builder.set_host_key_policy(host.id.clone(), crate::SshHostKeyPolicy::Strict);
    let strict_args = builder.build_ssh_exec_args(&host, "true");
    assert!(strict_args.contains(&"StrictHostKeyChecking=yes".to_owned()));
    assert!(!strict_args.contains(&"StrictHostKeyChecking=accept-new".to_owned()));

    builder.set_host_key_policy(host.id.clone(), crate::SshHostKeyPolicy::Off);
    let off_args = builder.build_ssh_interactive_args(&host, None);
    assert!(off_args.contains(&"StrictHostKeyChecking=no".to_owned()));

    builder.set_host_key_policy(host.id.clone(), crate::SshHostKeyPolicy::Inherit);
    let inherit_args = builder.build_sftp_args(&host);
    assert!(!inherit_args.iter().any(|a| a.starts_with("StrictHostKeyChecking=")));
}

#[test]
fn control_master_omits_unix_sockets_on_windows_fallback() {
    let cfg = ControlMasterConfig {
        use_unix_control_master: false,
        ..Default::default()
    };
    let builder = ControlMasterBuilder::new(cfg);

    let host = sample_host("win-dev", "10.0.0.9", OsKind::Windows, HostSource::User);
    assert_eq!(builder.socket_path(&host, TransportChannel::Batch), None);
    assert_eq!(
        builder.socket_path(&host, TransportChannel::Interactive),
        None
    );
    assert_eq!(
        builder.build_control_check_args(&host, TransportChannel::Batch),
        None
    );

    let args = builder.build_ssh_exec_args(&host, "ver");
    assert!(!args.iter().any(|a| a.starts_with("ControlMaster=")));
    assert!(!args.iter().any(|a| a.starts_with("ControlPath=")));
    assert!(!args.iter().any(|a| a.starts_with("ControlPersist=")));
    assert!(args.contains(&"BatchMode=yes".to_owned()));
    assert!(args.contains(&"ConnectTimeout=5".to_owned()));
}

// ============================================================================
// 4. SWR Cache TTL & Path/Generation Invalidation Tests
// ============================================================================

#[test]
fn swr_cache_enforces_2s_fresh_and_10s_stale_windows() {
    let cache: SwrCache<String> = SwrCache::default();
    assert_eq!(cache.fresh_ttl(), DEFAULT_FRESH_TTL);
    assert_eq!(cache.stale_ttl(), DEFAULT_STALE_TTL);

    let host = HostId::new("prod");
    let t0 = Instant::now();
    cache.insert_at(&host, "/srv/app/README.md", "v1".to_owned(), t0);

    // Within 2s -> Fresh
    assert_eq!(
        cache.get_at(&host, "/srv/app/README.md", t0 + Duration::from_secs(1)),
        CacheLookup::Fresh("v1".to_owned())
    );
    assert_eq!(
        cache.get_at(&host, "/srv/app/README.md", t0 + Duration::from_secs(2)),
        CacheLookup::Fresh("v1".to_owned())
    );

    // Between 2s and 10s -> Stale
    assert_eq!(
        cache.get_at(
            &host,
            "/srv/app/README.md",
            t0 + Duration::from_millis(2_001)
        ),
        CacheLookup::Stale("v1".to_owned())
    );
    assert_eq!(
        cache.get_at(&host, "/srv/app/README.md", t0 + Duration::from_secs(10)),
        CacheLookup::Stale("v1".to_owned())
    );

    // Beyond 10s -> Miss
    assert_eq!(
        cache.get_at(
            &host,
            "/srv/app/README.md",
            t0 + Duration::from_millis(10_001)
        ),
        CacheLookup::Miss
    );
}

#[test]
fn swr_cache_path_and_generation_invalidation() {
    let remote_cache = RemoteCache::default();
    let host_a = HostId::new("host-a");
    let host_b = HostId::new("host-b");
    let now = Instant::now();

    let dir_entries = vec![FileEntry {
        path: "/srv/app/main.rs".to_owned(),
        name: "main.rs".to_owned(),
        is_dir: false,
        size: 12,
        modified_ms: None,
        git_status: None,
    }];

    remote_cache
        .dirs
        .insert_at(&host_a, "/srv/app", std::sync::Arc::from(dir_entries), now);
    remote_cache.files.insert_at(
        &host_a,
        "/srv/app/main.rs",
        std::sync::Arc::from(b"fn main() {}".as_slice()),
        now,
    );
    remote_cache.files.insert_at(
        &host_a,
        "/srv/app/other.rs",
        std::sync::Arc::from(b"other".as_slice()),
        now,
    );
    remote_cache.files.insert_at(
        &host_b,
        "/srv/app/main.rs",
        std::sync::Arc::from(b"host-b".as_slice()),
        now,
    );

    // Path invalidation clears target file + parent dir, leaves sibling & other host intact
    remote_cache.invalidate_path(&host_a, "/srv/app/main.rs");
    assert_eq!(
        remote_cache.files.get_at(&host_a, "/srv/app/main.rs", now),
        CacheLookup::Miss
    );
    assert_eq!(
        remote_cache.dirs.get_at(&host_a, "/srv/app", now),
        CacheLookup::Miss
    );
    assert_eq!(
        remote_cache.files.get_at(&host_a, "/srv/app/other.rs", now),
        CacheLookup::Fresh(std::sync::Arc::from(b"other".as_slice()))
    );
    assert_eq!(
        remote_cache.files.get_at(&host_b, "/srv/app/main.rs", now),
        CacheLookup::Fresh(std::sync::Arc::from(b"host-b".as_slice()))
    );

    // Generation bump clears all remaining entries on host_a without touching host_b
    let generation = remote_cache.bump_host_generation(&host_a);
    assert_eq!(generation, 1);
    assert_eq!(remote_cache.files.host_generation(&host_a), 1);
    assert_eq!(remote_cache.files.host_generation(&host_b), 0);
    assert_eq!(
        remote_cache.files.get_at(&host_a, "/srv/app/other.rs", now),
        CacheLookup::Miss
    );
    assert_eq!(
        remote_cache.files.get_at(&host_b, "/srv/app/main.rs", now),
        CacheLookup::Fresh(std::sync::Arc::from(b"host-b".as_slice()))
    );
}

// ============================================================================
// 5. Windows/POSIX Remote Path Normalization, SFTP ls & Probe Parsing Tests
// ============================================================================

#[test]
fn remote_paths_handle_posix_and_windows_openssh_cleanly() {
    assert!(is_windows_drive_path("C:/Users/dev"));
    assert!(is_windows_drive_path(r"C:\Users\dev"));
    assert!(is_windows_drive_path("/C:/Users/dev"));
    assert!(!is_windows_drive_path("/home/dev"));

    assert_eq!(
        normalize_sftp_path(r"C:\Users\dev\repo\", OsKind::Windows),
        "/C:/Users/dev/repo"
    );
    assert_eq!(
        normalize_sftp_path("/C:/Users/dev/repo/", OsKind::Windows),
        "/C:/Users/dev/repo"
    );
    assert_eq!(
        normalize_display_path("/C:/Users/dev/repo", OsKind::Windows),
        "C:/Users/dev/repo"
    );
    assert_eq!(
        join_remote_path("/C:/Users/dev", "Cargo.toml", OsKind::Windows),
        "C:/Users/dev/Cargo.toml"
    );
    assert_eq!(
        join_remote_path("/home/ubuntu/", "Cargo.toml", OsKind::Ubuntu),
        "/home/ubuntu/Cargo.toml"
    );
}

#[test]
fn parses_sftp_ls_output_and_probe_output() {
    let ls_out = r#"
sftp> -ls -la "/home/ubuntu/app"
drwxr-xr-x    4 ubuntu   ubuntu       4096 Nov 29 10:00 /home/ubuntu/app/.
drwxr-xr-x   10 ubuntu   ubuntu       4096 Nov 29 09:00 /home/ubuntu/app/..
drwxr-xr-x    2 ubuntu   ubuntu       4096 Nov 29 10:00 /home/ubuntu/app/src
-rw-r--r--    1 ubuntu   ubuntu       1024 Nov 29 10:01 /home/ubuntu/app/my notes.md
lrwxrwxrwx    1 ubuntu   ubuntu         12 Nov 29 10:02 /home/ubuntu/app/current -> /opt/release
sftp> version
SFTP protocol version 3
"#;

    let entries = parse_sftp_ls_output(ls_out, "/home/ubuntu/app", OsKind::Ubuntu);
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].name, "src");
    assert!(entries[0].is_dir);
    assert_eq!(entries[0].path, "/home/ubuntu/app/src");

    assert_eq!(entries[1].name, "current");
    assert!(!entries[1].is_dir);
    assert_eq!(entries[1].size, 12);

    assert_eq!(entries[2].name, "my notes.md");
    assert_eq!(entries[2].size, 1024);
    assert_eq!(entries[2].path, "/home/ubuntu/app/my notes.md");

    // Probe parsing: Ubuntu
    let (os, home) = parse_probe_output(
        "AEXUS_UNAME=Linux prod 6.8.0 x86_64 GNU/Linux\nAEXUS_HOME=/home/ubuntu\nID=ubuntu\nPRETTY_NAME=\"Ubuntu 24.04 LTS\"\n",
    );
    assert_eq!(os, Some(OsKind::Ubuntu));
    assert_eq!(home.as_deref(), Some("/home/ubuntu"));

    // Probe parsing: Windows
    let (os_win, home_win) =
        parse_probe_output("AEXUS_OS=windows\nAEXUS_HOME=C:\\Users\\Administrator\n");
    assert_eq!(os_win, Some(OsKind::Windows));
    assert_eq!(home_win.as_deref(), Some("C:/Users/Administrator"));
}

// ============================================================================
// 6. RemoteService Async Facade Test (Mock Local Binaries, Zero Network)
// ============================================================================

#[cfg(unix)]
#[tokio::test]
async fn remote_service_exec_probe_and_swr_mutation_invalidation_with_mock_transport() {
    use std::os::unix::fs::PermissionsExt;

    let dir = temp_test_dir("mock-bin");
    let fake_ssh = dir.join("fake-ssh.sh");
    let fake_sftp = dir.join("fake-sftp.sh");

    fs::write(
        &fake_ssh,
        r#"#!/bin/sh
# Last argument is the remote command
for arg in "$@"; do
  last="$arg"
done
case "$last" in
  *AEXUS_UNAME*)
    printf 'AEXUS_UNAME=Linux kali-lab 6.6.0 x86_64 GNU/Linux\n'
    printf 'AEXUS_HOME=/home/kali\n'
    printf 'ID=kali\n'
    ;;
  *)
    printf 'ok:%s\n' "$last"
    ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&fake_ssh, fs::Permissions::from_mode(0o755)).unwrap();

    fs::write(
        &fake_sftp,
        r#"#!/bin/sh
while IFS= read -r line; do
  echo "sftp> $line"
  case "$line" in
    version)
      echo "SFTP protocol version 3"
      ;;
    -ls*)
      echo "-rw-r--r-- 1 kali kali 42 Nov 29 10:00 hello.txt"
      ;;
    -put*)
      ;;
    bye)
      exit 0
      ;;
  esac
done
"#,
    )
    .unwrap();
    fs::set_permissions(&fake_sftp, fs::Permissions::from_mode(0o755)).unwrap();

    let host = sample_host("kali-lab", "10.10.0.50", OsKind::Kali, HostSource::User);
    let catalog = HostCatalog::from_hosts(vec![host.clone()], Vec::new());

    let cfg = ControlMasterConfig {
        ctl_dir: dir.join("ctl"),
        ssh_binary: fake_ssh.to_string_lossy().into_owned(),
        sftp_binary: fake_sftp.to_string_lossy().into_owned(),
        ..Default::default()
    };

    let service = RemoteService::new(catalog, cfg, RemoteCache::default());

    // 1. probe_host measures RTT + detects Kali + remote $HOME
    let probe = service.probe_host(&host.id).await.unwrap();
    assert!(probe.reachable);
    assert!(probe.latency_ms.is_some());
    assert_eq!(probe.os_detected, Some(OsKind::Kali));
    assert_eq!(probe.remote_home.as_deref(), Some("/home/kali"));

    // 2. exec runs over batch args
    let exec_res = service
        .exec(&host.id, "echo hi", Some("/home/kali"), Some(5_000))
        .await
        .unwrap();
    assert_eq!(exec_res.exit_code, 0);
    assert!(exec_res.stdout.contains("cd '/home/kali' && echo hi"));

    // 3. ls populates SWR cache; write_text auto-invalidates & bumps host generation
    let dir_res = ResourceId::remote("kali-lab", "/home/kali");
    let entries = service.ls(&dir_res).await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "hello.txt");
    assert!(matches!(
        service.cache().dirs.get(&host.id, "/home/kali"),
        CacheLookup::Fresh(_)
    ));
    assert_eq!(service.cache().dirs.host_generation(&host.id), 0);

    let file_res = ResourceId::remote("kali-lab", "/home/kali/hello.txt");
    service.write_text(&file_res, "updated").await.unwrap();
    assert_eq!(service.cache().dirs.host_generation(&host.id), 1);
    assert_eq!(
        service.cache().dirs.get(&host.id, "/home/kali"),
        CacheLookup::Miss
    );

    service.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn control_master_builds_interactive_ssh_tt_pty_args_for_shells_and_programs() {
    let cfg = ControlMasterConfig {
        ctl_dir: PathBuf::from("/tmp/aexus-pty-ctl"),
        use_unix_control_master: true,
        ..Default::default()
    };
    let builder = ControlMasterBuilder::new(cfg);

    let mut host = sample_host("gpu", "10.0.0.8", OsKind::Ubuntu, HostSource::User);
    host.port = 2222;
    host.proxy_jump = Some("bastion".to_owned());
    builder.set_host_key_policy(host.id.clone(), crate::SshHostKeyPolicy::Strict);

    let i_sock = builder
        .socket_path(&host, TransportChannel::Interactive)
        .unwrap();

    // 1. Tilde home & subpath expansion in interactive PTY args
    assert_eq!(normalize_sftp_path("~", OsKind::Linux), ".");
    assert_eq!(normalize_sftp_path("~/", OsKind::Ubuntu), ".");
    assert_eq!(
        normalize_sftp_path("~/workspace//repo/", OsKind::Kali),
        "workspace/repo"
    );

    let pty_shell = builder.build_ssh_pty_args(&host, Some("~/code/aexus"), None);
    assert_eq!(pty_shell[0], "-tt");
    assert!(pty_shell.contains(&"ControlMaster=auto".to_owned()));
    assert!(pty_shell.contains(&"ControlPersist=120".to_owned()));
    assert!(pty_shell.contains(&format!("ControlPath={}", i_sock.display())));
    assert!(pty_shell.contains(&"ServerAliveInterval=15".to_owned()));
    assert!(pty_shell.contains(&"ServerAliveCountMax=3".to_owned()));
    assert!(pty_shell.contains(&"StrictHostKeyChecking=yes".to_owned()));
    assert!(pty_shell.contains(&"ProxyJump=bastion".to_owned()));
    assert!(pty_shell.contains(&"-i".to_owned()));
    assert!(pty_shell.contains(&"-p".to_owned()));
    assert!(pty_shell.contains(&"2222".to_owned()));
    assert!(!pty_shell.contains(&"BatchMode=yes".to_owned()));
    assert!(
        pty_shell
            .last()
            .is_some_and(|c| c.starts_with("cd \"$HOME\"/'code/aexus' && exec"))
    );

    // 2. Interactive remote program launch (e.g., native agent CLI) with env + unset
    let prog_args = builder.build_ssh_pty_program_args(
        &host,
        Some("/srv/my repo"),
        "claude",
        &["--resume".to_owned(), "abc-123".to_owned()],
        &[("TERM_PROGRAM".to_owned(), "vscode".to_owned())],
        &["CLAUDECODE"],
    );
    assert_eq!(prog_args[0], "-tt");
    let remote_cmd = prog_args.last().unwrap();
    assert!(remote_cmd.contains("cd '/srv/my repo' &&"));
    assert!(remote_cmd.contains("CLAUDECODE="));
    assert!(remote_cmd.contains("TERM_PROGRAM='vscode'"));
    assert!(remote_cmd.contains("exec 'claude' '--resume' 'abc-123'"));

    // 3. HostId-only fallback omits `-p` so ~/.ssh/config controls port
    let bare_id = HostId::new("ssh-alias-only");
    let bare_args = builder.build_ssh_pty_args_for_host(&bare_id, None, None, None);
    assert_eq!(bare_args[0], "-tt");
    assert!(!bare_args.contains(&"-p".to_owned()));
    assert_eq!(bare_args.last().unwrap(), "ssh-alias-only");
}

#[cfg(unix)]
#[tokio::test]
async fn slow_probe_never_resurrects_deleted_host_or_clobbers_edited_fields() {
    use std::os::unix::fs::PermissionsExt;

    let dir = temp_test_dir("probe-race");
    let fake_ssh = dir.join("slow-ssh.sh");
    fs::write(
        &fake_ssh,
        r#"#!/bin/sh
sleep 0.15
printf 'AEXUS_UNAME=Linux kali-node 6.8.0 x86_64 GNU/Linux\n'
printf 'AEXUS_HOME=/home/dev\n'
printf 'ID=kali\n'
"#,
    )
    .unwrap();
    fs::set_permissions(&fake_ssh, fs::Permissions::from_mode(0o755)).unwrap();

    let host_del = sample_host("del-me", "10.0.1.10", OsKind::Unknown, HostSource::User);
    let host_edit = sample_host("edit-me", "10.0.1.11", OsKind::Unknown, HostSource::User);
    let host_retarget = sample_host("retarget-me", "10.0.1.12", OsKind::Unknown, HostSource::User);
    let ssh_cfg_host = sample_host("cfg-only", "10.0.1.13", OsKind::Unknown, HostSource::SshConfig);

    let catalog = HostCatalog::from_hosts(
        vec![host_del.clone(), host_edit.clone(), host_retarget.clone()],
        vec![ssh_cfg_host.clone()],
    );
    let cfg = ControlMasterConfig {
        ctl_dir: dir.join("ctl"),
        ssh_binary: fake_ssh.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let service = RemoteService::new(catalog, cfg, RemoteCache::default());

    let svc_probe = service.clone();
    let probe_all_task = tokio::spawn(async move { svc_probe.probe_all().await });

    tokio::time::sleep(Duration::from_millis(30)).await;

    // 1. Delete `del-me` mid-probe
    assert!(service.remove_host(&host_del.id).is_some());

    // 2. Edit non-connection display fields on `edit-me` mid-probe (must NOT be clobbered!)
    let mut edited_meta = host_edit.clone();
    edited_meta.name = "Renamed GPU Node".to_owned();
    edited_meta.default_dir = Some("/data/new-work".to_owned());
    service.upsert_host(edited_meta);

    // 3. Reconfigure connection target (`hostname`) on `retarget-me` mid-probe (stale probe must NOT apply!)
    let mut retargeted = host_retarget.clone();
    retargeted.hostname = "10.0.99.99".to_owned();
    service.upsert_host(retargeted);

    let results = probe_all_task.await.unwrap();

    // Deleted host stays deleted and is omitted from probe_all + latest_probes
    assert!(service.get_host(&host_del.id).is_none());
    assert!(!results.iter().any(|r| r.host == host_del.id));
    assert!(
        !service
            .latest_probes()
            .iter()
            .any(|(r, _)| r.host == host_del.id)
    );

    // Non-connection edits preserved while Unknown OS upgraded in-place to Kali
    let after_edit = service.get_host(&host_edit.id).unwrap();
    assert_eq!(after_edit.name, "Renamed GPU Node");
    assert_eq!(after_edit.default_dir.as_deref(), Some("/data/new-work"));
    assert_eq!(after_edit.os, OsKind::Kali);

    // Retargeted host keeps new hostname and does NOT absorb stale OS/probe from old IP
    let after_retarget = service.get_host(&host_retarget.id).unwrap();
    assert_eq!(after_retarget.hostname, "10.0.99.99");
    assert_eq!(after_retarget.os, OsKind::Unknown);
    assert!(
        !service
            .latest_probes()
            .iter()
            .any(|(r, _)| r.host == host_retarget.id)
    );

    // SshConfig host updated OS in-place while retaining HostSource::SshConfig,
    // and subsequent reload_ssh_config is never shadowed by user_hosts.
    let after_cfg = service.get_host(&ssh_cfg_host.id).unwrap();
    assert_eq!(after_cfg.os, OsKind::Kali);
    assert_eq!(after_cfg.source, HostSource::SshConfig);

    let reloaded_cfg_file = dir.join("reloaded_ssh_config");
    fs::write(
        &reloaded_cfg_file,
        "Host cfg-only\n  HostName 10.0.88.88\n  User dev\n  IdentityFile ~/.ssh/id_ed25519\n",
    )
    .unwrap();
    service
        .reload_ssh_config(Some(&reloaded_cfg_file))
        .unwrap();
    let after_reload = service.resolve_host("cfg-only").unwrap();
    assert_eq!(after_reload.hostname, "10.0.88.88");
    assert_eq!(after_reload.source, HostSource::SshConfig);

    // Single probe_host deleted mid-flight returns HostNotFound without resurrection
    let single_host = sample_host("single-del", "10.0.1.20", OsKind::Unknown, HostSource::User);
    service.upsert_host(single_host.clone());
    let svc_single = service.clone();
    let sid = single_host.id.clone();
    let single_task = tokio::spawn(async move { svc_single.probe_host(&sid).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    service.remove_host(&single_host.id);
    let single_res = single_task.await.unwrap();
    assert!(matches!(single_res, Err(RemoteError::HostNotFound(_))));
    assert!(service.get_host(&single_host.id).is_none());
    assert!(
        !service
            .list_hosts()
            .iter()
            .any(|h| h.id == single_host.id || h.id == host_del.id)
    );

    service.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn swr_insert_if_generation_and_socket_identity_hash_guards() {
    let cache: SwrCache<String> = SwrCache::default();
    let host = HostId::new("gpu-node");
    let t0 = Instant::now();

    let gen0 = cache.host_generation(&host);
    assert_eq!(gen0, 0);
    assert!(cache.insert_if_generation_at(&host, "/work/a.txt", gen0, "old".to_owned(), t0));
    assert_eq!(
        cache.get_at(&host, "/work/a.txt", t0),
        CacheLookup::Fresh("old".to_owned())
    );

    // Simulate a write mutation bumping host generation while a stale SWR refresh was in flight
    let gen1 = cache.bump_host_generation(&host);
    assert_eq!(gen1, 1);
    assert!(!cache.insert_if_generation(&host, "/work/a.txt", gen0, "stale-overwrite".to_owned()));
    assert_eq!(cache.get(&host, "/work/a.txt"), CacheLookup::Miss);

    assert!(cache.insert_if_generation(&host, "/work/a.txt", gen1, "fresh-v2".to_owned()));
    assert_eq!(
        cache.get(&host, "/work/a.txt"),
        CacheLookup::Fresh("fresh-v2".to_owned())
    );

    // ControlMaster socket hash must isolate distinct identity_file paths
    let mut host_key_a = sample_host("srv", "10.0.0.5", OsKind::Linux, HostSource::User);
    let mut host_key_b = host_key_a.clone();
    host_key_a.identity_file = Some("~/.ssh/id_ed25519_a".to_owned());
    host_key_b.identity_file = Some("~/.ssh/id_ed25519_b".to_owned());
    assert_ne!(
        ControlMasterBuilder::host_socket_hash(&host_key_a),
        ControlMasterBuilder::host_socket_hash(&host_key_b)
    );
    assert!(!HostCatalog::connection_identity_matches(
        &host_key_a,
        &host_key_b
    ));

    // Leading-dash remote cwd uses `--`, while regular paths preserve standard formatting
    assert_eq!(
        ControlMasterBuilder::format_remote_cd_prefix(OsKind::Linux, "-weird-dir").as_deref(),
        Some("cd -- '-weird-dir'")
    );
    assert_eq!(
        ControlMasterBuilder::format_remote_cd_prefix(OsKind::Linux, "/srv/app").as_deref(),
        Some("cd '/srv/app'")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn sftp_pool_exec_resets_dead_mux_socket_and_retries_transparently() {
    use std::os::unix::fs::PermissionsExt;

    let dir = temp_test_dir("mux-retry");
    let ctl_dir = dir.join("ctl");
    fs::create_dir_all(&ctl_dir).unwrap();
    let marker = dir.join("first-attempt-done");
    let fake_ssh = dir.join("fake-ssh-mux.sh");

    fs::write(
        &fake_ssh,
        format!(
            r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "exit" ]; then
    exit 0
  fi
done
if [ ! -f "{}" ]; then
  touch "{}"
  echo "mux_client_request_session: read from master failed: Broken pipe" >&2
  exit 255
fi
printf 'recovered-ok\n'
"#,
            marker.display(),
            marker.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fake_ssh, fs::Permissions::from_mode(0o755)).unwrap();

    let host = sample_host("mux-host", "10.0.0.42", OsKind::Linux, HostSource::User);
    let catalog = HostCatalog::from_hosts(vec![host.clone()], Vec::new());
    let cfg = ControlMasterConfig {
        ctl_dir,
        ssh_binary: fake_ssh.to_string_lossy().into_owned(),
        use_unix_control_master: true,
        ..Default::default()
    };
    let service = RemoteService::new(catalog, cfg, RemoteCache::default());

    let res = service
        .exec(&host.id, "echo test", None, Some(5_000))
        .await
        .unwrap();
    assert_eq!(res.exit_code, 0);
    assert_eq!(res.stdout.trim(), "recovered-ok");

    service.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn sftp_failed_download_preserves_existing_local_file_and_parses_trailing_slash_ls() {
    use std::os::unix::fs::PermissionsExt;

    let ls_with_slash = "drwxr-xr-x 2 dev dev 4096 Dec 03 08:00 /srv/app/nested/\n";
    let entries = parse_sftp_ls_output(ls_with_slash, "/srv/app", OsKind::Linux);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "nested");
    assert!(entries[0].is_dir);

    let dir = temp_test_dir("sftp-dl-guard");
    let fake_sftp = dir.join("fake-sftp-fail.sh");
    fs::write(
        &fake_sftp,
        r#"#!/bin/sh
while IFS= read -r line; do
  echo "sftp> $line"
  case "$line" in
    version)
      echo "SFTP protocol version 3"
      ;;
    -get*)
      echo 'File "/missing.txt" not found.' >&2
      ;;
    bye)
      exit 0
      ;;
  esac
done
"#,
    )
    .unwrap();
    fs::set_permissions(&fake_sftp, fs::Permissions::from_mode(0o755)).unwrap();

    let host = sample_host("box", "10.0.0.77", OsKind::Linux, HostSource::User);
    let catalog = HostCatalog::from_hosts(vec![host.clone()], Vec::new());
    let cfg = ControlMasterConfig {
        ctl_dir: dir.join("ctl"),
        sftp_binary: fake_sftp.to_string_lossy().into_owned(),
        ..Default::default()
    };
    let service = RemoteService::new(catalog, cfg, RemoteCache::default());

    let existing_local = dir.join("local-target.txt");
    fs::write(&existing_local, "PRECIOUS_ORIGINAL").unwrap();

    let err = service
        .copy(
            &ResourceId::remote("box", "/missing.txt"),
            &ResourceId::local(existing_local.to_string_lossy().into_owned()),
        )
        .await;
    assert!(matches!(err, Err(RemoteError::SftpProtocol(_))));
    assert_eq!(
        fs::read_to_string(&existing_local).unwrap(),
        "PRECIOUS_ORIGINAL"
    );

    service.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}
