//! The account's Root chat in Suneiro Cloud (`/v1/root`; rules: `docs/ROOT-CLOUD.md`), for the app to show beside the Root of this Mac.
//! The two never meet: `CloudRoot` has the connection and the login, and neither the store nor the emitter. So it can't read, send, change
//! or keep a local chat, and none of its ids is a session's. Every request goes to a fixed path of the signed-in account, and only when asked.
use super::{
    auth::Auth, cache::RemoteEvent, http, http::Refusal, root_view::CloudRootStatus, Cloud, Unsent,
};
use anyhow::{bail, ensure, Context, Result};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

const PATH: &str = "/v1/root";
const MAX_PROMPT_BYTES: usize = 32_768;
/// Begins the turns that the cloud makes of its tasks' notes. It refuses a user's message with it.
const NOTES: &str = "[Notes from chats]";
const OTHER: &str = "other";
const CHANGED: &str = "Root's model, who pays for it or Always allow isn't what you saw. Nothing was sent. Check it, then send again.";
const SIGNED_OUT: &str = "The cloud account changed. Open Root · Cloud again.";
const REOPEN: &str = "Root's chat in Suneiro Cloud was replaced or switched off. Open it again.";
const PAYER_CHANGED: &str =
    "Who pays for this model has changed. Check it before you choose it or send a message.";
const MODEL_UNCONFIRMED: &str =
    "Suneiro Cloud didn't confirm Root's model. Check which one Root has, then try again.";

/// A model Root can have, as the cloud last said. Never from the task catalog or this Mac's settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRootModel {
    pub id: String,
    pub name: String,
    /// Who pays if it isn't included: `claude_plan`, `anthropic_key`, or `other` for one this app doesn't know.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payer: Option<&'static str>,
    /// It needs a connection first and can't be chosen.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub connect: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRootModels {
    pub models: Vec<CloudRootModel>,
    /// The chat's model. It may be missing in `models`.
    pub selected: String,
    /// Root can answer with it.
    pub offered: bool,
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRootState {
    /// The cloud's id of this chat. Never a session of this app.
    pub chat_id: String,
    pub running: bool,
    /// None: this cloud has no choice of models for Root.
    pub models: Option<CloudRootModels>,
    /// Root sends messages to the user's tasks without asking (`task.alwaysAllow.messages`). None: the cloud didn't say.
    pub always_allow: Option<bool>,
    /// Open cards, to show. Nothing here answers them.
    pub pending_requests: Vec<Value>,
}
/// What a message goes out under: who answers it, who pays, and what Root may do with it unasked. The user has seen exactly this.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRootConsent {
    pub model: String,
    /// None: it is included in Suneiro Cloud.
    pub payer: Option<String>,
    pub always_allow: bool,
}
impl CloudRootState {
    /// None where a part of it is unknown: then no message goes out.
    fn consent(&self) -> Option<CloudRootConsent> {
        let models = self.models.as_ref().filter(|m| m.offered)?;
        let chosen = models.models.iter().find(|m| m.id == models.selected)?;
        if chosen.payer == Some(OTHER) {
            return None;
        }
        Some(CloudRootConsent {
            model: chosen.id.clone(),
            payer: chosen.payer.map(str::to_owned),
            always_allow: self.always_allow?,
        })
    }
}
/// What one read brought. `Ended`: the chat was deleted, or Root is off. Open it again to see which; nothing of it goes on here.
pub enum CloudRootRead {
    /// In order, each once. `more`: read again.
    Events {
        events: Vec<RemoteEvent>,
        more: bool,
    },
    Ended,
}
/// The sign-in that something belongs to: another account, another endpoint and a new login are another one.
#[derive(Clone, PartialEq, Eq)]
struct Owner {
    fingerprint: String,
    generation: u64,
}
/// What the user wrote, with its key: sent again after an unclear answer, the cloud knows it. New words are a new one.
pub struct CloudRootMessage {
    owner: Owner,
    operation: String,
    text: String,
}
/// The cloud took the message. `elsewhere`: in another chat with Root than the one that is open, which ends this one.
#[derive(Debug, PartialEq, Eq)]
pub struct CloudRootSent {
    pub command_id: String,
    pub elsewhere: bool,
}

/// One chat with Root in the cloud, for one sign-in. It keeps its place in the events, not the events. Each call takes it whole, so a send
/// never overtakes a change of the model.
pub struct CloudRoot {
    client: reqwest::Client,
    auth: Arc<Auth>,
    owner: Owner,
    /// The cloud lets this account choose Root's model (`features.rootModels`).
    choice: bool,
    state: CloudRootState,
    cursor: u64,
    ended: bool,
    /// The message without a clear answer, by its key.
    unclear: Option<String>,
    /// A change of the model without a clear answer: no message goes out until the cloud says what it has.
    model_unclear: bool,
}

impl Cloud {
    /// None: nobody is signed in, or this account has no Root in the cloud. The Root of this Mac never takes its place.
    pub async fn open_root(&self) -> Result<Option<CloudRoot>> {
        let Some((fingerprint, generation)) = self.auth.owner().await else {
            return Ok(None);
        };
        let owner = Owner {
            fingerprint,
            generation,
        };
        let (client, auth) = (self.client.clone(), self.auth.clone());
        let capabilities = get(&client, &auth, &owner, "/v1/capabilities").await?;
        if capabilities["features"]["root"] != true {
            return Ok(None);
        }
        let snapshot = match get(&client, &auth, &owner, PATH).await {
            Err(error) if is_off(&error) => return Ok(None),
            answer => answer?,
        };
        let choice = capabilities["features"]["rootModels"] == true;
        let state = read_state(&snapshot, choice)?;
        Ok(Some(CloudRoot {
            client,
            auth,
            owner,
            choice,
            state,
            cursor: 0,
            ended: false,
            unclear: None,
            model_unclear: false,
        }))
    }
}

impl CloudRootMessage {
    pub(super) fn text(&self) -> &str {
        &self.text
    }
    pub(super) fn operation(&self) -> &str {
        &self.operation
    }
}
impl CloudRoot {
    pub fn state(&self) -> &CloudRootState {
        &self.state
    }
    pub(super) fn status(&self) -> CloudRootStatus {
        CloudRootStatus {
            state: self.state.clone(),
            consent: self.state.consent().filter(|_| !self.model_unclear),
            model_unclear: self.model_unclear,
        }
    }
    pub(super) async fn is_live(&self) -> bool {
        self.live().await.is_ok()
    }
    /// Takes over a message that got no clear answer before this chat was opened. Not one of another sign-in.
    pub(super) fn keep_unclear(&mut self, message: &CloudRootMessage) -> bool {
        let same = message.owner == self.owner;
        if same {
            self.unclear = Some(message.operation.clone());
        }
        same
    }
    pub(super) fn waits_for(&self, message: &CloudRootMessage) -> bool {
        self.unclear.as_ref() == Some(&message.operation)
    }
    async fn live(&self) -> Result<()> {
        still(&self.auth, &self.owner).await?;
        ensure!(!self.ended, REOPEN);
        Ok(())
    }
    async fn get(&self, path: &str) -> Result<Value> {
        get(&self.client, &self.auth, &self.owner, path).await
    }
    /// Its answer, also a no, counts only once `still` says that the same account is there.
    async fn write(&self, method: Method, path: &str, body: &Value, key: &str) -> Result<Value> {
        http::request(
            &self.client,
            &self.auth,
            method,
            path,
            Some(body),
            Some(key),
            Some(&self.owner.fingerprint),
        )
        .await
        .map_err(explain)
    }

    /// The events after the last ones read, one page, and with the last page the state. What fails leaves the place as it was.
    pub async fn read(&mut self) -> Result<CloudRootRead> {
        self.live().await?;
        let page = match self
            .get(&format!("{PATH}/events?after={}", self.cursor))
            .await
        {
            Err(error) if is_off(&error) || has_code(&error, "resync_required") => {
                return Ok(self.end());
            }
            answer => answer?,
        };
        let events: Vec<RemoteEvent> =
            serde_json::from_value(page["events"].clone()).context("Invalid cloud event page")?;
        let mut more = page["hasMore"]
            .as_bool()
            .context("Cloud event page omitted hasMore")?;
        let last = page["lastSeq"]
            .as_u64()
            .context("Cloud event page omitted lastSeq")?;
        if events
            .iter()
            .any(|e| e.task_id != self.state.chat_id && is_uuid(&e.task_id))
        {
            return Ok(self.end());
        }
        let mut cursor = self.cursor;
        for event in &events {
            ensure!(
                event.is_of(&self.state.chat_id),
                "Invalid Suneiro Cloud event envelope"
            );
            ensure!(
                event.seq == cursor + 1,
                "Cloud event gap: expected {}, received {}",
                cursor + 1,
                event.seq
            );
            cursor = event.seq;
        }
        ensure!(
            last >= cursor,
            "Cloud server returned an invalid highwater cursor"
        );
        ensure!(
            !more || cursor > self.cursor,
            "Cloud replay made no progress"
        );
        if !more {
            // A new chat can have just as many events: only this says whose they are.
            let snapshot = match self.get(PATH).await {
                Err(error) if is_off(&error) => return Ok(self.end()),
                answer => answer?,
            };
            let state = read_state(&snapshot, self.choice)?;
            if state.chat_id != self.state.chat_id {
                return Ok(self.end());
            }
            let last = snapshot["lastSeq"]
                .as_u64()
                .context("Cloud snapshot omitted lastSeq")?;
            ensure!(
                last >= cursor,
                "Cloud server returned an invalid highwater cursor"
            );
            more = last > cursor;
            self.take(state);
        }
        self.cursor = cursor;
        Ok(CloudRootRead::Events { events, more })
    }
    /// What the cloud says of this chat now. Without its model that stays as unclear as it was.
    fn take(&mut self, state: CloudRootState) {
        if state
            .models
            .as_ref()
            .is_some_and(|m| !m.selected.is_empty())
        {
            self.model_unclear = false;
        }
        self.state = state;
    }
    /// Right before a write: what was there when this chat was opened may be gone since, also where the routes still answer.
    async fn still_offered(&mut self) -> Result<()> {
        let capabilities = self.get("/v1/capabilities").await?;
        if capabilities["features"]["root"] != true {
            self.ended = true;
            bail!(REOPEN);
        }
        self.choice = capabilities["features"]["rootModels"] == true;
        if !self.choice {
            self.state.models = None;
        }
        Ok(())
    }
    fn end(&mut self) -> CloudRootRead {
        self.ended = true;
        CloudRootRead::Ended
    }

    /// The user's words, checked. Nothing is sent.
    pub async fn message(&self, text: &str) -> Result<CloudRootMessage> {
        self.message_as(text, &uuid::Uuid::new_v4().to_string())
            .await
    }
    /// With a key that the window made, so that it can tell the message's answers from those of any other one.
    pub(super) async fn message_as(&self, text: &str, operation: &str) -> Result<CloudRootMessage> {
        self.live().await?;
        ensure!(is_uuid(operation), "Invalid message key; nothing was sent");
        ensure!(!text.trim().is_empty(), "Write a message first");
        ensure!(
            text.len() <= MAX_PROMPT_BYTES,
            "This message is too long. Shorten it, then send it."
        );
        ensure!(
            !text.trim_start().starts_with(NOTES),
            "A message to Root can't begin with \"{NOTES}\""
        );
        Ok(CloudRootMessage {
            owner: self.owner.clone(),
            operation: operation.into(),
            text: text.into(),
        })
    }
    /// One request, for one click. After `Unclear` only the same message goes out again, until its answer is known.
    /// `seen`: what the user had before them. The cloud is asked once more right before, and with anything else nothing goes out.
    pub async fn send(
        &mut self,
        message: &CloudRootMessage,
        seen: Option<&CloudRootConsent>,
    ) -> Result<CloudRootSent, Unsent> {
        let no = |error: anyhow::Error| refused(&error);
        self.owns(message).await.map_err(no)?;
        if self
            .unclear
            .as_ref()
            .is_some_and(|key| *key != message.operation)
        {
            return Err(no(anyhow::anyhow!(
                "Suneiro Cloud didn't confirm your last message. Check it or send that one again first."
            )));
        }
        if self.model_unclear {
            return Err(no(anyhow::anyhow!(MODEL_UNCONFIRMED)));
        }
        // What fails until here never left the app. The login can be renewed meanwhile, or end.
        self.auth.token().await.map_err(no)?;
        self.live().await.map_err(no)?;
        self.still_offered().await.map_err(no)?;
        let now = match self.get(PATH).await {
            Ok(answer) => read_state(&answer, self.choice).map_err(no)?,
            Err(error) => {
                self.ended |= is_off(&error);
                return Err(refused(&error));
            }
        };
        if now.chat_id != self.state.chat_id {
            self.ended = true;
            return Err(no(anyhow::anyhow!(REOPEN)));
        }
        self.take(now);
        let consent = self.state.consent();
        if consent.is_none() || consent.as_ref() != seen {
            return Err(Unsent::Refused {
                message: CHANGED.into(),
                code: Some("root_consent_changed".into()),
                details: Value::Null,
            });
        }
        self.unclear = Some(message.operation.clone());
        let answer = self
            .write(
                Method::POST,
                &format!("{PATH}/messages"),
                &json!({"prompt": message.text}),
                &message.operation,
            )
            .await;
        let unclear = |message_: String| Unsent::Unclear {
            message: message_,
            operation: message.operation.clone(),
            missing: false,
            image_lost: false,
        };
        // Another sign-in: this answer, also a no, is not for what is shown now.
        still(&self.auth, &self.owner)
            .await
            .map_err(|error| unclear(error.to_string()))?;
        let accepted = match answer {
            Ok(answer) => answer,
            Err(error) if is_refused(&error) => {
                self.unclear = None;
                if is_off(&error) {
                    self.ended = true;
                }
                if let (true, Some(models)) = (
                    has_code(&error, "root_model_not_offered"),
                    self.state.models.as_mut(),
                ) {
                    models.offered = false;
                }
                return Err(refused(&error));
            }
            Err(error) => return Err(unclear(error.to_string())),
        };
        let (command_id, chat) =
            accepted_by(&accepted).map_err(|error| unclear(error.to_string()))?;
        self.unclear = None;
        let elsewhere = chat != self.state.chat_id;
        self.ended |= elsewhere;
        Ok(CloudRootSent {
            command_id,
            elsewhere,
        })
    }
    /// The command that the cloud made of this message, and nothing else: which chat has it, the next `read` says. None is no proof: the
    /// request can still be on its way.
    pub async fn lookup(&mut self, message: &CloudRootMessage) -> Result<Option<String>> {
        self.owns(message).await?;
        let found = match self
            .get(&format!(
                "/v1/operations/{}",
                http::segment(&message.operation)
            ))
            .await
        {
            Err(error) if http::has_status(&error, 404) => return Ok(None),
            answer => answer?,
        };
        let command = command_of(&found["result"])?;
        if self.unclear.as_ref() == Some(&message.operation) {
            self.unclear = None;
        }
        Ok(Some(command))
    }
    async fn owns(&self, message: &CloudRootMessage) -> Result<()> {
        self.live().await?;
        ensure!(message.owner == self.owner, SIGNED_OUT);
        Ok(())
    }

    /// Root answers with this model from the next message on. Only one of the cloud's own list, chosen by the user with who pays (`seen`).
    pub async fn choose_model(&mut self, model: &str, seen: Option<&str>) -> Result<()> {
        self.live().await?;
        let payer = self
            .state
            .models
            .as_ref()
            .and_then(|known| known.models.iter().find(|m| m.id == model && !m.connect))
            .context("Root can't use this model in Suneiro Cloud. Choose one of its list.")?
            .payer;
        ensure!(payer == seen, PAYER_CHANGED);
        self.auth.token().await?;
        self.live().await?;
        self.still_offered().await?;
        ensure!(
            self.choice,
            "Suneiro Cloud doesn't offer a choice of Root's model any more. Nothing was changed."
        );
        // An earlier change without a clear answer: a no to this one says nothing about it.
        let held = std::mem::replace(&mut self.model_unclear, true);
        let answer = self
            .write(
                Method::PATCH,
                PATH,
                &json!({"model": model}),
                &uuid::Uuid::new_v4().to_string(),
            )
            .await;
        still(&self.auth, &self.owner).await?;
        let state = match answer {
            Err(error) if is_refused(&error) => {
                self.model_unclear = held;
                self.ended |= is_off(&error);
                return Err(error);
            }
            answer => answer.and_then(|answer| read_state(&answer, self.choice)),
        };
        // No clear answer: the change is not sent again, and what the cloud has now says how it went.
        let state = match state {
            Ok(state) => state,
            Err(_) => {
                let now = self.get(PATH).await;
                still(&self.auth, &self.owner).await?;
                now.and_then(|answer| read_state(&answer, self.choice))
                    .ok()
                    .context(MODEL_UNCONFIRMED)?
            }
        };
        if state.chat_id != self.state.chat_id {
            self.ended = true;
            bail!(REOPEN);
        }
        self.take(state);
        ensure!(!self.model_unclear, MODEL_UNCONFIRMED);
        let now = self
            .state
            .models
            .as_ref()
            .filter(|now| now.selected == model && now.offered);
        let paid = now
            .and_then(|now| now.models.iter().find(|m| m.id == model))
            .map(|m| m.payer);
        // The user chose it with who pays. Messages wait until the app has read, and can show, who does now.
        self.model_unclear = paid.is_some_and(|now| now != payer);
        ensure!(!self.model_unclear, PAYER_CHANGED);
        ensure!(
            paid.is_some(),
            "Root's model wasn't changed. Check which one Root has, then try again."
        );
        Ok(())
    }
}

/// The same account at the same endpoint, and no sign-in began or ended since.
async fn still(auth: &Auth, owner: &Owner) -> Result<()> {
    ensure!(
        auth.owner().await.is_some_and(|(fingerprint, generation)| {
            fingerprint == owner.fingerprint && generation == owner.generation
        }),
        SIGNED_OUT
    );
    Ok(())
}
/// An answer counts only for the sign-in that asked.
async fn get(client: &reqwest::Client, auth: &Auth, owner: &Owner, path: &str) -> Result<Value> {
    let answer = http::request(
        client,
        auth,
        Method::GET,
        path,
        None,
        None,
        Some(&owner.fingerprint),
    )
    .await;
    still(auth, owner).await?;
    answer.map_err(explain)
}
fn is_uuid(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok()
}
fn has_code(error: &anyhow::Error, code: &str) -> bool {
    http::refusal(error).is_some_and(|r| r.code == code)
}
/// Root is off for this account. Whatever else is missing has a code of its own.
fn is_off(error: &anyhow::Error) -> bool {
    http::refusal(error).is_some_and(|r| r.status == 404 && r.code == "not_found")
}
/// A clear no, before the cloud kept anything; `isRefusal` in `phantomTransport.ts`. Anything else may have arrived.
fn is_refused(error: &anyhow::Error) -> bool {
    http::refusal(error).is_some_and(|r| match r.code.as_str() {
        "operation_uncertain" | "idempotency_conflict" => false,
        "root_unavailable" | "root_history_full" => true,
        "storage_pressure" if r.status == 507 => true,
        _ => (400..500).contains(&r.status) && r.status != 408,
    })
}
fn refused(error: &anyhow::Error) -> Unsent {
    let (code, details) = http::refusal(error).map_or((None, Value::Null), |r| {
        (Some(r.code.clone()), r.details.clone())
    });
    Unsent::Refused {
        message: error.to_string(),
        code,
        details,
    }
}
/// The app's own words for what only Root's routes say; `errorText.ts`. The cloud's text is never shown.
fn explain(error: anyhow::Error) -> anyhow::Error {
    let Some(refusal) = http::refusal(&error) else {
        return error;
    };
    let words = match refusal.code.as_str() {
        "root_busy" => "Root is still working on something. Try again in a moment.",
        "root_history_full" => "Root's chat in Suneiro Cloud is full.",
        "root_model_not_offered" => {
            "Root's model is no longer offered in Suneiro Cloud. Choose another one."
        }
        "root_unavailable" => "Root isn't available right now. Try again later.",
        "root_identity_required" => {
            "Root in Suneiro Cloud needs you to sign in. An API key can't use it."
        }
        "chat_archive_unavailable" => "Root's chat can't be read right now. Try again in a moment.",
        "execution_not_enabled" => "Suneiro Cloud isn't open for this account yet.",
        "storage_pressure" => "Suneiro Cloud can't store new messages right now. Try again later.",
        "root_limit_reached" => match refusal.details["scope"].as_str() {
            Some("account") => {
                "You've reached today's limit for Root. It starts again at midnight UTC."
            }
            Some("deployment") => "Root has reached today's limit for all of Suneiro Cloud. It starts again at midnight UTC.",
            _ => "Today's limit for Root is reached. It starts again at midnight UTC.",
        },
        _ => return error,
    };
    Refusal {
        code: refusal.code.clone(),
        status: refusal.status,
        details: refusal.details.clone(),
        message: format!(
            "{words} (Suneiro Cloud {}, HTTP {})",
            refusal.code, refusal.status
        ),
    }
    .into()
}
/// The chat of an answer. An ordinary task is none.
fn root_id(task: &Value) -> Result<String> {
    task["id"]
        .as_str()
        .filter(|id| task["kind"] == "root" && is_uuid(id))
        .map(str::to_owned)
        .context("Invalid Root chat in Suneiro Cloud's answer")
}
fn command_of(answer: &Value) -> Result<String> {
    answer["commandId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .context("Suneiro Cloud's answer to the message omitted its command")
}
fn accepted_by(answer: &Value) -> Result<(String, String)> {
    Ok((command_of(answer)?, root_id(&answer["task"])?))
}
fn read_state(answer: &Value, choice: bool) -> Result<CloudRootState> {
    let task = &answer["task"];
    Ok(CloudRootState {
        chat_id: root_id(task)?,
        running: match task["status"].as_str() {
            Some("running") => true,
            Some("idle") => false,
            _ => bail!("Invalid Root status in Suneiro Cloud's answer"),
        },
        models: choice.then(|| read_models(answer)).flatten(),
        always_allow: task["alwaysAllow"]["messages"].as_bool(),
        pending_requests: answer["pendingRequests"]
            .as_array()
            .context("Cloud snapshot omitted pendingRequests")?
            .clone(),
    })
}
fn read_models(answer: &Value) -> Option<CloudRootModels> {
    let models: Vec<_> = answer["models"]
        .as_array()?
        .iter()
        .filter_map(|model| {
            let id = model["id"].as_str().filter(|id| !id.is_empty())?;
            let connect = model["connect"] == true;
            Some(CloudRootModel {
                id: id.into(),
                name: name_of(model).unwrap_or_else(|| id.into()),
                payer: if connect { None } else { payer_of(model) },
                connect,
            })
        })
        .collect();
    let selected = answer["task"]["agent"]["model"].as_str().unwrap_or("");
    Some(CloudRootModels {
        offered: answer["modelOffered"] != false
            && models.iter().any(|m| {
                // The chat names its payer, too: with another one in the list, somebody else would pay now.
                m.id == selected && !m.connect && m.payer == payer_of(&answer["task"]["agent"])
            }),
        selected: selected.into(),
        models,
    })
}
fn payer_of(model: &Value) -> Option<&'static str> {
    match &model["payer"] {
        Value::Null => None,
        Value::String(payer) if payer == "claude_plan" => Some("claude_plan"),
        Value::String(payer) if payer == "anthropic_key" => Some("anthropic_key"),
        _ => Some(OTHER),
    }
}
/// One short line without control or direction signs; `modelName` in `phantomEvents.ts`.
fn name_of(model: &Value) -> Option<String> {
    let name = model["name"]
        .as_str()?
        .split(|c: char| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let name: String = name.chars().take(80).collect();
    (!name.is_empty()).then_some(name)
}
