#![cfg(unix)]
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use suneiro_core::computer_use::{
    native_host::validate_socket, read_line, write_line, RUNTIME_ENV,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

const WAIT: Duration = Duration::from_secs(10);

/// Spawns the binary directly (no login shell) with a private rendezvous base,
/// so tests never collide with each other or a real host.
fn spawn(runtime: &Path, args: &[&str]) -> Child {
    Command::new(env!("CARGO_BIN_EXE_suneiro-computer"))
        .args(args)
        .env(RUNTIME_ENV, runtime)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}
fn host(runtime: &Path) -> (Child, ChildStdin, ChildStdout) {
    let mut child = spawn(runtime, &["--native-host"]);
    let input = child.stdin.take().unwrap();
    let output = child.stdout.take().unwrap();
    (child, input, output)
}
async fn native_read(read: &mut ChildStdout) -> Value {
    let size = tokio::time::timeout(WAIT, read.read_u32_le())
        .await
        .unwrap()
        .unwrap();
    assert!(size < 4 * 1024 * 1024);
    let mut bytes = vec![0; size as usize];
    tokio::time::timeout(WAIT, read.read_exact(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}
async fn native_write(write: &mut ChildStdin, value: Value) {
    let bytes = serde_json::to_vec(&value).unwrap();
    write.write_u32_le(bytes.len() as u32).await.unwrap();
    write.write_all(&bytes).await.unwrap();
    write.flush().await.unwrap();
}
async fn exit_success(child: &mut Child) -> bool {
    tokio::time::timeout(WAIT, child.wait())
        .await
        .unwrap()
        .unwrap()
        .success()
}
async fn ready(output: &mut ChildStdout) -> String {
    let ready = native_read(output).await;
    assert_eq!(ready["event"], "ready");
    ready["socket"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn chrome_native_bridge_consumes_single_controller_and_reshares() {
    let runtime = tempfile::tempdir().unwrap();
    let (mut child, mut input, mut output) = host(runtime.path());
    let socket = ready(&mut output).await;
    let path = Path::new(&socket);
    assert!(path.as_os_str().len() < 104, "fits sun_path");
    assert!(path.starts_with(runtime.path()));
    validate_socket(path).unwrap();
    // Only one host per user: a second share is refused while this one runs.
    let mut rival = spawn(runtime.path(), &["--native-host"]);
    assert!(!exit_success(&mut rival).await);
    let stream = tokio::net::UnixStream::connect(path).await.unwrap();
    let (read, mut write) = stream.into_split();
    let mut read = BufReader::new(read);
    write_line(&mut write, &json!({"method":"observe","params":{}}))
        .await
        .unwrap();
    assert_eq!(native_read(&mut output).await["method"], "observe");
    assert!(
        tokio::net::UnixStream::connect(path).await.is_err(),
        "a second controller must not join"
    );
    // Recoverable errors are relayed and keep the bridge open.
    native_write(
        &mut input,
        json!({"error":"stale snapshot","recoverable":true}),
    )
    .await;
    assert_eq!(
        read_line(&mut read).await.unwrap().unwrap()["recoverable"],
        true
    );
    write_line(&mut write, &json!({"method":"observe","params":{}}))
        .await
        .unwrap();
    assert_eq!(native_read(&mut output).await["method"], "observe");
    native_write(
        &mut input,
        json!({"result":{"snapshot":"fresh","elements":[]}}),
    )
    .await;
    assert_eq!(
        read_line(&mut read).await.unwrap().unwrap()["result"]["snapshot"],
        "fresh"
    );
    write.shutdown().await.unwrap();
    assert!(exit_success(&mut child).await);
    assert!(!path.exists());
    // Sharing again binds the same stable path; no app restart is needed.
    let (mut again, _input, mut output) = host(runtime.path());
    assert_eq!(ready(&mut output).await, socket);
    tokio::net::UnixStream::connect(path).await.unwrap();
    assert!(exit_success(&mut again).await);
}

#[tokio::test]
async fn mcp_server_connects_lazily_to_a_later_share() {
    let runtime = tempfile::tempdir().unwrap();
    let mut mcp = spawn(runtime.path(), &["--suneiro-computer-mcp", "--chrome"]);
    let mut mcp_in = mcp.stdin.take().unwrap();
    let mut mcp_out = BufReader::new(mcp.stdout.take().unwrap());
    async fn rpc(
        input: &mut ChildStdin,
        output: &mut BufReader<ChildStdout>,
        id: u64,
        method: &str,
        params: Value,
    ) -> Value {
        let value = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        write_line(input, &value).await.unwrap();
        tokio::time::timeout(WAIT, read_line(output))
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    }
    let observe = json!({"name":"suneiro_computer_observe","arguments":{}});
    let init = rpc(
        &mut mcp_in,
        &mut mcp_out,
        1,
        "initialize",
        json!({"protocolVersion":"2025-03-26"}),
    )
    .await;
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    let unshared = rpc(&mut mcp_in, &mut mcp_out, 2, "tools/call", observe.clone()).await;
    assert_eq!(unshared["result"]["isError"], true, "{unshared}");
    // A tab is shared after the MCP server started.
    let (mut child, mut input, mut output) = host(runtime.path());
    ready(&mut output).await;
    let reply = tokio::spawn(async move {
        assert_eq!(native_read(&mut output).await["method"], "observe");
        native_write(&mut input, json!({"result":{"snapshot":"fresh"}})).await;
        (input, output)
    });
    let shared = rpc(&mut mcp_in, &mut mcp_out, 3, "tools/call", observe).await;
    assert_eq!(shared["result"]["isError"], false, "{shared}");
    let _chrome = reply.await.unwrap();
    drop(mcp_in);
    assert!(exit_success(&mut mcp).await);
    assert!(exit_success(&mut child).await);
}

#[tokio::test]
async fn controller_disconnect_during_approval_stops_host_without_chrome_reply() {
    let runtime = tempfile::tempdir().unwrap();
    let (mut child, _input, mut output) = host(runtime.path()); // Chrome never approves.
    let mut stream = tokio::net::UnixStream::connect(ready(&mut output).await)
        .await
        .unwrap();
    write_line(
        &mut stream,
        &json!({"method":"act","params":{"action":"click"}}),
    )
    .await
    .unwrap();
    assert_eq!(native_read(&mut output).await["method"], "act");
    drop(stream);
    assert!(!exit_success(&mut child).await);
}

#[tokio::test]
async fn extension_disconnect_during_an_action_closes_without_resend() {
    let runtime = tempfile::tempdir().unwrap();
    let (mut child, input, mut output) = host(runtime.path());
    let stream = tokio::net::UnixStream::connect(ready(&mut output).await)
        .await
        .unwrap();
    let (read, mut write) = stream.into_split();
    let mut read = BufReader::new(read);
    write_line(
        &mut write,
        &json!({"method":"act","params":{"action":"click"}}),
    )
    .await
    .unwrap();
    assert_eq!(native_read(&mut output).await["method"], "act");
    drop(input);
    assert!(tokio::time::timeout(WAIT, read_line(&mut read))
        .await
        .unwrap()
        .unwrap()
        .is_none());
    assert!(!exit_success(&mut child).await);
}

#[tokio::test]
async fn too_long_runtime_dir_fails_clearly() {
    let runtime = Path::new("/").join("d".repeat(120));
    let mut child = spawn(&runtime, &["--native-host"]);
    assert!(!exit_success(&mut child).await);
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .await
        .unwrap();
    assert!(stderr.contains("shorter than"), "{stderr}");
}
