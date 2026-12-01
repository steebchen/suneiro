use super::*;
use std::{io::Write, net::{IpAddr, SocketAddr}, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::{TcpListener, TcpStream}, sync::Semaphore};

pub(super) fn endpoint(address: SocketAddr) -> Result<String> {
    if let Ok(value) = std::env::var("SUNEIRO_MOBILE_ENDPOINT") {
        let url = reqwest::Url::parse(&value)?;
        let local = url.host_str().is_some_and(|host| {
            host == "localhost" || host.ends_with(".local") || host.trim_matches(['[',']']).parse::<IpAddr>().is_ok_and(|ip| match ip {
                IpAddr::V4(ip) => ip.is_private() || ip.is_loopback() || ip.is_link_local(),
                IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
            })
        });
        ensure!((url.scheme() == "https" || (url.scheme() == "http" && local)) && url.host_str().is_some() &&
            url.username().is_empty() && url.password().is_none() && url.query().is_none() && url.fragment().is_none() && url.path() == "/", "invalid mobile endpoint");
        return Ok(value.trim_end_matches('/').into());
    }
    let mut address = address;
    if address.ip().is_unspecified() {
        // UDP connect selects an interface without transmitting any packet.
        let socket = std::net::UdpSocket::bind("0.0.0.0:0")?;
        socket.connect("192.0.2.1:9")?;
        address.set_ip(socket.local_addr()?.ip());
    }
    Ok(format!("http://{address}"))
}

pub(super) fn write_pair_file(path: &Path, value: &Value) -> Result<()> {
    let temp = path.with_file_name(format!(".mobile-pair-{}",Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(&temp)?;
        file.write_all(&serde_json::to_vec(value)?)?;
        file.sync_all()?;
        std::fs::rename(&temp,path)?;
        Ok(())
    })();
    if result.is_err() { let _ = std::fs::remove_file(temp); }
    result
}

pub(super) async fn serve(listener: TcpListener, bridge: Arc<Bridge>) {
    let slots = Arc::new(Semaphore::new(32));
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            _ = tick.tick() => {
                if bridge.core.strong_count() == 0 { break; }
                let expired = {
                    let mut auth = bridge.auth.lock();
                    if unix_seconds() >= auth.expires { auth.pair_key.take().is_some() } else { false }
                };
                if expired { let _ = std::fs::remove_file(&bridge.pair_file); }
            }
            accepted = listener.accept() => {
                let Ok((stream,_)) = accepted else { break; };
                let Ok(permit) = slots.clone().try_acquire_owned() else { drop(stream); continue; };
                let bridge = bridge.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let _ = tokio::time::timeout(Duration::from_secs(45),connection(stream,bridge)).await;
                });
            }
        }
    }
    let _ = std::fs::remove_file(&bridge.pair_file);
}

#[derive(Debug)]
struct HttpError(u16);
async fn read_request(stream: &mut TcpStream) -> std::result::Result<Vec<u8>,HttpError> {
    const MAX_HEADER: usize = 8192;
    let mut bytes = Vec::with_capacity(MAX_HEADER);
    let header_end = loop {
        if let Some(position) = bytes.windows(4).position(|b| b == b"\r\n\r\n") { break position + 4; }
        if bytes.len() >= MAX_HEADER { return Err(HttpError(431)); }
        let mut chunk = [0;1024];
        let count = stream.read(&mut chunk).await.map_err(|_| HttpError(400))?;
        if count == 0 { return Err(HttpError(400)); }
        bytes.extend_from_slice(&chunk[..count]);
    };
    if header_end > MAX_HEADER { return Err(HttpError(431)); }
    let header = std::str::from_utf8(&bytes[..header_end]).map_err(|_| HttpError(400))?;
    let mut lines = header.split("\r\n");
    match lines.next() {
        Some("POST /rpc HTTP/1.1" | "POST /rpc HTTP/1.0") => {},
        _ => return Err(HttpError(404)),
    }
    let mut length = None;
    let mut content_type = false;
    for line in lines.filter(|line| !line.is_empty()) {
        let (name,value) = line.split_once(':').ok_or(HttpError(400))?;
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') { return Err(HttpError(400)); }
        let value = value.trim();
        if name.eq_ignore_ascii_case("content-length") {
            if length.is_some() || value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) { return Err(HttpError(400)); }
            let value = value.parse::<usize>().map_err(|_| HttpError(413))?;
            if value > MAX_BODY { return Err(HttpError(413)); }
            length = Some(value);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            return Err(HttpError(400));
        } else if name.eq_ignore_ascii_case("content-type") {
            if content_type || !value.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json") { return Err(HttpError(400)); }
            content_type = true;
        }
    }
    if !content_type { return Err(HttpError(415)); }
    let length = length.ok_or(HttpError(411))?;
    let mut body = bytes.split_off(header_end);
    if body.len() > length { return Err(HttpError(400)); }
    let received = body.len();
    body.resize(length,0);
    // read_exact only the missing suffix; no pipelining/keepalive is supported.
    stream.read_exact(&mut body[received..]).await.map_err(|_| HttpError(400))?;
    Ok(body)
}

async fn respond(stream: &mut TcpStream, status: u16, body: &[u8]) -> std::io::Result<()> {
    let reason = match status { 200 => "OK", 401 => "Unauthorized", 404 => "Not Found", 408 => "Request Timeout", 411 => "Length Required", 413 => "Payload Too Large", 415 => "Unsupported Media Type", 431 => "Request Header Fields Too Large", _ => "Bad Request" };
    let header = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n",body.len());
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.shutdown().await
}

async fn connection(mut stream: TcpStream, bridge: Arc<Bridge>) -> std::io::Result<()> {
    let body = match tokio::time::timeout(Duration::from_secs(10),read_request(&mut stream)).await {
        Ok(Ok(body)) => body,
        Ok(Err(HttpError(status))) => return respond(&mut stream,status,b"{}").await,
        Err(_) => return respond(&mut stream,408,b"{}").await,
    };
    let accepted = serde_json::from_slice::<Envelope>(&body).map_err(anyhow::Error::from)
        .and_then(|envelope| bridge.auth.lock().accept(envelope,unix_seconds()));
    let accepted = match accepted {
        Ok(accepted) => accepted,
        Err(_) => return respond(&mut stream,401,b"{\"error\":\"authentication failed\"}").await,
    };
    let result = if let Some(pair) = accepted.paired {
        let _ = std::fs::remove_file(&bridge.pair_file);
        Ok(pair)
    } else {
        match tokio::time::timeout(Duration::from_secs(30),bridge.dispatch(&accepted.request)).await {
            Ok(result) => result,
            Err(_) => Err(anyhow::anyhow!("request timed out")),
        }
    };
    // Backend errors may include tokens, file contents, or HTTP response bodies.
    // Deliberately send a safe constant instead of stringifying arbitrary errors.
    let response = match result {
        Ok(value) => json!({"id":accepted.request.id,"result":value}),
        Err(_) => json!({"id":accepted.request.id,"error":"Request unavailable or rejected"}),
    };
    let mut plaintext = serde_json::to_vec(&response).unwrap_or_default();
    if plaintext.len() > (MAX_RESPONSE - 1024) * 3 / 4 {
        plaintext = serde_json::to_vec(&json!({"id":accepted.request.id,"error":"Response too large"})).unwrap();
    }
    let boxed = seal(&accepted.key,&accepted.device,&plaintext).map_err(std::io::Error::other)?;
    let output = serde_json::to_vec(&json!({"device":accepted.device,"box":boxed})).map_err(std::io::Error::other)?;
    respond(&mut stream,200,&output).await
}

#[cfg(test)]
mod tests {
    use super::*;
    async fn parse(chunks: Vec<Vec<u8>>) -> std::result::Result<Vec<u8>,HttpError> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let writer = tokio::spawn(async move {
            let mut stream = TcpStream::connect(address).await.unwrap();
            for chunk in chunks { stream.write_all(&chunk).await.unwrap(); tokio::task::yield_now().await; }
            stream.shutdown().await.unwrap();
        });
        let (mut stream,_) = listener.accept().await.unwrap();
        let result = read_request(&mut stream).await;
        writer.await.unwrap();
        result
    }
    #[tokio::test]
    async fn bounded_http_framing_and_fragmented_body() {
        let header = b"POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 7\r\n\r\n";
        let result = parse(vec![header[..10].to_vec(),header[10..].to_vec(),b"{\"a\":".to_vec(),b"1}".to_vec()]).await.unwrap();
        assert_eq!(result,b"{\"a\":1}");
        for (request,status) in [
            ("POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 1048577\r\n\r\n",413),
            ("POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 1\r\nContent-Length: 1\r\n\r\nx",400),
            ("POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",400),
            ("POST /rpc HTTP/1.1\r\nContent-Length: 0\r\n\r\n",415),
            ("POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\n\r\n",411),
            ("GET /rpc HTTP/1.1\r\n\r\n",404),
            ("POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: 3\r\n\r\nx",400),
        ] {
            assert!(matches!(parse(vec![request.as_bytes().to_vec()]).await,Err(HttpError(code)) if code == status),"{request:?}");
        }
        let overlong = format!("POST /rpc HTTP/1.1\r\nX-Long: {}\r\n\r\n","x".repeat(8192));
        assert!(matches!(parse(vec![overlong.into_bytes()]).await,Err(HttpError(431))));
    }
}
