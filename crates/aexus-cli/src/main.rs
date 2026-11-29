use aexus_cli::{Cli, run_cli};
use clap::Parser;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn")),
        )
        .with_writer(std::io::stderr)
        .try_init();

    let cli = Cli::parse();
    let json_mode = cli.json;

    if let Err(err) = run_cli(cli).await {
        if json_mode {
            let payload = serde_json::json!({
                "ok": false,
                "error": err.to_string(),
            });
            eprintln!("{payload}");
        } else {
            eprintln!("error: {err}");
        }
        std::process::exit(1);
    }
}
