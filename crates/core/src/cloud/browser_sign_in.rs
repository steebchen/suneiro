//! Signs in through the system browser: a page of the deployment, and its answer to a port
//! on this Mac (RFC 8252 with PKCE). The password never enters the app.
//!
//! Nothing here may be logged or put into an error: the address, state, verifier, code and
//! tokens are secrets, so no struct that holds one has a `Debug` output.
use super::{auth, Cloud, CloudAccount, CloudConfig};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use reqwest::Url;
use serde::Serialize;
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
    task::JoinSet,
    time::timeout,
};

pub(super) const CLIENT_ID: &str = "suneiro-desktop";
const AUTHORIZE_PATH: &str = "/v1/desktop-auth/authorize";
pub(super) const TOKEN_PATH: &str = "/v1/desktop-auth/token";
/// Long enough to confirm a new account's email on the way.
const LIMIT: Duration = Duration::from_secs(15 * 60);
const MAX_CONNECTIONS: usize = 16;
/// Room for the longest code and what the browser adds, also cookies of other programs.
const MAX_HEAD: usize = 16 * 1024;
/// The code carries the sealed browser session.
const MAX_CODE: usize = 8 * 1024;
const CONNECTION_LIMIT: Duration = Duration::from_secs(5);
const CANCELLED: &str = "Sign-in was cancelled.";

/// The page to open; `id` names this sign-in.
#[derive(Serialize)]
pub struct SignInPage {
    pub id: String,
    pub url: String,
}

/// The one sign-in that is under way. Dropping it ends the wait and closes the port.
pub(super) struct Waiting {
    id: String,
    flow: Option<Flow>,
    _stop: oneshot::Sender<()>,
}
struct Flow {
    listener: TcpListener,
    expected: Arc<Expected>,
    verifier: String,
    config: CloudConfig,
    generation: u64,
    stopped: oneshot::Receiver<()>,
}
struct Expected {
    host: String,
    state: String,
}
enum Answer {
    Code(String),
    Cancelled,
}

impl Cloud {
    /// Opens the port for the answer and says which page to open in the browser.
    pub async fn begin_sign_in(&self, create: bool) -> Result<SignInPage> {
        let (config, metadata) = self.discover().await?;
        ensure!(
            offered(&metadata),
            "Suneiro Cloud can't sign you in through the browser yet. Try again later."
        );
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.ok();
        let port = listener
            .as_ref()
            .and_then(|listener| listener.local_addr().ok())
            .map(|address| address.port());
        let (Some(listener), Some(port)) = (listener, port) else {
            bail!("Suneiro couldn't open a local port for the sign-in. Check your security software and try again.");
        };
        let host = format!("127.0.0.1:{port}");
        let (state, verifier) = (secret(), secret());
        let mut url = Url::parse(&format!(
            "{}{AUTHORIZE_PATH}",
            config.endpoint.trim_end_matches('/')
        ))
        .context("Invalid cloud URL")?;
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", CLIENT_ID)
            .append_pair("redirect_uri", &redirect(&host))
            .append_pair("code_challenge", &auth::digest(&verifier))
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state);
        if create {
            url.query_pairs_mut().append_pair("screen", "sign-up");
        }
        // Under the lock, so that the last one to begin is also the last one here.
        let mut waiting = self.browser_sign_in.lock();
        let generation = self.auth.next_generation();
        ensure!(
            self.config() == config,
            "Cloud configuration changed. Click Sign in to try again."
        );
        let id = uuid::Uuid::new_v4().to_string();
        let (stop, stopped) = oneshot::channel();
        // Replaces an earlier one, which ends with that.
        *waiting = Some(Waiting {
            id: id.clone(),
            flow: Some(Flow {
                listener,
                expected: Arc::new(Expected { host, state }),
                verifier,
                config,
                generation,
                stopped,
            }),
            _stop: stop,
        });
        Ok(SignInPage {
            id,
            url: url.into(),
        })
    }
    /// Waits for the browser, then signs in with what it brought.
    pub async fn finish_sign_in(self: &Arc<Self>, id: &str) -> Result<CloudAccount> {
        self.finish_within(id, LIMIT).await
    }
    pub(super) async fn finish_within(
        self: &Arc<Self>,
        id: &str,
        limit: Duration,
    ) -> Result<CloudAccount> {
        let flow = self
            .browser_sign_in
            .lock()
            .as_mut()
            .filter(|waiting| waiting.id == id)
            .and_then(|waiting| waiting.flow.take())
            .context(CANCELLED)?;
        let result = self.sign_in_with(flow, limit).await;
        // Before anybody hears of the login: a late cancel has nothing to end any more.
        let mut waiting = self.browser_sign_in.lock();
        if waiting.as_ref().is_some_and(|waiting| waiting.id == id) {
            *waiting = None;
        }
        drop(waiting);
        self.emit_account();
        result?;
        self.remember_account()?;
        self.signed_in();
        Ok(self.account())
    }
    async fn sign_in_with(&self, flow: Flow, limit: Duration) -> Result<()> {
        let Flow {
            listener,
            expected,
            verifier,
            config,
            generation,
            stopped,
        } = flow;
        let answer = tokio::select! {
            _ = stopped => bail!(CANCELLED),
            answer = timeout(limit, answer(listener, expected.clone())) => answer
                .map_err(|_| anyhow::anyhow!("Sign-in took too long. Click Sign in to try again."))?,
        };
        let Answer::Code(code) = answer else {
            bail!(CANCELLED);
        };
        ensure!(self.auth.is_current(generation), CANCELLED);
        self.store
            .set_setting("cloud_auth_namespace", &auth::namespace(&config))?;
        self.detach();
        let result = self
            .auth
            .exchange(
                &code,
                &verifier,
                &redirect(&expected.host),
                &config,
                generation,
            )
            .await;
        if result.is_err() && !self.auth.is_current(generation) {
            bail!(CANCELLED);
        }
        result
    }
    /// Ends this sign-in, also when the browser has answered already.
    pub fn cancel_sign_in(&self, id: &str) {
        let mut waiting = self.browser_sign_in.lock();
        if waiting.as_ref().is_some_and(|waiting| waiting.id == id) {
            self.auth.next_generation();
            *waiting = None;
        }
    }
    /// Another login or deployment was chosen: the browser's answer is no longer wanted.
    pub(super) fn drop_browser_sign_in(&self) {
        *self.browser_sign_in.lock() = None;
    }
}

fn offered(metadata: &Value) -> bool {
    let desktop = &metadata["authentication"]["desktop"];
    desktop["clientId"] == CLIENT_ID
        && desktop["authorizePath"] == AUTHORIZE_PATH
        && desktop["tokenPath"] == TOKEN_PATH
}
fn secret() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}
fn redirect(host: &str) -> String {
    format!("http://{host}/callback")
}

/// The first valid answer. Browsers open connections ahead and ask for icons, and other
/// programs may knock: each connection stands for itself and none of those ends the wait.
async fn answer(listener: TcpListener, expected: Arc<Expected>) -> Answer {
    let (found, mut answers) = mpsc::channel(1);
    let mut open = JoinSet::new();
    loop {
        tokio::select! {
            Some(answer) = answers.recv() => return answer,
            _ = open.join_next(), if !open.is_empty() => {}
            accepted = listener.accept(), if open.len() < MAX_CONNECTIONS => match accepted {
                Ok((stream, _)) => {
                    let (expected, found) = (expected.clone(), found.clone());
                    open.spawn(async move {
                        let _ = timeout(CONNECTION_LIMIT, serve(stream, &expected, found)).await;
                    });
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            },
        }
    }
}
async fn serve(mut stream: TcpStream, expected: &Expected, found: mpsc::Sender<Answer>) {
    let answer = match head(&mut stream).await {
        Some(head) => read_answer(&head, expected),
        None => Err("400 Bad Request"),
    };
    let (status, text) = match &answer {
        Ok(Answer::Code(_)) => (
            "200 OK",
            "Return to Suneiro to finish signing in. You can close this tab.",
        ),
        Ok(Answer::Cancelled) => ("200 OK", "Sign-in was cancelled. You can close this tab."),
        Err(status) => (*status, "This page isn't part of a sign-in."),
    };
    let page = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Suneiro</title><p>{text}</p></html>"
    );
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    // A browser that is gone already has still answered.
    let _ = timeout(Duration::from_secs(1), async {
        stream.write_all(reply.as_bytes()).await?;
        stream.shutdown().await
    })
    .await;
    if let Ok(answer) = answer {
        let _ = found.try_send(answer);
    }
}
async fn head(stream: &mut TcpStream) -> Option<String> {
    let (mut head, mut chunk) = (Vec::new(), [0u8; 1024]);
    while !head.windows(4).any(|end| end == b"\r\n\r\n") {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 || head.len() + read > MAX_HEAD {
            return None;
        }
        head.extend_from_slice(&chunk[..read]);
    }
    String::from_utf8(head).ok()
}
fn read_answer(head: &str, expected: &Expected) -> Result<Answer, &'static str> {
    const REFUSED: &str = "400 Bad Request";
    let mut lines = head.split("\r\n");
    let mut request = lines.next().unwrap_or("").split(' ');
    let (Some("GET"), Some(target), Some("HTTP/1.1")) =
        (request.next(), request.next(), request.next())
    else {
        return Err(REFUSED);
    };
    let Some(("/callback", query)) = target.split_once('?') else {
        return Err("404 Not Found");
    };
    if request.next().is_some() || query.contains('#') {
        return Err(REFUSED);
    }
    let hosts: Vec<&str> = lines
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .filter(|(name, _)| name.eq_ignore_ascii_case("host"))
        .map(|(_, value)| value.trim())
        .collect();
    if hosts != [expected.host.as_str()] {
        return Err(REFUSED);
    }
    let url = Url::parse(&format!("http://{}/?{query}", expected.host)).map_err(|_| REFUSED)?;
    let one = |name: &str| {
        let mut values = url
            .query_pairs()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned());
        let first = values.next();
        if values.next().is_some() {
            return Err(REFUSED);
        }
        Ok(first)
    };
    if !one("state")?.is_some_and(|state| same(&state, &expected.state)) {
        return Err(REFUSED);
    }
    match (one("code")?, one("error")?) {
        (Some(code), None) if !code.is_empty() && code.len() <= MAX_CODE => Ok(Answer::Code(code)),
        (None, Some(error)) if error == "access_denied" => Ok(Answer::Cancelled),
        _ => Err(REFUSED),
    }
}
/// Compares in the same time wherever the two differ.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0, |differs, (a, b)| differs | (a ^ b))
            == 0
}
