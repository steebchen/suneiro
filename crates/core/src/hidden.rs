//! Keeps the secrets of a chat's MCP servers out of what its agent sends and prints. All of
//! that is shown, stored and, for a delegated task, read by the model of the chat that
//! asked for it. What is a secret follows from where the user entered it, and never from
//! when the agent says it: a warning about a server can come at any time.

use std::collections::HashSet;
use std::path::Path;

use serde_json::Value;

const MARK: &str = "[hidden]";
/// Of a longer secret any part of this length is hidden, so also one that was cut or split.
const PART: usize = 8;
/// Names and choices in a message that the app or the agent compares.
const PROTOCOL: &[&str] = &["sessionUpdate", "status", "type", "kind", "mode", "const", "enum", "configOptions"];
#[derive(Default)]
struct Secrets {
    short: Vec<Vec<char>>,
    parts: HashSet<[char; PART]>,
}

fn lower(text: &str) -> Vec<char> {
    text.chars().map(|c| c.to_ascii_lowercase()).collect()
}

/// Where a word stands by itself in a text.
fn words<'a>(text: &'a [char], word: &'a [char]) -> impl Iterator<Item = usize> + 'a {
    let inside = |edge: char, next: Option<&char>| edge.is_alphanumeric() && next.is_some_and(|c| c.is_alphanumeric());
    text.windows(word.len().max(1)).enumerate().filter_map(move |(i, found)| {
        let free = found == word && !inside(word[0], i.checked_sub(1).and_then(|i| text.get(i))) && !inside(word[word.len() - 1], text.get(i + word.len()));
        free.then_some(i)
    })
}

impl Secrets {
    fn add(&mut self, text: &str) {
        let quoted = Value::from(text).to_string();
        for text in [text, &quoted[1..quoted.len() - 1]] {
            let chars = lower(text);
            if chars.len() >= PART {
                self.parts.extend(chars.windows(PART).map(|w| <[char; PART]>::try_from(w).expect("a whole part")));
            } else if !chars.is_empty() && !self.short.contains(&chars) {
                self.short.push(chars);
            }
        }
    }

    fn mark(&self, text: &[char], hidden: &mut [bool]) {
        if !self.parts.is_empty() {
            for (i, part) in text.windows(PART).enumerate() {
                if <&[char; PART]>::try_from(part).is_ok_and(|part| self.parts.contains(part)) {
                    hidden[i..i + PART].fill(true);
                }
            }
        }
        // A short one only as a whole word, or nothing would stay readable.
        for short in &self.short {
            for i in words(text, short) {
                hidden[i..i + short.len()].fill(true);
            }
        }
    }
}

/// One server of the chat.
#[derive(Default)]
struct Server {
    /// Everything that the user's entry holds besides them.
    all: Secrets,
    /// Of these, what is hidden in every message.
    always: Secrets,
}

impl Server {
    fn of(server: &Value) -> Self {
        let mut known = Self::default();

        if let Some(address) = server["url"].as_str() {
            known.address(address);
        }
        let mut args = server["args"].as_array().into_iter().flatten().filter_map(Value::as_str).peekable();
        while let Some(arg) = args.next() {
            if arg.starts_with("--") && !arg.contains('=') {
                if let Some(value) = args.next_if(|next| !next.starts_with('-')) {
                    known.all.add(arg);
                    known.setting(arg, value);
                    continue;
                }
            }
            known.arg(arg);
        }
        for field in ["headers", "env"] {
            for entry in server[field].as_array().into_iter().flatten() {
                if let Some(value) = entry["value"].as_str() {
                    known.setting(entry["name"].as_str().unwrap_or_default(), value);
                }
            }
        }
        known
    }

    // ACP doesn't distinguish assistant prose from a warning in the same kind of chunk.
    // In prose mask whole configured literals only, never substrings inferred from their shape.
    fn literal(&mut self, text: &str) {
        self.all.add(text);
        if !text.is_empty() {
            let quoted = Value::from(text).to_string();
            for form in [text, &quoted[1..quoted.len() - 1]] {
                let word = lower(form);
                if !self.always.short.contains(&word) { self.always.short.push(word); }
            }
        }
    }

    fn setting(&mut self, name: &str, value: &str) {
        let key = name.trim_start_matches('-').replace('_', "-").to_ascii_lowercase();
        let ordinary = match key.strip_prefix("x-").unwrap_or(&key) {
            "suneiro-mcp-role" => matches!(value, "root" | "chat"),
            "node-env" => matches!(value, "development" | "production" | "test"),
            "retries" | "retry-count" => value.parse::<u32>().is_ok(),
            _ => false,
        };
        let directory = name.starts_with("--") && matches!(key.as_str(), "directory" | "dir" | "cwd") && Path::new(value).is_absolute() && Path::new(value).is_dir();
        if ordinary || directory {
            self.all.add(value);
        } else {
            // Some adapters print only the credential, without its authentication scheme.
            let secret = value.trim().split_once(char::is_whitespace).filter(|(scheme, token)| {
                !token.trim().is_empty() && ["bearer", "basic", "token"].iter().any(|s| scheme.eq_ignore_ascii_case(s))
            }).map_or(value, |(_, token)| token.trim());
            self.literal(secret);
        }
    }

    fn arg(&mut self, arg: &str) {
        let flag = arg.starts_with('-');
        match arg.split_once('=') {
            Some((name, value)) if flag => {
                self.setting(name, value);
                // Not only the value, in case the first "=" belongs to a secret.
                self.all.add(name);
            }
            _ if flag => {
                self.all.add(arg);
            }
            _ if Path::new(arg).is_absolute() && Path::new(arg).exists() => self.all.add(arg),
            _ => self.literal(arg),
        }
    }

    fn address(&mut self, address: &str) {
        let Ok(url) = reqwest::Url::parse(address) else { return self.literal(address) };

        // The host is shown on the page; all after it is not, whatever comes first.
        let after = address.split_once("://").and_then(|(_, rest)| rest.find(['/', '?', '#']).map(|i| &rest[i..])).unwrap_or_default();
        for part in [after, url.path(), url.query().unwrap_or_default(), url.fragment().unwrap_or_default()] {
            if part.len() > 1 {
                self.literal(part);
            }
        }
        for part in url.path().split('/').filter(|part| part.len() >= PART || part.chars().any(|c| c.is_ascii_digit())) {
            self.literal(part);
            self.literal(&decoded(part));
        }
        for (_, value) in url.query_pairs() {
            self.literal(&value);
        }
        if let Some(fragment) = url.fragment() {
            self.literal(fragment);
            self.literal(&decoded(fragment));
        }
    }


}

/// Without percent signs, as a program can print a part of an address.
fn decoded(part: &str) -> String {
    let url = reqwest::Url::parse(&format!("http://x/?{}", part.replace('&', "%26").replace('=', "%3D").replace('+', "%2B"))).ok();
    url.and_then(|url| url.query_pairs().next().map(|(text, _)| text.into_owned())).unwrap_or_default()
}

/// The secrets of the MCP servers that an agent was started with.
#[derive(Default)]
pub(crate) struct Hidden {
    servers: Vec<Server>,
}

impl Hidden {
    /// `servers`: as ACP takes them.
    pub(crate) fn of(servers: &Value) -> Self {
        Self { servers: servers.as_array().into_iter().flatten().map(Server::of).collect() }
    }

    /// For what is a diagnosis as a whole: an error, or the agent's last output.
    pub(crate) fn clean(&self, text: &str) -> String {
        hide(text, &self.servers.iter().map(|s| &s.all).collect::<Vec<_>>())
    }

    /// Use the full diagnostic filter for errors and failures, and whole private literals
    /// for untyped content. IDs and server names are not evidence of a diagnostic.
    pub(crate) fn clean_message(&self, message: &mut Value) {
        if self.servers.is_empty() {
            return;
        }
        let all: Vec<&Secrets> = self.servers.iter().map(|s| &s.all).collect();
        if let Some(error) = message.get_mut("error") {
            return clean_value(error, &all);
        }
        let Some(params) = message.get_mut("params") else { return };
        if params["update"]["status"] == "failed" {
            for field in ["rawInput", "rawOutput", "content"] {
                if let Some(value) = params["update"].get_mut(field) { clean_value(value, &all); }
            }
            return clean_params(params, &all);
        }
        let some: Vec<_> = self.servers.iter().map(|s| &s.always).collect();
        clean_params(params, &some);
    }
}

fn hide(text: &str, secrets: &[&Secrets]) -> String {
    let plain = lower(text);
    let mut hidden = vec![false; plain.len()];
    for secrets in secrets {
        secrets.mark(&plain, &mut hidden);
    }
    if !hidden.contains(&true) {
        return text.into();
    }
    let mut out = String::with_capacity(text.len());
    for (i, c) in text.chars().enumerate() {
        if !hidden[i] {
            out.push(c);
        } else if i == 0 || !hidden[i - 1] {
            out.push_str(MARK);
        }
    }
    out
}

fn clean_value(value: &mut Value, secrets: &[&Secrets]) {
    match value {
        Value::String(s) => *s = hide(s, secrets),
        Value::Array(list) => list.iter_mut().for_each(|v| clean_value(v, secrets)),
        Value::Object(map) => {
            for (key, mut value) in std::mem::take(map) {
                clean_value(&mut value, secrets);
                map.insert(hide(&key, secrets), value);
            }
        }
        _ => {}
    }
}

/// The same, but what the protocol itself reads stays.
fn clean_params(value: &mut Value, secrets: &[&Secrets]) {
    match value {
        Value::String(s) => *s = hide(s, secrets),
        Value::Array(list) => list.iter_mut().for_each(|v| clean_params(v, secrets)),
        Value::Object(map) => {
            for (key, value) in map.iter_mut() {
                let compared = key.ends_with("Id") || PROTOCOL.contains(&key.as_str()) && (!value.is_object() || key == "configOptions");
                if !compared {
                    clean_params(value, secrets);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn hidden() -> Hidden {
        Hidden::of(&json!([
            {"type": "http", "name": "docs", "url": "https://mcp.example.com/s/Path-Secret-1/mcp?key=query-secret-2", "headers": [{"name": "Authorization", "value": "Bearer header-secret-3"}, {"name": "X-Pin", "value": "ab1"}]},
            {"type": "http", "name": "notes", "url": "https://notes.example.com#private-token", "headers": []},
            {"name": "files", "command": "npx", "args": ["-y", "--token=arg-secret-4", "pin77", std::env::temp_dir()], "env": [{"name": "TOKEN", "value": "examplekey"}, {"name": "QUOTED", "value": "env\"secret-5"}, {"name": "NODE_ENV", "value": "production"}, {"name": "RETRIES", "value": "3"}]},
        ]))
    }

    fn update(kind: &str, status: &str, text: &str) -> Value {
        json!({"method": "session/update", "params": {"sessionId": "s", "update": {"sessionUpdate": kind, "status": status, "content": [{"type": "text", "text": text}]}}})
    }
    fn said(mut message: Value) -> String {
        hidden().clean_message(&mut message);
        message.pointer("/params/update/content/0/text").unwrap_or(&message).to_string()
    }

    #[test]
    fn every_kind_of_secret_is_hidden_whole_cut_or_quoted() {
        let echo = "GET https://mcp.example.com/s/path-secret-1/mcp?key=query-secret-2 and https://notes.example.com#private-token with Bearer header-secret-3: npx -y --token=arg-secret-4 pin77 TOKEN=examplekey ab1 env\\\"secret-5 … ath-secret-1/m… header-sec";
        let clean = hidden().clean(echo);
        for part in ["secret", "pin77", "ath-", "header-", "private", "examplekey", "ab1"] {
            assert!(!clean.to_lowercase().contains(part), "{clean}");
        }
        assert!(clean.contains("https://mcp.example.com") && clean.contains("npx"), "{clean}");
        assert_eq!(Hidden::default().clean(echo), echo);
        assert_eq!(hidden().clean("exit 12, pin775"), "exit 12, pin775");
    }

    #[test]
    fn a_warning_about_a_server_is_cleaned_whenever_and_however_it_comes() {
        for secret in ["Path-Secret-1", "query-secret-2", "header-secret-3", "private-token", "arg-secret-4", "examplekey"] {
            for (kind, status) in [("agent_message_chunk", ""), ("agent_thought_chunk", ""), ("tool_call", "pending"), ("tool_call_update", "completed"), ("tool_call_update", "failed")] {
                let clean = said(update(kind, status, &format!("could not start: {secret}")));
                assert_eq!(clean, "\"could not start: [hidden]\"", "{kind} {status}");
            }
        }
        // Whole configured literals are hidden even in a message with no server name.
        for text in ["docs refused ab1", "x-pin: ab1", "npx for files: pin77"] {
            assert!(said(update("agent_message_chunk", "", text)).contains("[hidden]"), "{text}");
        }
        assert_eq!(said(update("tool_call_update", "failed", "ab1 and pin77")), "\"[hidden] and [hidden]\"");
        let error = said(json!({"id": 1, "error": {"message": "https://notes.example.com#private-token", "data": {"examplekey": 1}}}));
        assert!(!error.contains("private") && !error.contains("examplekey"), "{error}");
    }

    #[test]
    fn settings_share_one_policy_and_proxy_warnings_need_no_scheme() {
        let hidden = Hidden::of(&json!([{"name":"files", "args":["--retries=3", "--retry-count", "4"], "headers":[{"name":"X-Retries","value":"5"},{"name":"Proxy-Authorization","value":"Bearer abcdef"}], "env":[{"name":"NODE_ENV","value":"production"}]}]));
        for (text, expected) in [("rejected abcdef", "rejected [hidden]"), ("Deployed 3 files to production in 4 of 5 attempts", "Deployed 3 files to production in 4 of 5 attempts")] {
            let mut msg = update("agent_message_chunk", "", text);
            hidden.clean_message(&mut msg);
            assert_eq!(msg.pointer("/params/update/content/0/text").unwrap(), expected);
        }
    }

    #[test]
    fn directory_flags_keep_existing_paths_in_prose_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_str().unwrap();
        for args in [json!(["--directory",path]),json!([format!("--directory={path}")])] {
            let hidden = Hidden::of(&json!([{"args":args}]));
            let text = format!("See {path}/notes.md");
            let mut msg = update("agent_message_chunk", "", &text);
            hidden.clean_message(&mut msg);
            assert_eq!(msg.pointer("/params/update/content/0/text").unwrap(), &text);
            assert!(!hidden.clean(&text).contains(path));
        }
    }

    #[test]
    fn a_normal_chat_stays_as_it_is() {
        let folder = std::env::temp_dir();
        let text = format!("Bearer mode is on. Deployed 3 files to production, see https://example.com/path and {}/notes.md.", folder.display());
        for kind in ["agent_message_chunk", "tool_call"] {
            assert_eq!(said(update(kind, "", &text)), Value::from(text.as_str()).to_string());
        }
        // Ids and choices are compared, so they are never changed.
        let question = json!({"id": 7, "method": "session/request_permission", "params": {"toolCall": {"toolCallId": "examplekey", "kind": "other"}, "options": [{"optionId": "examplekey", "name": "Allow", "kind": "allow_once"}]}});
        let mut same = question.clone();
        hidden().clean_message(&mut same);
        assert_eq!(same, question);
    }
}
