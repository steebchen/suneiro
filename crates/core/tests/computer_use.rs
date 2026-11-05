#![cfg(unix)]
use serde_json::{json, Value};
use std::time::Duration;
use suneiro_core::computer_use::{native_host::validate_socket, read_line, write_line};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
async fn native_read(read: &mut tokio::process::ChildStdout) -> Value {
    let size = tokio::time::timeout(Duration::from_secs(10), read.read_u32_le())
        .await
        .unwrap()
        .unwrap();
    assert!(size < 4 * 1024 * 1024);
    let mut bytes = vec![0; size as usize];
    read.read_exact(&mut bytes).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}
async fn native_write(write: &mut tokio::process::ChildStdin, value: Value) {
    let bytes = serde_json::to_vec(&value).unwrap();
    write.write_u32_le(bytes.len() as u32).await.unwrap();
    write.write_all(&bytes).await.unwrap();
    write.flush().await.unwrap();
}
#[tokio::test]
async fn chrome_native_bridge_consumes_single_controller_and_cleans_up() {
    let mut host = suneiro_core::env::tokio_command(env!("CARGO_BIN_EXE_suneiro-computer"))
        .arg("--native-host")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = host.stdin.take().unwrap();
    let mut output = host.stdout.take().unwrap();
    let ready = native_read(&mut output).await;
    let path = std::path::Path::new(ready["socket"].as_str().unwrap());
    let directory = path.parent().unwrap().to_path_buf();
    validate_socket(path).unwrap();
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
    assert!(tokio::time::timeout(Duration::from_secs(10), host.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
    assert!(!directory.exists());
}
#[tokio::test]
async fn controller_disconnect_during_approval_stops_host_without_chrome_reply() {
    let mut host = suneiro_core::env::tokio_command(env!("CARGO_BIN_EXE_suneiro-computer"))
        .arg("--native-host")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let _input = host.stdin.take().unwrap(); // Chrome remains open, but never approves.
    let mut output = host.stdout.take().unwrap();
    let ready = native_read(&mut output).await;
    let mut stream = tokio::net::UnixStream::connect(ready["socket"].as_str().unwrap())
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
    assert!(!tokio::time::timeout(Duration::from_secs(10), host.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
}

#[tokio::test]
async fn extension_disconnect_during_an_action_closes_without_resend() {
    let mut host = suneiro_core::env::tokio_command(env!("CARGO_BIN_EXE_suneiro-computer"))
        .arg("--native-host")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let input = host.stdin.take().unwrap();
    let mut output = host.stdout.take().unwrap();
    let ready = native_read(&mut output).await;
    let stream = tokio::net::UnixStream::connect(ready["socket"].as_str().unwrap())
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
    assert!(
        tokio::time::timeout(Duration::from_secs(10), read_line(&mut read))
            .await
            .unwrap()
            .unwrap()
            .is_none()
    );
    assert!(!tokio::time::timeout(Duration::from_secs(10), host.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
}
