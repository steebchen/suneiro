use super::*;
use tokio::{io::DuplexStream, task::JoinHandle};

fn grant(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (format!("SUNEIRO_COMPUTER_{k}"), v.to_string()))
        .collect()
}
#[test]
fn registration_is_opt_in_and_bound_to_one_chat() {
    let mut vars = grant(&[
        ("BINARY", "/opt/suneiro-computer"),
        ("SOCKET", "/private/c.sock"),
    ]);
    assert!(mcp_config("chat", &vars).is_none());
    vars.insert("SUNEIRO_COMPUTER_SESSION".into(), "chat".into());
    assert_eq!(
        mcp_config("chat", &vars).unwrap(),
        json!({"name":"suneiro-computer","command":"/opt/suneiro-computer","args":["--chrome-socket","/private/c.sock"],"env":[]})
    );
    assert!(mcp_config("another-chat", &vars).is_none());
    // The socket wins over a native helper.
    vars.insert("SUNEIRO_COMPUTER_HELPER".into(), "/opt/helper".into());
    vars.insert("SUNEIRO_COMPUTER_APP".into(), "com.example".into());
    assert_eq!(
        mcp_config("chat", &vars).unwrap()["args"][0],
        "--chrome-socket"
    );
    vars.insert("SUNEIRO_COMPUTER_SOCKET".into(), "relative.sock".into());
    assert!(mcp_config("chat", &vars).is_none());
    vars.insert("SUNEIRO_COMPUTER_BINARY".into(), "relative".into());
    vars.remove("SUNEIRO_COMPUTER_SOCKET");
    assert!(mcp_config("chat", &vars).is_none());
    // An empty session never matches, not even an empty session id.
    assert!(mcp_config("", &grant(&[("SESSION", ""), ("BINARY", "/b")])).is_none());
}
#[test]
fn registration_native_helper_branch_and_desktop_fallback() {
    let base = [("SESSION", "chat"), ("BINARY", "/b")];
    let native = |extra: &[(&str, &str)]| {
        let mut pairs = base.to_vec();
        pairs.extend_from_slice(extra);
        mcp_config("chat", &grant(&pairs))
    };
    assert_eq!(
        native(&[("HELPER", "/opt/helper"), ("APP", "com.example")]).unwrap()["args"],
        json!(["--native-helper", "/opt/helper", "--app", "com.example"])
    );
    assert!(native(&[("HELPER", "helper"), ("APP", "com.example")]).is_none());
    assert!(native(&[("HELPER", "/opt/helper"), ("APP", "")]).is_none());
    assert!(native(&[("HELPER", "/opt/helper")]).is_none());
    // Without a binary the running (desktop) executable serves MCP behind a flag,
    // and Chrome mode defaults to the stable rendezvous socket.
    let config = mcp_config(
        "chat",
        &grant(&[("SESSION", "chat"), ("RUNTIME_DIR", "/r")]),
    )
    .unwrap();
    let exe = std::env::current_exe().unwrap();
    assert_eq!(config["command"], exe.to_str().unwrap());
    let uid = unsafe { libc::geteuid() };
    assert_eq!(
        config["args"],
        json!([
            MCP_FLAG,
            "--chrome-socket",
            format!("/r/sncu-{uid}/chrome.sock")
        ])
    );
}
#[test]
fn cli_args_recognize_desktop_flag_and_chrome_launch() {
    let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(
        cli_args(&args(&[MCP_FLAG, "--chrome"])),
        Some(args(&["--chrome"]))
    );
    let chrome = args(&["chrome-extension://abc/", "--parent-window=0"]);
    assert_eq!(cli_args(&chrome), Some(chrome.clone()));
    assert_eq!(cli_args(&args(&["--other"])), None);
    assert_eq!(cli_args(&[]), None);
}
#[test]
fn actions_cannot_smuggle_scripts_or_extra_properties() {
    for value in [
        json!({"action":"eval","text":"alert(1)"}),
        json!({"action":"click","snapshot":"s","element":"1","script":"bad"}),
        json!({"action":"fill","element":"1","text":"without snapshot"}),
        json!({"action":"scroll","snapshot":"s","direction":"sideways"}),
    ] {
        assert!(serde_json::from_value::<Action>(value).is_err());
    }
    assert!(serde_json::from_value::<Action>(
        json!({"action":"click","snapshot":"s","element":"1"})
    )
    .is_ok());
}
#[tokio::test]
async fn bounded_frames_reject_partial_and_oversized_input() {
    assert!(read_line(&mut &b"{}"[..]).await.is_err());
    assert!(read_line(&mut vec![b'x'; LIMIT + 1].as_slice())
        .await
        .is_err());
    assert_eq!(read_line(&mut &b"{}\n"[..]).await.unwrap(), Some(json!({})));
    assert_eq!(read_line(&mut &b""[..]).await.unwrap(), None);
}

fn fake_driver() -> (Driver, DuplexStream) {
    let (client, server) = tokio::io::duplex(8192);
    let (read, write) = tokio::io::split(client);
    let connection = Connection {
        read: BufReader::new(Box::new(read)),
        write: Box::new(write),
        child: None,
        #[cfg(unix)]
        lease: None,
    };
    let driver = Driver {
        target: None,
        connection: Some(connection),
        stopped: false,
        deadline: DEADLINE,
    };
    (driver, server)
}
/// Answers requests with `replies` in order (then stays silent); returns every
/// request it saw once the driver disconnects.
fn backend(server: DuplexStream, replies: Vec<Value>) -> JoinHandle<Vec<Value>> {
    tokio::spawn(async move {
        let (read, mut write) = tokio::io::split(server);
        let mut read = BufReader::new(read);
        let mut replies = replies.into_iter();
        let mut seen = Vec::new();
        while let Ok(Some(request)) = read_line(&mut read).await {
            seen.push(request);
            if let Some(reply) = replies.next() {
                let _ = write_line(&mut write, &reply).await;
            }
        }
        seen
    })
}
async fn assert_stopped(driver: &mut Driver) {
    assert!(driver.stopped && driver.connection.is_none());
    let error = driver.call("observe", json!({})).await.unwrap_err();
    assert!(error.to_string().contains("stopped"), "{error:#}");
}
#[tokio::test]
async fn driver_failure_stops_without_replay() {
    let (mut driver, server) = fake_driver();
    let fake = backend(server, vec![json!({"error":"outcome unknown"})]);
    assert!(driver.call("act", json!({})).await.is_err());
    assert_stopped(&mut driver).await;
    let seen = fake.await.unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0]["method"], "act");
}
#[tokio::test]
async fn recoverable_errors_keep_the_driver_open() {
    let (mut driver, server) = fake_driver();
    let fake = backend(
        server,
        vec![
            json!({"error":"stale snapshot","recoverable":true}),
            json!({"result":{"snapshot":"fresh"}}),
            json!({"error":"user declined","recoverable":false}),
        ],
    );
    let error = driver.call("act", json!({})).await.unwrap_err();
    assert!(error.to_string().contains("stale snapshot"));
    assert!(!driver.stopped);
    assert_eq!(
        driver.call("observe", json!({})).await.unwrap()["snapshot"],
        "fresh"
    );
    assert!(driver.call("act", json!({})).await.is_err());
    assert_stopped(&mut driver).await;
    assert_eq!(fake.await.unwrap().len(), 3);
}
#[tokio::test]
async fn timeout_stops_without_retry() {
    let (mut driver, server) = fake_driver();
    driver.deadline = Duration::from_millis(50);
    let fake = backend(server, vec![]);
    let error = driver.call("act", json!({})).await.unwrap_err();
    assert!(error.to_string().contains("timed out"), "{error:#}");
    assert_stopped(&mut driver).await;
    assert_eq!(fake.await.unwrap().len(), 1, "no retry reaches the driver");
}
#[tokio::test]
async fn malformed_replies_stop_the_driver() {
    for reply in [
        &b"{\n"[..],
        &b"{\"neither\":1}\n"[..],
        &b"{\"result\":1,\"error\":\"both\"}\n"[..],
    ] {
        let (mut driver, mut server) = fake_driver();
        let fake = tokio::spawn(async move {
            let mut read = BufReader::new(&mut server);
            assert!(read_line(&mut read).await.unwrap().is_some());
            read.get_mut().write_all(reply).await.unwrap();
            assert!(read_line(&mut read).await.unwrap().is_none());
        });
        assert!(driver.call("observe", json!({})).await.is_err());
        assert_stopped(&mut driver).await;
        fake.await.unwrap();
    }
    let (mut driver, mut server) = fake_driver();
    let fake = tokio::spawn(async move {
        let mut read = BufReader::new(&mut server);
        assert!(read_line(&mut read).await.unwrap().is_some());
        // The driver hangs up mid-frame, so this write may fail.
        let _ = read.get_mut().write_all(&vec![b'x'; LIMIT + 1]).await;
    });
    assert!(driver.call("observe", json!({})).await.is_err());
    assert_stopped(&mut driver).await;
    fake.await.unwrap();
}
#[tokio::test]
async fn oversized_requests_are_refused_without_closing() {
    let (mut driver, server) = fake_driver();
    let fake = backend(server, vec![json!({"result":{}})]);
    let huge = json!({"text":"x".repeat(REQUEST_LIMIT)});
    let error = driver.call("act", huge).await.unwrap_err();
    assert!(error.to_string().contains("nothing was sent"));
    assert!(!driver.stopped);
    driver.call("observe", json!({})).await.unwrap();
    drop(driver);
    let seen = fake.await.unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0]["method"], "observe");
}

fn call(id: u64, name: &str, arguments: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}})
}
fn text(row: &Value) -> &str {
    row["result"]["content"][0]["text"].as_str().unwrap()
}
#[tokio::test]
async fn mcp_json_rpc_surface() {
    let (driver, server) = fake_driver();
    let fake = backend(
        server,
        vec![
            json!({"result":{"snapshot":"fresh","elements":[]}}),
            json!({"result":{"filled":true}}),
            json!({"result":{"stopped":true}}),
        ],
    );
    let accented = "é".repeat(3000); // 6000 bytes, 3000 characters
    let mut input = vec![
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}).to_string(),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}).to_string(),
        json!({"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}).to_string(),
        json!({"jsonrpc":"2.0","id":3,"method":"tools/list"}).to_string(),
        "{not json".into(),
        "".into(),
        "[1,2]".into(),
    ];
    input.extend(
        [
            json!({"jsonrpc":"2.0","id":4,"method":"resources/list"}),
            call(5, "suneiro_computer_observe", json!({"x":1})),
            call(6, "suneiro_computer_observe", json!({})),
            call(7, "suneiro_computer_act", json!({"action":"fill","snapshot":"s","element":"1","text":accented})),
            call(8, "suneiro_computer_act", json!({"action":"fill","snapshot":"s","element":"1","text":"a".repeat(TEXT_LIMIT + 1)})),
            call(9, "suneiro_computer_act", json!({"action":"eval"})),
            call(10, "suneiro_computer_stop", json!({})),
            call(11, "suneiro_computer_observe", json!({})),
            json!({"jsonrpc":"2.0","id":12,"method":"ping"}),
        ]
        .iter()
        .map(Value::to_string),
    );
    // Like a real client, wait for each reply; notifications and blank lines get none.
    let (mut stdin, mut stdout, task) = serve_live(driver);
    let mut rows: Vec<Value> = Vec::new();
    for line in input {
        let silent = line.is_empty() || line.contains("notifications/");
        stdin
            .write_all(format!("{line}\n").as_bytes())
            .await
            .unwrap();
        if !silent {
            rows.push(next_row(&mut stdout).await.unwrap());
        }
    }
    drop(stdin);
    task.await.unwrap();
    assert!(
        next_row(&mut stdout).await.is_none(),
        "notifications get no reply"
    );
    let ids: Vec<Value> = rows.iter().map(|r| r["id"].clone()).collect();
    assert_eq!(
        ids,
        json!([1, 2, 3, null, null, 4, 5, 6, 7, 8, 9, 10, 11, 12])
            .as_array()
            .unwrap()
            .clone()
    );
    assert!(rows.iter().all(|r| r["jsonrpc"] == "2.0"));
    assert_eq!(rows[0]["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(rows[1]["result"]["protocolVersion"], "2024-11-05");
    let tools = rows[2]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 4);
    for tool in tools {
        let schema = &tool["inputSchema"];
        assert_eq!(schema["type"], "object");
        let properties = schema["properties"].as_object().unwrap();
        for required in schema["required"].as_array().into_iter().flatten() {
            assert!(properties.contains_key(required.as_str().unwrap()));
        }
        assert!(tool["title"].is_string());
    }
    let act = tools
        .iter()
        .find(|t| t["name"] == "suneiro_computer_act")
        .unwrap();
    assert_eq!(act["annotations"]["destructiveHint"], true);
    assert_eq!(
        act["inputSchema"]["properties"]["text"]["maxLength"],
        TEXT_LIMIT
    );
    let observe = tools
        .iter()
        .find(|t| t["name"] == "suneiro_computer_observe")
        .unwrap();
    assert_eq!(observe["annotations"]["readOnlyHint"], true);
    assert_eq!(rows[3]["error"]["code"], -32700);
    assert_eq!(rows[4]["error"]["code"], -32600);
    assert_eq!(rows[5]["error"]["code"], -32601);
    assert_eq!(rows[6]["result"]["isError"], true);
    assert!(text(&rows[6]).contains("takes no arguments"));
    assert_eq!(rows[7]["result"]["isError"], false);
    assert!(text(&rows[7]).contains("fresh"));
    assert_eq!(rows[8]["result"]["isError"], false);
    assert!(text(&rows[9]).contains("characters"));
    assert_eq!(rows[10]["result"]["isError"], true);
    assert_eq!(rows[11]["result"]["isError"], false);
    assert_eq!(rows[12]["result"]["isError"], true);
    assert!(text(&rows[12]).contains("stopped"));
    assert_eq!(rows[13]["result"], json!({}));
    let seen = fake.await.unwrap();
    let methods: Vec<&str> = seen.iter().map(|r| r["method"].as_str().unwrap()).collect();
    assert_eq!(methods, ["observe", "act", "stop"]);
    assert_eq!(seen[1]["params"]["text"], accented);
}
#[tokio::test]
async fn oversized_mcp_frame_exits() {
    let (driver, _server) = fake_driver();
    let input = vec![b'x'; LIMIT + 1];
    assert!(serve(input.as_slice(), &mut Vec::new(), driver)
        .await
        .is_err());
}

/// Runs `serve` on duplex pipes: (stdin writer, stdout reader, server task).
fn serve_live(driver: Driver) -> (DuplexStream, BufReader<DuplexStream>, JoinHandle<()>) {
    let (stdin, server_in) = tokio::io::duplex(8192);
    let (server_out, stdout) = tokio::io::duplex(8192);
    let task = tokio::spawn(async move {
        serve(BufReader::new(server_in), server_out, driver)
            .await
            .unwrap();
    });
    (stdin, BufReader::new(stdout), task)
}
async fn next_row(stdout: &mut BufReader<DuplexStream>) -> Option<Value> {
    tokio::time::timeout(Duration::from_secs(10), read_line(stdout))
        .await
        .unwrap()
        .unwrap()
}
/// Receives one request, never replies (approval pending) and expects a hang-up.
fn silent_backend(server: DuplexStream) -> (tokio::sync::oneshot::Receiver<Value>, JoinHandle<()>) {
    let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
    let fake = tokio::spawn(async move {
        let mut read = BufReader::new(server);
        let request = read_line(&mut read).await.unwrap().unwrap();
        seen_tx.send(request).unwrap();
        assert!(read_line(&mut read).await.unwrap().is_none());
    });
    (seen_rx, fake)
}
#[tokio::test]
async fn cancellation_closes_driver_and_never_replies() {
    let (driver, server) = fake_driver();
    let (seen_rx, fake) = silent_backend(server);
    let (mut stdin, mut stdout, task) = serve_live(driver);
    let click = json!({"action":"click","snapshot":"s","element":"1"});
    write_line(&mut stdin, &call(7, "suneiro_computer_act", click.clone()))
        .await
        .unwrap();
    assert_eq!(seen_rx.await.unwrap()["method"], "act");
    // Pings are answered while the call is in flight; a second call is refused.
    write_line(&mut stdin, &json!({"jsonrpc":"2.0","id":8,"method":"ping"}))
        .await
        .unwrap();
    assert_eq!(next_row(&mut stdout).await.unwrap()["id"], 8);
    write_line(&mut stdin, &call(9, "suneiro_computer_observe", json!({})))
        .await
        .unwrap();
    let busy = next_row(&mut stdout).await.unwrap();
    assert_eq!(
        (busy["id"].clone(), busy["result"]["isError"].clone()),
        (json!(9), json!(true))
    );
    write_line(
        &mut stdin,
        &json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}),
    )
    .await
    .unwrap();
    fake.await.unwrap();
    write_line(&mut stdin, &call(10, "suneiro_computer_act", click))
        .await
        .unwrap();
    let after = next_row(&mut stdout).await.unwrap();
    assert_eq!(after["id"], 10, "no reply for the cancelled id");
    assert!(text(&after).contains("stopped"));
    drop(stdin);
    task.await.unwrap();
    assert!(next_row(&mut stdout).await.is_none());
}
#[tokio::test]
async fn client_disconnect_during_a_call_closes_driver() {
    let (driver, server) = fake_driver();
    let (seen_rx, fake) = silent_backend(server);
    let (mut stdin, mut stdout, task) = serve_live(driver);
    write_line(&mut stdin, &call(1, "suneiro_computer_observe", json!({})))
        .await
        .unwrap();
    assert_eq!(seen_rx.await.unwrap()["method"], "observe");
    drop(stdin);
    task.await.unwrap();
    assert!(next_row(&mut stdout).await.is_none(), "no reply after EOF");
    fake.await.unwrap();
}
#[cfg(unix)]
#[tokio::test]
async fn chrome_connects_lazily_and_reconnects_only_to_a_new_share() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let socket = dir.path().join("chrome.sock");
    let mut driver = Driver::new(Target::Chrome(socket.clone()));
    let error = driver.call("observe", json!({})).await.unwrap_err();
    assert!(error.to_string().contains("share a tab"), "{error:#}");
    let share = |reply: Value| {
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        let path = socket.clone();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            std::fs::remove_file(path).unwrap(); // one controller per share
            let mut read = BufReader::new(stream);
            assert!(read_line(&mut read).await.unwrap().is_some());
            write_line(read.get_mut(), &reply).await.unwrap();
            assert!(read_line(&mut read).await.unwrap().is_none());
        })
    };
    let first = share(json!({"error":"user declined","recoverable":false}));
    assert!(driver.call("act", json!({})).await.is_err());
    first.await.unwrap();
    let error = driver.call("observe", json!({})).await.unwrap_err();
    assert!(error.to_string().contains("share again"), "{error:#}");
    let second = share(json!({"result":{"stopped":true}}));
    driver.call("stop", json!({})).await.unwrap();
    second.await.unwrap();
    assert!(driver.stopped);
}
