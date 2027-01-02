//! The one cloud Root that the app has open, for its window. In memory only. The window names the view it was given, so what it shows of an
//! earlier one (another account, a chat that was replaced, a reload) can neither send nor choose anything.
use super::{
    root::{CloudRoot, CloudRootConsent, CloudRootMessage, CloudRootRead, CloudRootState},
    Cloud, RemoteEvent, Unsent,
};
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use serde_json::Value;

const GONE: &str = "This view of Root · Cloud has ended. Open it again.";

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
    pub unclear: Option<String>,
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
pub(super) struct Opened {
    id: String,
    root: CloudRoot,
    /// The message on its way, or without a clear answer.
    message: Option<CloudRootMessage>,
}

impl Cloud {
    pub async fn open_root_view(&self) -> Result<Option<CloudRootView>> {
        let opened = self.open_root().await?;
        let mut open = self.root_view.lock().await;
        let Some(mut root) = opened else {
            *open = None;
            return Ok(None);
        };
        // Its key is only good for the sign-in it was written in.
        let message = open
            .take()
            .and_then(|before| before.message)
            .filter(|message| root.keep_unclear(message));
        let view = CloudRootView {
            id: uuid::Uuid::new_v4().to_string(),
            status: root.status(),
            unclear: message.as_ref().map(|m| m.text().to_owned()),
        };
        *open = Some(Opened {
            id: view.id.clone(),
            root,
            message,
        });
        Ok(Some(view))
    }
    pub async fn read_root_view(&self, view: &str) -> Result<CloudRootPage> {
        let mut open = self.root_view.lock().await;
        let Some(opened) = open.as_mut().filter(|o| o.id == view) else {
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
    /// One click, one request. `again`: the message without a clear answer, under its first key.
    pub async fn send_root_view(
        &self,
        view: &str,
        text: &str,
        seen: &CloudRootConsent,
        again: bool,
    ) -> Result<(), Unsent> {
        let no = |error: anyhow::Error| Unsent::Refused {
            message: error.to_string(),
            code: None,
            details: Value::Null,
        };
        let mut open = self.root_view.lock().await;
        let opened = open
            .as_mut()
            .filter(|o| o.id == view)
            .context(GONE)
            .map_err(no)?;
        let waiting = opened.message.is_some();
        if waiting != again || opened.message.as_ref().is_some_and(|m| m.text() != text) {
            return Err(no(anyhow::anyhow!(
                "Suneiro Cloud didn't confirm your last message. Check it or send that one again first."
            )));
        }
        if !again {
            opened.message = Some(opened.root.message(text).await.map_err(no)?);
        }
        let Some(message) = opened.message.as_ref() else {
            return Err(no(anyhow::anyhow!(GONE)));
        };
        let sent = opened.root.send(message, Some(seen)).await;
        if !opened.root.waits_for(message) {
            opened.message = None;
        }
        sent.map(|_| ())
    }
    /// Whether the cloud has the message without a clear answer. False is no proof.
    pub async fn lookup_root_view(&self, view: &str) -> Result<bool> {
        let mut open = self.root_view.lock().await;
        let opened = open.as_mut().filter(|o| o.id == view).context(GONE)?;
        let message = opened.message.as_ref().context("No message is waiting")?;
        let found = opened.root.lookup(message).await?.is_some();
        if found {
            opened.message = None;
        }
        Ok(found)
    }
    pub async fn choose_root_view_model(
        &self,
        view: &str,
        model: &str,
        payer: Option<&str>,
    ) -> Result<()> {
        let mut open = self.root_view.lock().await;
        let opened = open.as_mut().filter(|o| o.id == view).context(GONE)?;
        ensure!(
            opened.message.is_none(),
            "Suneiro Cloud didn't confirm your last message. Check it first."
        );
        opened.root.choose_model(model, payer).await
    }
    /// Another account or endpoint: nothing of the old one stays, unless a request has it. That one ends with the sign-in.
    pub(super) fn drop_root_view(&self) {
        if let Ok(mut open) = self.root_view.try_lock() {
            *open = None;
        }
    }
}
