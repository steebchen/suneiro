#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Computer-use MCP server (`--suneiro-computer-mcp ...`) or Chrome native host
    // (Chrome passes `chrome-extension://<id>/` first); never starts the UI.
    if let Some(args) = suneiro_core::computer_use::cli_args(&args) {
        let result = tokio::runtime::Runtime::new()
            .map_err(anyhow::Error::from)
            .and_then(|runtime| {
                let result = runtime.block_on(suneiro_core::computer_use::run_cli(args));
                // Don't wait for a blocked stdin read while dropping the runtime.
                std::mem::forget(runtime);
                result
            });
        if let Err(error) = &result {
            eprintln!("{error:#}");
        }
        std::process::exit(i32::from(result.is_err()));
    }
    if args.first().map(String::as_str) == Some(suneiro_core::delegation_bridge::MCP_FLAG) {
        if let Err(error) = suneiro_core::delegation_bridge::run_stdio() {
            eprintln!("{error:#}");
            std::process::exit(1);
        }
        return;
    }
    suneiro_desktop_lib::run()
}
