//! Chrome native messaging <-> one private, single-controller Unix connection.
use super::*;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};

/// Cooperative cross-process lock: only one Suneiro native controller per user.
pub fn native_lease() -> Result<std::fs::File> {
    use std::os::unix::{fs::OpenOptionsExt, io::AsRawFd};
    let uid = unsafe { libc::geteuid() };
    let directory = std::env::temp_dir().join(format!("sncu-native-{uid}"));
    match std::fs::DirBuilder::new().mode(0o700).create(&directory) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    let metadata = std::fs::symlink_metadata(&directory)?;
    ensure!(
        metadata.is_dir() && metadata.uid() == uid && metadata.mode() & 0o777 == 0o700,
        "unsafe native controller directory"
    );
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(directory.join("controller.lock"))?;
    ensure!(
        unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0,
        "another Suneiro native controller is active"
    );
    Ok(lock)
}

pub fn validate_socket(path: &Path) -> Result<()> {
    ensure!(path.is_absolute(), "absolute Chrome socket path required");
    let parent = path.parent().context("socket parent missing")?;
    let directory = std::fs::symlink_metadata(parent)?;
    let socket = std::fs::symlink_metadata(path)?;
    let uid = unsafe { libc::geteuid() };
    ensure!(
        directory.is_dir() && directory.uid() == uid && directory.mode() & 0o777 == 0o700,
        "Chrome bridge directory must be owned by this user and mode 0700"
    );
    ensure!(
        socket.file_type().is_socket() && socket.uid() == uid && socket.mode() & 0o777 == 0o600,
        "Chrome bridge socket must be owned by this user and mode 0600"
    );
    Ok(())
}

fn read_native<R: std::io::Read>(read: &mut R) -> Result<Option<Value>> {
    let mut header = [0; 4];
    let first = read.read(&mut header[..1])?;
    if first == 0 {
        return Ok(None);
    }
    read.read_exact(&mut header[1..])?;
    let size = u32::from_ne_bytes(header) as usize;
    ensure!(
        size > 0 && size <= LIMIT,
        "invalid Chrome native frame length"
    );
    let mut bytes = vec![0; size];
    read.read_exact(&mut bytes)?;
    Ok(Some(serde_json::from_slice(&bytes)?))
}
async fn write_native<W: AsyncWrite + Unpin>(write: &mut W, value: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    // Chrome limits host -> extension messages to 1 MiB.
    ensure!(bytes.len() <= 1024 * 1024, "Chrome native frame too large");
    write.write_all(&(bytes.len() as u32).to_ne_bytes()).await?;
    write.write_all(&bytes).await?;
    write.flush().await?;
    Ok(())
}
struct Endpoint(std::path::PathBuf);
impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0.join("bridge.sock"));
        let _ = std::fs::remove_dir(&self.0);
    }
}

pub async fn run() -> Result<()> {
    let path = std::env::temp_dir().join(format!("sncu-{}", uuid::Uuid::new_v4().simple()));
    std::fs::DirBuilder::new().mode(0o700).create(&path)?;
    let endpoint = Endpoint(path);
    let socket = endpoint.0.join("bridge.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
    // Tokio stdin uses an uncancellable blocking task: runtime shutdown would hang
    // until Chrome closes its port, even after the controller disconnected.
    // A dedicated OS thread can remain blocked without retaining the runtime.
    let (sender, mut input) = tokio::sync::mpsc::channel(1);
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut read = stdin.lock();
        loop {
            let frame = read_native(&mut read);
            let finished = !matches!(frame, Ok(Some(_)));
            if sender.blocking_send(frame).is_err() || finished {
                break;
            }
        }
    });
    let mut output = tokio::io::stdout();
    write_native(&mut output, &json!({"event":"ready","socket":socket})).await?;
    let (stream, _) = tokio::select! {
        result = listener.accept() => result?,
        _ = input.recv() => return Ok(()),
    };
    // Consumed capability: a second agent cannot join or take over the grant.
    drop(listener);
    std::fs::remove_file(&socket)?;
    let (read, mut write) = stream.into_split();
    let mut read = BufReader::new(read);
    loop {
        let request = tokio::select! {
            value = read_line(&mut read) => match value? { Some(value) => value, None => break },
            _ = input.recv() => break,
        };
        let reply = tokio::time::timeout(DEADLINE, async {
            tokio::time::timeout(Duration::from_secs(10), write_native(&mut output, &request)).await??;
            tokio::select! {
                reply = input.recv() => reply.context("Chrome reader closed")??
                    .context("Chrome disconnected; outcome unknown; no retry"),
                _ = read.read_u8() => bail!("controller disconnected or pipelined a request; no retry"),
            }
        })
        .await
        .context("Chrome timed out; outcome unknown; no retry")??;
        tokio::time::timeout(Duration::from_secs(10), write_line(&mut write, &reply)).await??;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn native_frames_are_length_prefixed_and_bounded() {
        let mut bytes = Vec::new();
        write_native(&mut bytes, &json!({"ok":true})).await.unwrap();
        assert_eq!(u32::from_ne_bytes(bytes[..4].try_into().unwrap()), 11);
        assert_eq!(
            read_native(&mut bytes.as_slice()).unwrap(),
            Some(json!({"ok":true}))
        );
        assert!(read_native(&mut ((LIMIT + 1) as u32).to_ne_bytes().as_slice()).is_err());
        assert!(read_native(&mut [1, 0].as_slice()).is_err());
    }
    #[test]
    fn socket_permissions_and_symlinks_fail_closed() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let socket = dir.path().join("test.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        validate_socket(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(validate_socket(&socket).is_err());
        let link = dir.path().join("link");
        symlink(&socket, &link).unwrap();
        assert!(validate_socket(&link).is_err());
    }
}
