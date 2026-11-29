//! Headless CLI for Aexus Code (`aexus`).

use clap::Parser;

#[derive(Debug, Parser)]
#[command(name = "aexus", version, about = "Aexus Code CLI")]
struct Cli {}

fn main() -> anyhow::Result<()> {
    let _cli = Cli::parse();
    Ok(())
}
