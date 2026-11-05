use super::*;

#[test]
fn registration_is_opt_in_and_bound_to_one_chat() {
    let mut vars = HashMap::new();
    assert!(mcp_config("chat", &vars).is_none());
    vars.insert(
        "SUNEIRO_COMPUTER_BINARY".into(),
        "/opt/suneiro-computer".into(),
    );
    vars.insert(
        "SUNEIRO_COMPUTER_SOCKET".into(),
        "/private/bridge.sock".into(),
    );
    assert!(mcp_config("chat", &vars).is_none());
    vars.insert("SUNEIRO_COMPUTER_SESSION".into(), "chat".into());
    assert_eq!(
        mcp_config("chat", &vars).unwrap()["args"],
        json!(["--chrome-socket", "/private/bridge.sock"])
    );
    assert!(mcp_config("another-chat", &vars).is_none());
    vars.insert("SUNEIRO_COMPUTER_BINARY".into(), "relative".into());
    assert!(mcp_config("chat", &vars).is_none());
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
}
fn fake_driver() -> (Driver, tokio::io::DuplexStream) {
    let (client, server) = tokio::io::duplex(8192);
    let (read, write) = tokio::io::split(client);
    (
        Driver {
            read: BufReader::new(Box::new(read)),
            write: Box::new(write),
            child: None,
            stopped: false,
            #[cfg(unix)]
            lease: None,
        },
        server,
    )
}
#[tokio::test]
async fn driver_failure_stops_without_replay() {
    let (mut driver, mut server) = fake_driver();
    tokio::spawn(async move {
        let mut read = BufReader::new(&mut server);
        assert_eq!(
            read_line(&mut read).await.unwrap().unwrap()["method"],
            "act"
        );
        write_line(read.get_mut(), &json!({"error":"outcome unknown"}))
            .await
            .unwrap();
    });
    assert!(driver.call("act", json!({})).await.is_err());
    assert!(driver.stopped);
    assert!(driver
        .call("observe", json!({}))
        .await
        .unwrap_err()
        .to_string()
        .contains("stopped"));
}
#[tokio::test]
async fn mcp_discovery_and_human_scoped_driver_round_trip() {
    let (driver, mut backend) = fake_driver();
    tokio::spawn(async move {
        let mut reader = BufReader::new(&mut backend);
        assert_eq!(
            read_line(&mut reader).await.unwrap().unwrap()["method"],
            "observe"
        );
        write_line(
            reader.get_mut(),
            &json!({"result":{"snapshot":"fresh","elements":[]}}),
        )
        .await
        .unwrap();
    });
    let requests = [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"suneiro_computer_observe","arguments":{}}}),
        json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"suneiro_computer_act","arguments":{"action":"eval"}}}),
    ];
    let input = requests
        .iter()
        .map(|v| format!("{v}\n"))
        .collect::<String>();
    let mut output = Vec::new();
    serve(input.as_bytes(), &mut output, driver).await.unwrap();
    let rows: Vec<Value> = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(rows[1]["result"]["tools"].as_array().unwrap().len(), 4);
    assert_eq!(rows[2]["result"]["isError"], false);
    assert!(rows[2]["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("fresh"));
    assert_eq!(rows[3]["result"]["isError"], true);
}
