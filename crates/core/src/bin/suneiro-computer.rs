//! Developer MVP. Register with ACP/MCP only after explicit per-target consent.
use anyhow::{bail, Result};
use suneiro_core::computer_use::{self, Driver};
use tokio::io::BufReader;

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(unix)]
    if args
        .first()
        .is_some_and(|arg| arg == "--native-host" || arg.starts_with("chrome-extension://"))
    {
        // Chrome appends its extension origin (and platform-specific arguments).
        return computer_use::native_host::run().await;
    }
    let driver = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["--native-helper", helper, "--app", app] => Driver::native(helper, app).await?,
        #[cfg(unix)]
        ["--chrome-socket", socket] => Driver::chrome(socket).await?,
        _ => bail!("Usage: suneiro-computer --native-helper /absolute/helper --app bundle.id | --chrome-socket /absolute/bridge.sock | --native-host"),
    };
    computer_use::serve(
        BufReader::new(tokio::io::stdin()),
        tokio::io::stdout(),
        driver,
    )
    .await
}
