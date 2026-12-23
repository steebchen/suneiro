//! The private socket of the running app, and the host Chrome starts for the
//! extension: a pipe between Chrome native messaging and that socket.
//!
//! Path: `<base>/sncu-<uid>/<app>.sock`, base = `$SUNEIRO_COMPUTER_RUNTIME_DIR`, else
//! the user's temp dir, else `/tmp` when that would not fit `sun_path`. `<app>` is
//! derived from the executable, so Chrome's host finds the app it belongs to.
use super::*;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt};

/// Under every platform's `sun_path` limit (104 on macOS, 108 on Linux).
const MAX_SOCKET_PATH: usize = 100;
const OFF: &str = "Open Suneiro and turn on Chrome in a chat first.";

fn uid() -> u32 {
    unsafe { libc::geteuid() }
}

/// The user's private temp dir, also when a terminal set another `TMPDIR`.
fn temp_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        let mut buf = vec![0u8; 1024];
        let size = unsafe { libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, buf.as_mut_ptr().cast(), buf.len()) };
        if size > 1 && size <= buf.len() {
            buf.truncate(size - 1);
            if let Ok(path) = String::from_utf8(buf) {
                return path.into();
            }
        }
    }
    std::env::temp_dir()
}

/// The socket of the app with this executable.
pub fn socket_path(base: Option<&Path>, executable: &Path) -> Result<PathBuf> {
    use sha2::{Digest, Sha256};
    use std::os::unix::ffi::OsStrExt;
    let id: String = Sha256::digest(executable.as_os_str().as_bytes()).iter().take(6).map(|b| format!("{b:02x}")).collect();
    let name = format!("sncu-{}/{id}.sock", uid());
    let fits = |path: &PathBuf| path.as_os_str().len() < MAX_SOCKET_PATH;
    let path = match base {
        Some(base) => base.join(&name),
        None => Some(temp_dir().join(&name)).filter(fits).unwrap_or_else(|| Path::new("/tmp").join(&name)),
    };
    ensure!(
        path.is_absolute() && fits(&path),
        "socket path {} must be absolute and shorter than {MAX_SOCKET_PATH} bytes",
        path.display()
    );
    Ok(path)
}
pub(super) fn runtime_dir() -> Option<PathBuf> {
    std::env::var_os(RUNTIME_ENV).map(PathBuf::from)
}

/// The executable at the other end. The directory keeps other users out; this
/// keeps out what the same user runs, such as an agent's own shell.
#[cfg(target_os = "macos")]
pub(super) fn verify_peer(stream: &tokio::net::UnixStream, expected: &Path) -> Result<()> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
    let mut pid: libc::pid_t = 0;
    let mut size = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let ok = unsafe {
        libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERPID, (&mut pid as *mut libc::pid_t).cast(), &mut size)
    };
    ensure!(ok == 0 && pid > 0, "cannot identify the other process");
    let mut buf = vec![0u8; 4096];
    let length = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    ensure!(length > 0, "cannot identify the other process");
    let path = Path::new(std::ffi::OsStr::from_bytes(&buf[..length as usize])).canonicalize()?;
    ensure!(path == expected.canonicalize()?, "{} is not Suneiro", path.display());
    Ok(())
}
#[cfg(not(target_os = "macos"))]
pub(super) fn verify_peer(_: &tokio::net::UnixStream, _: &Path) -> Result<()> {
    Ok(())
}

/// Creates (or verifies) a directory owned by this user with mode 0700.
pub(super) fn private_dir(directory: &Path) -> Result<()> {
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

pub(super) fn exclusive(path: &Path, busy: &str) -> Result<std::fs::File> {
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
#[cfg(feature = "native-helper")]
pub fn native_lease() -> Result<std::fs::File> {
    let socket = socket_path(runtime_dir().as_deref(), &std::env::current_exe()?)?;
    let directory = socket.parent().context("runtime directory missing")?;
    private_dir(directory)?;
    exclusive(
        &directory.join("native.lock"),
        "another Suneiro native controller is active",
    )
}

pub fn validate_socket(path: &Path) -> Result<()> {
    ensure!(path.is_absolute(), "absolute socket path required");
    let parent = path.parent().context("socket parent missing")?;
    let directory = std::fs::symlink_metadata(parent)?;
    let socket = std::fs::symlink_metadata(path)?;
    ensure!(
        directory.is_dir() && directory.uid() == uid() && directory.mode() & 0o777 == 0o700,
        "socket directory must be owned by this user and mode 0700"
    );
    ensure!(
        socket.file_type().is_socket() && socket.uid() == uid() && socket.mode() & 0o777 == 0o600,
        "socket must be owned by this user and mode 0600"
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
async fn connect() -> Result<tokio::net::UnixStream> {
    let executable = std::env::current_exe()?.canonicalize()?;
    let socket = socket_path(runtime_dir().as_deref(), &executable)?;
    validate_socket(&socket)?;
    let stream = tokio::net::UnixStream::connect(&socket).await?;
    // Tests run the app in another executable.
    #[cfg(debug_assertions)]
    let executable = std::env::var_os("SUNEIRO_COMPUTER_PEER").map(PathBuf::from).unwrap_or(executable);
    verify_peer(&stream, &executable)?;
    Ok(stream)
}

/// Relays whole messages both ways until either side ends. The app and the
/// extension each enforce the protocol; when one goes away, so does the share.
pub async fn run() -> Result<()> {
    // Tokio stdin uses an uncancellable blocking task: runtime shutdown would hang
    // until Chrome closes its port. A dedicated OS thread can remain blocked
    // without retaining the runtime.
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
    let stream = match connect().await {
        Ok(stream) => stream,
        Err(error) => {
            write_native(&mut output, &json!({"event":"refused","reason":OFF})).await?;
            return Err(error);
        }
    };
    let (read, mut write) = stream.into_split();
    let mut read = BufReader::new(read);
    let mut buf = Vec::new();
    loop {
        tokio::select! {
            message = next_frame(&mut read, &mut buf) => match message? {
                Some(message) => {
                    let message = serde_json::from_slice(&message)?;
                    tokio::time::timeout(WRITE_TIMEOUT, write_native(&mut output, &message)).await??;
                }
                None => return Ok(()),
            },
            message = input.recv() => match message.context("Chrome reader closed")?? {
                Some(message) => tokio::time::timeout(WRITE_TIMEOUT, write_line(&mut write, &message)).await??,
                None => return Ok(()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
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
        let app = Path::new("/Applications/Suneiro.app/Contents/MacOS/suneiro-desktop");
        let path = socket_path(None, app).unwrap();
        assert!(path.as_os_str().len() < 104);
        assert_eq!(path, socket_path(None, app).unwrap());
        assert_ne!(path, socket_path(None, Path::new("/other")).unwrap(), "each app has its own");
        assert!(socket_path(Some(Path::new("/r")), app).unwrap().starts_with(format!("/r/sncu-{}", uid())));
        let long = PathBuf::from(format!("/{}", "d".repeat(120)));
        assert!(socket_path(Some(&long), app).is_err());
        assert!(socket_path(Some(Path::new("relative")), app).is_err());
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
