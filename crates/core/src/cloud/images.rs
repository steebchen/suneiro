//! Explicit, bounded image transfer. Local attachment paths never leave desktop.
use super::{cache::Link, http, Cloud};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Method;
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use tokio::io::AsyncReadExt;

const MAX_IMAGES: usize = 8;
const MAX_BYTES: usize = 1024 * 1024;
impl Cloud {
    pub(crate) fn configure_attachments(&self, dir: PathBuf) -> Result<()> {
        ensure!(
            dir.is_absolute(),
            "Cloud attachment directory must be an absolute trusted app directory"
        );
        *self.attachment_dir.lock() = Some(dir);
        Ok(())
    }
    async fn selected_images(&self, paths: &[String]) -> Result<Vec<Value>> {
        ensure!(
            paths.len() <= MAX_IMAGES,
            "Cloud accepts at most eight explicit images per message"
        );
        let dir = self
            .attachment_dir
            .lock()
            .clone()
            .context("Cloud attachment storage was not initialized")?;
        let root = tokio::fs::canonicalize(dir)
            .await
            .context("App attachment directory is unavailable")?;
        let mut total = 0usize;
        let mut images = Vec::new();
        for path in paths {
            let canonical = tokio::fs::canonicalize(path)
                .await
                .context("Selected attachment is unavailable")?;
            ensure!(
                canonical.starts_with(&root),
                "Only explicitly imported app attachments can be sent to cloud"
            );
            let mime = crate::attachments::mime_type(
                canonical.to_str().context("Attachment path is not UTF-8")?,
            );
            ensure!(
                matches!(
                    mime,
                    "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                ),
                "Unsupported cloud image format"
            );
            let mut options = std::fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NOFOLLOW);
            }
            let file = options
                .open(&canonical)
                .context("Selected attachment could not be opened safely")?;
            ensure!(
                file.metadata()?.is_file()
                    && file.metadata()?.len() <= MAX_BYTES.saturating_sub(total) as u64,
                "Cloud images exceed the one MiB combined limit"
            );
            let file = tokio::fs::File::from_std(file);
            let mut bytes = Vec::new();
            file.take((MAX_BYTES - total + 1) as u64)
                .read_to_end(&mut bytes)
                .await?;
            total = total
                .checked_add(bytes.len())
                .context("Cloud attachment size overflow")?;
            ensure!(
                total <= MAX_BYTES,
                "Cloud images exceed the one MiB combined limit"
            );
            ensure!(
                image_magic(mime, &bytes),
                "Selected image data does not match its declared image format"
            );
            let name = canonical
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|n| n.len() <= 200 && !n.chars().any(char::is_control))
                .context("Invalid cloud image name")?;
            images.push(json!({"name":name,"mimeType":mime,"data":STANDARD.encode(bytes)}));
        }
        Ok(images)
    }
    pub(super) async fn prepare_images(
        &self,
        link: &Link,
        caps: &Value,
        agent: &Value,
        paths: &[String],
    ) -> Result<Vec<Value>> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        ensure!(
            caps["features"]["imageUploads"] == true,
            "Cloud image upload is not advertised; local attachments were not sent"
        );
        if let Some(task) = link.task_id.as_deref() {
            let snapshot = self
                .read(
                    &format!("/v1/tasks/{}", http::segment(task)),
                    Some(&link.fingerprint),
                )
                .await?;
            ensure!(
                snapshot["task"]["id"] == task
                    && snapshot["task"]["runtimeCapabilities"]["images"] == true,
                "This cloud session did not advertise actual image input; no attachments were sent"
            );
        } else {
            ensure!(
                agent["images"] == true,
                "This cloud agent has not verified initial image input; no attachments were sent"
            );
        }
        self.selected_images(paths).await
    }
    /// The stored request of a message with its images' bytes, which only the app's folder has.
    pub(super) async fn restore_images(&self, mut request: Value) -> Result<Value> {
        let Some(stored) = request["attachments"].as_array().cloned() else {
            return Ok(request);
        };
        let dir = self.attachment_dir.lock().clone().unwrap_or_default();
        let paths: Vec<String> = stored
            .iter()
            .filter_map(|image| image["name"].as_str())
            .map(|name| dir.join(name).to_string_lossy().into_owned())
            .collect();
        let images = self.selected_images(&paths).await?;
        request["attachments"] = json!(images);
        ensure!(
            durable_prompt(&request)?["attachments"] == json!(stored),
            "An image of this message has changed since it was sent; nothing was sent"
        );
        Ok(request)
    }
    /// Those images of a stored request that the app's folder still has as they were sent.
    pub(super) async fn intact_images(&self, request: &Value) -> Vec<String> {
        let dir = self.attachment_dir.lock().clone().unwrap_or_default();
        let mut intact = Vec::new();
        for image in request["attachments"].as_array().into_iter().flatten() {
            let Some(name) = image["name"].as_str() else {
                continue;
            };
            let path = dir.join(name).to_string_lossy().into_owned();
            let now = self.selected_images(std::slice::from_ref(&path)).await;
            if now.is_ok_and(|now| durable_image(&now[0]).is_ok_and(|now| now == *image)) {
                intact.push(path);
            }
        }
        intact
    }
    pub(super) async fn upload_images(&self, link: &Link, images: &[Value]) -> Result<Vec<String>> {
        let task = link
            .task_id
            .as_deref()
            .context("Cloud image upload needs a task")?;
        let mut ids = Vec::new();
        for image in images {
            let metadata = durable_image(image)?;
            let operation =
                self.store
                    .cloud_command(&link.workspace_id, "attachment", &metadata)?;
            let response = http::request(
                &self.client,
                &self.auth,
                Method::POST,
                &format!("/v1/tasks/{}/attachments", http::segment(task)),
                Some(image),
                Some(&operation),
                Some(&link.fingerprint),
            )
            .await;
            match response {
                Ok(value) => {
                    let attachment = &value["attachment"];
                    ensure!(
                        attachment["sha256"] == metadata["sha256"]
                            && attachment["size"] == metadata["size"]
                            && attachment["mimeType"] == metadata["mimeType"],
                        "Cloud attachment acknowledgement does not match selected bytes"
                    );
                    let id = attachment["id"]
                        .as_str()
                        .context("Cloud image acknowledgement omitted attachment ID")?;
                    uuid::Uuid::parse_str(id)?;
                    self.store
                        .cloud_command_result(&operation, Some(&value), false)?;
                    ids.push(id.into());
                }
                Err(error) => {
                    self.store.cloud_command_result(
                        &operation,
                        None,
                        super::definite_rejection(&error),
                    )?;
                    return Err(error.context("Cloud image acknowledgement is unconfirmed; no prompt was submitted or replayed"));
                }
            }
        }
        Ok(ids)
    }
    pub async fn attachment_data(&self, location: &str) -> Result<String> {
        let url = reqwest::Url::parse(location).context("Invalid cloud attachment reference")?;
        ensure!(
            url.scheme() == "phantom-attachment"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "Invalid cloud attachment reference"
        );
        let session = url.host_str().context("Cloud attachment omitted session")?;
        let id = url
            .path()
            .strip_prefix('/')
            .filter(|s| !s.contains('/'))
            .context("Cloud attachment omitted ID")?;
        uuid::Uuid::parse_str(id)?;
        let link = self.session_link(session)?;
        let task = link
            .task_id
            .as_deref()
            .context("Cloud task has not started")?;
        let metadata: Option<(String, String, u64)> = {
            let conn = self.store.conn.lock();
            conn.query_row("SELECT json_extract(a.value,'$.sha256'),json_extract(a.value,'$.mimeType'),json_extract(a.value,'$.size') FROM cloud_events e JOIN cloud_links l ON l.workspace_id=e.workspace_id JOIN json_each(e.raw,'$.payload.attachments') a WHERE l.session_id=?1 AND json_extract(a.value,'$.id')=?2 ORDER BY e.seq LIMIT 1",[session,id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?
        };
        let (hash, mime, size) = metadata
            .context("Cloud image is not in this conversation's committed attachment manifest")?;
        ensure!(
            size <= MAX_BYTES as u64,
            "Cloud image exceeds safe size limit"
        );
        let response = http::response(
            &self.client,
            &self.auth,
            Method::GET,
            &format!(
                "/v1/tasks/{}/attachments/{}",
                http::segment(task),
                http::segment(id)
            ),
            None,
            None,
            Some(&link.fingerprint),
        )
        .await?;
        ensure!(
            response
                .headers()
                .get("x-attachment-sha256")
                .and_then(|s| s.to_str().ok())
                == Some(hash.as_str())
                && response
                    .headers()
                    .get("content-type")
                    .and_then(|s| s.to_str().ok())
                    == Some(mime.as_str()),
            "Cloud image response metadata mismatch"
        );
        let bytes = http::read_bytes(response).await?;
        ensure!(
            bytes.len() as u64 == size && sha256(&bytes) == hash && image_magic(&mime, &bytes),
            "Cloud image content failed manifest verification"
        );
        Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
    }
}
pub(super) fn durable_prompt(request: &Value) -> Result<Value> {
    let mut durable = request.clone();
    if let Some(images) = request["attachments"].as_array() {
        durable["attachments"] = Value::Array(
            images
                .iter()
                .map(durable_image)
                .collect::<Result<Vec<_>>>()?,
        );
    }
    Ok(durable)
}
fn durable_image(image: &Value) -> Result<Value> {
    let bytes = STANDARD.decode(
        image["data"]
            .as_str()
            .context("Cloud image omitted bytes")?,
    )?;
    Ok(
        json!({"name":image["name"],"mimeType":image["mimeType"],"size":bytes.len(),"sha256":sha256(&bytes)}),
    )
}
pub(super) fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn image_magic(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}
