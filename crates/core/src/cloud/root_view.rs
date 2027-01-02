//! The one cloud Root that the app has open, for its window. In memory only. The window names the view it was given, so what it shows of an
//! earlier one (another account, a chat that was replaced, a reload) can neither send nor choose anything. A message has the key that the
//! window made for it, and what became of it is known here by that key, whichever view asks.
use super::{
    root::{CloudRoot, CloudRootConsent, CloudRootMessage, CloudRootRead, CloudRootState},
    Cloud, RemoteEvent, Unsent,
};
use anyhow::{bail, ensure, Context, Result};
use serde::Serialize;
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};

const GONE: &str = "This view of Root · Cloud has ended. Open it again.";
const WAITS: &str =
    "Suneiro Cloud didn't confirm your last message. Check it or send that one again first.";
const LOST: &str = "This message can't be checked any more.";

/// A chat's state as the window shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRootStatus {
    #[serde(flatten)]
    pub state: CloudRootState,
    /// What a message goes out under, or null while a part of it isn't known. The window gives it back with the message.
    pub consent: Option<CloudRootConsent>,
    /// A change of the model got no clear answer yet.
    pub model_unclear: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRootView {
    pub id: String,
    pub status: CloudRootStatus,
    /// A message from before without a clear answer. It is never sent by itself.
    pub unclear: Option<CloudRootUnclear>,
    /// How the last message ended that got a clear one.
    pub settled: Option<CloudRootSettled>,
}
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct CloudRootUnclear {
    pub operation: String,
    pub text: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CloudRootSettled {
    pub operation: String,
    /// None: the cloud has it. Else why it was not sent.
    pub refused: Option<String>,
}
/// What is known of a message.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum CloudRootLookup {
    Sent,
    Refused {
        message: String,
    },
    /// The cloud doesn't have it (yet): no proof.
    Missing,
    /// Its key went with the sign-in it was sent in. Nobody can say.
    Lost,
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CloudRootPage {
    Events {
        events: Vec<RemoteEvent>,
        more: bool,
        status: Box<CloudRootStatus>,
    },
    /// Nothing of the view counts any more.
    Ended,
}
struct Opened {
    id: String,
    root: CloudRoot,
}
#[derive(Default)]
struct Window {
    open: Option<Opened>,
    /// The message on its way, or without a clear answer. It outlives the view it was sent in.
    message: Option<CloudRootMessage>,
    settled: Option<CloudRootSettled>,
}
#[derive(Default)]
pub(super) struct RootWindow {
    /// How many times it was opened. Only the last one counts, whatever the order of the answers.
    opens: AtomicU64,
    now: tokio::sync::Mutex<Window>,
}
#[cfg(test)]
impl RootWindow {
    pub(super) async fn is_empty(&self) -> bool {
        self.now.lock().await.open.is_none()
    }
}
impl Window {
    fn view(&mut self, id: &str) -> Option<&mut Opened> {
        self.open.as_mut().filter(|o| o.id == id)
    }
    fn settle(&mut self, operation: &str, refused: Option<String>) {
        if self
            .message
            .as_ref()
            .is_some_and(|m| m.operation() == operation)
        {
            self.message = None;
        }
        self.settled = Some(CloudRootSettled {
            operation: operation.into(),
            refused,
        });
    }
}

impl Cloud {
    pub async fn open_root_view(&self) -> Result<Option<CloudRootView>> {
        let mine = self.root_window.opens.fetch_add(1, Ordering::SeqCst) + 1;
        let opened = self.open_root().await?;
        let mut now = self.root_window.now.lock().await;
        // An older answer neither replaces nor clears what a later one brought.
        ensure!(
            self.root_window.opens.load(Ordering::SeqCst) == mine,
            "Root · Cloud was opened again meanwhile"
        );
        let Some(mut root) = opened else {
            now.open = None;
            return Ok(None);
        };
        // The sign-in can have changed while this waited for its turn.
        ensure!(root.is_live().await, GONE);
        // Its key is only good for the sign-in it was written in.
        now.message = now.message.take().filter(|m| root.keep_unclear(m));
        let view = CloudRootView {
            id: uuid::Uuid::new_v4().to_string(),
            status: root.status(),
            unclear: now.message.as_ref().map(|m| CloudRootUnclear {
                operation: m.operation().into(),
                text: m.text().into(),
            }),
            settled: now.settled.clone(),
        };
        now.open = Some(Opened {
            id: view.id.clone(),
            root,
        });
        Ok(Some(view))
    }
    pub async fn read_root_view(&self, view: &str) -> Result<CloudRootPage> {
        let mut now = self.root_window.now.lock().await;
        let Some(opened) = now.view(view) else {
            return Ok(CloudRootPage::Ended);
        };
        match opened.root.read().await {
            Ok(CloudRootRead::Events { events, more }) => Ok(CloudRootPage::Events {
                events,
                more,
                status: Box::new(opened.root.status()),
            }),
            Ok(CloudRootRead::Ended) => Ok(CloudRootPage::Ended),
            Err(_) if !opened.root.is_live().await => Ok(CloudRootPage::Ended),
            Err(error) => Err(error),
        }
    }
    /// One click, one request. `again`: the message without a clear answer, under its first key. While that has none, only it goes out, and
    /// it is never called refused, whatever stopped it this time.
    pub async fn send_root_view(
        &self,
        view: &str,
        text: &str,
        seen: &CloudRootConsent,
        operation: &str,
        again: bool,
    ) -> Result<(), Unsent> {
        let mut now = self.root_window.now.lock().await;
        if let Some(settled) = now.settled.as_ref().filter(|s| s.operation == operation) {
            return match &settled.refused {
                None => Ok(()),
                Some(why) => Err(refused(why)),
            };
        }
        let waiting = now.message.as_ref().map(|m| m.operation());
        if again && waiting != Some(operation) {
            return Err(unclear(LOST.into(), operation));
        }
        let sent = now.send(view, text, seen, operation, again).await;
        let waits = now
            .message
            .as_ref()
            .is_some_and(|m| m.operation() == operation);
        match sent {
            Ok(()) => {
                now.settle(operation, None);
                Ok(())
            }
            // It may have arrived the first time: no answer of this try says otherwise.
            Err(Unsent::Refused { message, .. }) if waits => Err(unclear(message, operation)),
            Err(Unsent::Refused {
                message,
                code,
                details,
            }) => {
                now.settle(operation, Some(message.clone()));
                Err(Unsent::Refused {
                    message,
                    code,
                    details,
                })
            }
            Err(error) => Err(error),
        }
    }
    /// What became of this message. Sends nothing.
    pub async fn lookup_root_view(&self, view: &str, operation: &str) -> Result<CloudRootLookup> {
        let mut now = self.root_window.now.lock().await;
        if let Some(settled) = now.settled.as_ref().filter(|s| s.operation == operation) {
            return Ok(match settled.refused.clone() {
                None => CloudRootLookup::Sent,
                Some(message) => CloudRootLookup::Refused { message },
            });
        }
        let Window { open, message, .. } = &mut *now;
        let opened = open.as_mut().filter(|o| o.id == view).context(GONE)?;
        let Some(message) = message.as_ref().filter(|m| m.operation() == operation) else {
            return Ok(CloudRootLookup::Lost);
        };
        if opened.root.lookup(message).await?.is_none() {
            return Ok(CloudRootLookup::Missing);
        }
        now.settle(operation, None);
        Ok(CloudRootLookup::Sent)
    }
    pub async fn choose_root_view_model(
        &self,
        view: &str,
        model: &str,
        payer: Option<&str>,
    ) -> Result<()> {
        let mut now = self.root_window.now.lock().await;
        ensure!(now.message.is_none(), WAITS);
        let opened = now.view(view).context(GONE)?;
        opened.root.choose_model(model, payer).await
    }
    /// Another account or endpoint: nothing of the old one stays, unless a request has it. That one ends with the sign-in.
    pub(super) fn drop_root_view(&self) {
        // Also what is being opened right now.
        self.root_window.opens.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut now) = self.root_window.now.try_lock() {
            *now = Window::default();
        }
    }
}
impl Window {
    async fn send(
        &mut self,
        view: &str,
        text: &str,
        seen: &CloudRootConsent,
        operation: &str,
        again: bool,
    ) -> Result<(), Unsent> {
        let no = |error: anyhow::Error| refused(&error.to_string());
        let Window { open, message, .. } = self;
        let opened = open
            .as_mut()
            .filter(|o| o.id == view)
            .context(GONE)
            .map_err(no)?;
        let known = |m: &CloudRootMessage| -> Result<()> {
            if !again || m.operation() != operation || m.text() != text {
                bail!(WAITS);
            }
            Ok(())
        };
        match message.as_ref() {
            Some(waiting) => known(waiting).map_err(no)?,
            None => *message = Some(opened.root.message_as(text, operation).await.map_err(no)?),
        }
        let Some(outgoing) = message.as_ref() else {
            return Err(no(anyhow::anyhow!(GONE)));
        };
        let sent = opened.root.send(outgoing, Some(seen)).await;
        if !opened.root.waits_for(outgoing) {
            *message = None;
        }
        sent.map(|_| ())
    }
}
fn refused(message: &str) -> Unsent {
    Unsent::Refused {
        message: message.into(),
        code: None,
        details: Value::Null,
    }
}
fn unclear(message: String, operation: &str) -> Unsent {
    Unsent::Unclear {
        message,
        operation: operation.into(),
        missing: false,
        image_lost: false,
    }
}
