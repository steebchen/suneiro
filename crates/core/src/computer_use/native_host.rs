//! Chrome native messaging <-> one private, single-controller Unix connection.
//!
//! Rendezvous: `<base>/sncu-<uid>/chrome.sock`, base = `$SUNEIRO_COMPUTER_RUNTIME_DIR`,
//! else the temp dir, else `/tmp` when the temp dir would not fit `sun_path`.
//! One host per user (flock); one controller per share (unlinked on accept).
use super::*;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};

/// Under every platform's `sun_path` limit (104 on macOS, 108 on Linux).
const MAX_SOCKET_PATH: usize = 100;

fn uid() -> u32 {
    unsafe { libc::geteuid() }
}

/// The stable per-user socket path shared by the native host and MCP server.
pub fn socket_path(base: Option<&Path>) -> Result<PathBuf> {
    let name = format!("sncu-{}/chrome.sock", uid());
    let fits = |path: &PathBuf| path.as_os_str().len() < MAX_SOCKET_PATH;
    let path = match base {
        Some(base) => base.join(&name),
        None => Some(std::env::temp_dir().join(&name))
            .filter(fits)
            .unwrap_or_else(|| Path::new("/tmp").join(&name)),
    };
    ensure!(
        path.is_absolute() && fits(&path),
        "Chrome socket path {} must be absolute and shorter than {MAX_SOCKET_PATH} bytes",
        path.display()
    );
    Ok(path)
}
fn default_socket() -> Result<PathBuf> {
    socket_path(std::env::var_os(RUNTIME_ENV).as_deref().map(Path::new))
}

/// Creates (or verifies) a directory owned by this user with mode 0700.
fn private_dir(directory: &Path) -> Result<()> {
    match std::fs::DirBuilder::new().mode(0o700).create(directory) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    let metadata = std::fs::symlink_metadata(directory)?;
    ensure!(
        metadata.is_dir() && metadata.uid() == uid() && metadata.mode() & 0o777 == 0o700,
        "unsafe computer-use directory {}",
        directory.display()
    );
    Ok(())
}

fn exclusive(path: &Path, busy: &str) -> Result<std::fs::File> {
    use std::os::unix::{fs::OpenOptionsExt, io::AsRawFd};
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    ensure!(
        unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0,
        "{busy}"
    );
    Ok(lock)
}

/// Cooperative cross-process lock: only one Suneiro native controller per user.
pub fn native_lease() -> Result<std::fs::File> {
    let socket = default_socket()?;
    let directory = socket.parent().context("runtime directory missing")?;
    private_dir(directory)?;
    exclusive(
        &directory.join("native.lock"),
        "another Suneiro native controller is active",
    )
}

pub fn validate_socket(path: &Path) -> Result<()> {
    ensure!(path.is_absolute(), "absolute Chrome socket path required");
    let parent = path.parent().context("socket parent missing")?;
    let directory = std::fs::symlink_metadata(parent)?;
    let socket = std::fs::symlink_metadata(path)?;
    ensure!(
        directory.is_dir() && directory.uid() == uid() && directory.mode() & 0o777 == 0o700,
        "Chrome bridge directory must be owned by this user and mode 0700"
    );
    ensure!(
        socket.file_type().is_socket() && socket.uid() == uid() && socket.mode() & 0o777 == 0o600,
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
    ensure!(
        bytes.len() <= REQUEST_LIMIT,
        "Chrome native frame too large"
    );
    write.write_all(&(bytes.len() as u32).to_ne_bytes()).await?;
    write.write_all(&bytes).await?;
    write.flush().await?;
    Ok(())
}
/// Removes the socket on exit; the lock keeps other hosts from rebinding first.
struct Endpoint(PathBuf);
impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
type Frame = Option<Result<Option<Value>>>;
fn log_unexpected(frame: Frame) {
    match frame {
        Some(Ok(Some(_))) => eprintln!("suneiro-computer: unexpected extension message; closing"),
        Some(Err(error)) => eprintln!("suneiro-computer: extension channel failed: {error:#}"),
        _ => {}
    }
}

pub async fn run() -> Result<()> {
    let socket = default_socket()?;
    let directory = socket.parent().context("runtime directory missing")?;
    private_dir(directory)?;
    let _lock = exclusive(
        &directory.join("chrome.lock"),
        "another Suneiro Chrome native host is running; stop that share first",
    )?;
    // Holding the lock, any socket left here is stale; never touch foreign files.
    match std::fs::symlink_metadata(&socket) {
        Ok(metadata) => {
            ensure!(
                metadata.file_type().is_socket() && metadata.uid() == uid(),
                "refusing to replace {}",
                socket.display()
            );
            std::fs::remove_file(&socket)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let listener = tokio::net::UnixListener::bind(&socket)
        .with_context(|| format!("cannot bind {}", socket.display()))?;
    let endpoint = Endpoint(socket);
    std::fs::set_permissions(&endpoint.0, std::fs::Permissions::from_mode(0o600))?;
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
    write_native(&mut output, &json!({"event":"ready","socket":endpoint.0})).await?;
    let (stream, _) = tokio::select! {
        result = listener.accept() => result?,
        frame = input.recv() => {
            log_unexpected(frame);
            return Ok(());
        }
    };
    // Consumed capability: a second agent cannot join or take over the grant.
    drop(listener);
    std::fs::remove_file(&endpoint.0)?;
    let (read, mut write) = stream.into_split();
    let mut read = BufReader::new(read);
    loop {
        let request = tokio::select! {
            value = read_line(&mut read) => match value? { Some(value) => value, None => break },
            frame = input.recv() => {
                log_unexpected(frame);
                break;
            }
        };
        // Replies (including recoverable errors) are relayed verbatim; the
        // controller decides whether to close.
        let reply = tokio::time::timeout(DEADLINE, async {
            tokio::time::timeout(WRITE_TIMEOUT, write_native(&mut output, &request)).await??;
            tokio::select! {
                reply = input.recv() => reply.context("Chrome reader closed")??
                    .context("Chrome disconnected; outcome unknown; no retry"),
                _ = read.read_u8() => bail!("controller disconnected or pipelined a request; no retry"),
            }
        })
        .await
        .context("Chrome timed out; outcome unknown; no retry")??;
        tokio::time::timeout(WRITE_TIMEOUT, write_line(&mut write, &reply)).await??;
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
        let huge = json!({"text":"x".repeat(REQUEST_LIMIT)});
        assert!(write_native(&mut Vec::new(), &huge).await.is_err());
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
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = dir.path().join("link");
        symlink(&socket, &link).unwrap();
        assert!(validate_socket(&link).is_err());
        let file = dir.path().join("file");
        std::fs::write(&file, "").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(validate_socket(&file).is_err());
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(validate_socket(&socket).is_err());
    }
    #[test]
    fn socket_path_is_stable_and_fits_sun_path() {
        let path = socket_path(None).unwrap();
        assert!(path.as_os_str().len() < 104);
        assert_eq!(path, socket_path(None).unwrap());
        assert!(path.ends_with(format!("sncu-{}/chrome.sock", uid())));
        let base = Path::new("/r");
        assert_eq!(
            socket_path(Some(base)).unwrap(),
            base.join(format!("sncu-{}/chrome.sock", uid()))
        );
        let long = PathBuf::from(format!("/{}", "d".repeat(120)));
        assert!(socket_path(Some(&long)).is_err());
        assert!(socket_path(Some(Path::new("relative"))).is_err());
    }
    #[test]
    fn private_dir_rejects_foreign_modes_and_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let private = dir.path().join("p");
        private_dir(&private).unwrap();
        private_dir(&private).unwrap();
        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(private_dir(&private).is_err());
        let link = dir.path().join("l");
        std::os::unix::fs::symlink(&private, &link).unwrap();
        assert!(private_dir(&link).is_err());
    }
}
