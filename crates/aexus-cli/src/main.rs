use aexus_cli::{Cli, classify_error, run_cli};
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

    let cli = match Cli::try_parse() {
        Ok(parsed) => parsed,
        Err(err) => {
            let code = err.exit_code();
            let _ = err.print();
            std::process::exit(code);
        }
    };
    let json_mode = cli.json;

    if let Err(err) = run_cli(cli).await {
        let (exit_code, code_label) = classify_error(&err);
        if json_mode {
            let payload = serde_json::json!({
                "ok": false,
                "code": code_label,
                "exit_code": exit_code as i32,
                "error": err.to_string(),
            });
            eprintln!("{payload}");
        } else {
            eprintln!("error: {err}");
        }
        std::process::exit(exit_code as i32);
    }
}
