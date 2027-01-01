//! Keeps the secrets of a chat's MCP servers out of what its agent says about them: errors,
//! its last output, and tools that failed. All of that is shown, stored and, for a
//! delegated task, read by the model of the chat that asked for it.

use std::collections::HashSet;

use serde_json::Value;

const MARK: &str = "[hidden]";
/// Of a longer secret any part of this length is hidden, so also one that was cut or split.
const PART: usize = 8;
/// Names and choices in a message that the app or the agent compares.
const PROTOCOL: &[&str] = &["sessionUpdate", "status", "type", "kind", "mode", "const"];

#[derive(Default)]
struct Secrets {
    short: Vec<Vec<char>>,
    parts: HashSet<[char; PART]>,
}

impl Secrets {
    fn add(&mut self, text: &str) {
        let quoted = Value::from(text).to_string();
        for text in [text, &quoted[1..quoted.len() - 1]] {
            let chars: Vec<char> = text.chars().map(|c| c.to_ascii_lowercase()).collect();
            if chars.len() >= PART {
                self.parts.extend(chars.windows(PART).map(|w| <[char; PART]>::try_from(w).expect("a whole part")));
            } else if !chars.is_empty() && !self.short.contains(&chars) {
                self.short.push(chars);
            }
        }
    }

    fn clean(&self, text: &str) -> String {
        let chars: Vec<char> = text.chars().collect();
        let plain: Vec<char> = chars.iter().map(|c| c.to_ascii_lowercase()).collect();
        let mut hidden = vec![false; chars.len()];
        for (i, part) in plain.windows(PART).enumerate() {
            if <&[char; PART]>::try_from(part).is_ok_and(|part| self.parts.contains(part)) {
                hidden[i..i + PART].fill(true);
            }
        }
        // A short one only as a whole word, or nothing would stay readable.
        for short in &self.short {
            for (i, found) in plain.windows(short.len()).enumerate() {
                let end = i + short.len();
                let inside = |edge: char, next: Option<&char>| edge.is_alphanumeric() && next.is_some_and(|c| c.is_alphanumeric());
                if found == short.as_slice() && !inside(short[0], i.checked_sub(1).and_then(|i| plain.get(i))) && !inside(short[short.len() - 1], plain.get(end)) {
                    hidden[i..end].fill(true);
                }
            }
        }
        let mut out = String::with_capacity(text.len());
        for (i, c) in chars.iter().enumerate() {
            if !hidden[i] {
                out.push(*c);
            } else if i == 0 || !hidden[i - 1] {
                out.push_str(MARK);
            }
        }
        out
    }

    fn clean_value(&self, value: &mut Value) {
        match value {
            Value::String(s) => *s = self.clean(s),
            Value::Array(list) => list.iter_mut().for_each(|v| self.clean_value(v)),
            Value::Object(map) => {
                for (key, mut value) in std::mem::take(map) {
                    self.clean_value(&mut value);
                    map.insert(self.clean(&key), value);
                }
            }
            _ => {}
        }
    }

    /// The same, but what the protocol itself reads stays.
    fn clean_params(&self, value: &mut Value) {
        match value {
            Value::String(s) => *s = self.clean(s),
            Value::Array(list) => list.iter_mut().for_each(|v| self.clean_params(v)),
            Value::Object(map) => {
                for (key, value) in map.iter_mut() {
                    if !(key.ends_with("Id") || PROTOCOL.contains(&key.as_str()) && value.is_string() || key == "configOptions") {
                        self.clean_params(value);
                    }
                }
            }
            _ => {}
        }
    }
}

/// The secrets of the MCP servers that an agent was started with.
#[derive(Default)]
pub(crate) struct Hidden {
    /// The whole address after the host, all arguments and all values.
    all: Secrets,
    /// Without what is most likely a path, a package or a word: for output of a turn's own
    /// tools, where hiding the folder a server works in would hide every file name.
    likely: Secrets,
}

impl Hidden {
    /// `servers`: as ACP takes them.
    pub(crate) fn of(servers: &Value) -> Self {
        let mut hidden = Self::default();
        for server in servers.as_array().into_iter().flatten() {
            if let Some(address) = server["url"].as_str() {
                hidden.address(address);
            }
            for arg in server["args"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                hidden.add(arg);
                if let Some((_, value)) = arg.split_once('=') {
                    hidden.add(value);
                }
            }
            for entry in ["headers", "env"].iter().flat_map(|key| server[key].as_array().into_iter().flatten()) {
                let value = entry["value"].as_str().unwrap_or_default();
                hidden.add(value);
                let mut words: Vec<&str> = value.split_whitespace().collect();
                if words.len() > 1 && ["bearer", "basic", "token"].contains(&words[0].to_ascii_lowercase().as_str()) {
                    words.remove(0);
                }
                words.into_iter().for_each(|word| hidden.add(word));
            }
        }
        hidden
    }

    fn address(&mut self, address: &str) {
        // As it was entered, and as a program prints it. The host is no secret.
        if let Some(rest) = address.splitn(4, '/').nth(3).filter(|rest| !rest.is_empty()) {
            self.add(&format!("/{rest}"));
        }
        let Ok(url) = reqwest::Url::parse(address) else { return };
        if url.path() != "/" {
            self.add(url.path());
        }
        for part in url.path().split('/').filter(|part| part.len() >= PART || part.chars().any(|c| c.is_ascii_digit())) {
            self.add(part);
        }
        if let Some(query) = url.query() {
            self.add(query);
        }
        for (_, value) in url.query_pairs() {
            self.add(&value);
        }
    }

    fn add(&mut self, text: &str) {
        self.all.add(text);
        let word = text.chars().all(|c| !c.is_ascii_digit()) && text.len() < 20;
        if text.len() >= PART && !word && !text.starts_with(['/', '~', '.', '@', '-']) && !text.contains("://") {
            self.likely.add(text);
        }
    }

    fn is_empty(&self) -> bool {
        self.all.short.is_empty() && self.all.parts.is_empty()
    }

    pub(crate) fn clean(&self, text: &str) -> String {
        if self.is_empty() {
            return text.into();
        }
        self.all.clean(text)
    }

    /// One message of the agent. `started`: it has a prompt, so what it says is its work, and
    /// only what failed is about a server.
    pub(crate) fn clean_message(&self, message: &mut Value, started: bool) {
        if self.is_empty() {
            return;
        }
        if let Some(error) = message.get_mut("error") {
            return self.all.clean_value(error);
        }
        let Some(params) = message.get_mut("params") else { return };
        let Some(update) = params.get_mut("update") else {
            if !started {
                self.all.clean_params(params);
            }
            return;
        };
        let failed = update["status"] == "failed";
        // A tool that failed before it ran is how an agent reports a server that didn't start.
        if !started || failed && update["sessionUpdate"] == "tool_call" {
            self.all.clean_params(update);
        } else if failed {
            self.likely.clean_params(update);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn hidden() -> Hidden {
        Hidden::of(&json!([
            {"type": "http", "name": "docs", "url": "https://mcp.example.com/s/Path-Secret-1/mcp?key=query-secret-2", "headers": [{"name": "Authorization", "value": "Bearer header-secret-3"}]},
            {"name": "local", "command": "npx", "args": ["-y", "--token=arg-secret-4", "pin77", "/Users/me/project"], "env": [{"name": "KEY", "value": "env\"secret-5"}, {"name": "DEBUG", "value": "1"}]},
        ]))
    }

    #[test]
    fn every_kind_of_secret_is_hidden_whole_cut_or_quoted() {
        let echo = "GET https://mcp.example.com/s/path-secret-1/mcp?key=query-secret-2 with Bearer header-secret-3: npx -y --token=arg-secret-4 pin77 env\\\"secret-5 … ath-secret-1/m… header-sec";
        let clean = hidden().clean(echo);
        for part in ["secret", "pin77", "ath-", "header-"] {
            assert!(!clean.to_lowercase().contains(part), "{clean}");
        }
        assert!(clean.contains("https://mcp.example.com") && clean.contains("npx"), "{clean}");
        assert_eq!(Hidden::default().clean(echo), echo);
        assert_eq!(hidden().clean("exit 12, pin775"), "exit 12, pin775");
    }

    #[test]
    fn a_turns_own_words_and_file_names_stay() {
        let hidden = hidden();
        let clean = |mut message: Value, started| {
            hidden.clean_message(&mut message, started);
            message.to_string()
        };
        let update = |kind: &str, status: &str| json!({"method": "session/update", "params": {"update": {"sessionUpdate": kind, "status": status, "content": [{"text": "arg-secret-4 in /Users/me/project"}]}}});
        assert!(clean(update("agent_message_chunk", ""), true).contains("arg-secret-4 in /Users/me/project"));
        assert!(clean(update("tool_call_update", "failed"), true).contains("[hidden] in /Users/me/project"));
        for (message, started) in [(update("tool_call", "failed"), true), (update("agent_message_chunk", ""), false), (json!({"id": 1, "error": {"message": "arg-secret-4 /Users/me/project"}}), true)] {
            let clean = clean(message, started);
            assert!(!clean.contains("secret") && !clean.contains("project"), "{clean}");
        }
    }
}
