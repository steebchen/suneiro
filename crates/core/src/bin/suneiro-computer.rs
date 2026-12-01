//! Developer MVP. Register with ACP/MCP only after explicit per-target consent.
//! The desktop executable runs the same code via `--suneiro-computer-mcp`.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("{error:#}");
            std::process::exit(1);
        }
    };
    let result = runtime.block_on(suneiro_core::computer_use::run_cli(args));
    if let Err(error) = &result {
        eprintln!("{error:#}");
    }
    // Exit without dropping the runtime: a blocked stdin read must not hold the process.
    std::process::exit(i32::from(result.is_err()));
}
