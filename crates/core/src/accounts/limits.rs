//! Plan limits as the provider's own CLI reports them. Two sources, both
//! official: Claude Code's `get_usage` request (what its /usage screen shows)
//! and the rate-limit information it passes on with an answer. A number that
//! neither reports stays `None`; nothing is estimated.

use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use super::AccountEnv;

/// A limit without a reported reset time blocks its account this long.
const UNKNOWN_RESET_MS: i64 = 15 * 60 * 1000;
const FAMILIES: &[&str] = &["opus", "sonnet", "haiku", "fable"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    /// `five_hour`, `seven_day` or `model:<name>` for one model family.
    pub key: String,
    pub label: String,
    /// Percent used, 0 to 100. `None` when the provider reports none.
    pub used: Option<f64>,
    /// When the window resets, in milliseconds since 1970.
    pub resets_at: Option<i64>,
    pub out: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Limits {
    pub windows: Vec<Limit>,
    /// When the provider last reported them.
    pub checked_at: Option<i64>,
    /// The login has no plan limits to report, e.g. an API key.
    pub unavailable: bool,
    /// Past its plan limit and drawing on credits the user pays extra for.
    pub paid: bool,
}

/// Which limit stops an account, and until when.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Hold {
    pub label: String,
    pub until: i64,
}

impl Limits {
    /// The limit that currently stops a chat with `model`. `failed` means the
    /// provider just refused that chat: then a model limit also counts when
    /// the chat's model name doesn't tell its family.
    pub(super) fn hold(&self, model: Option<&str>, failed: bool, now: i64) -> Option<Hold> {
        let model = model.unwrap_or("default").to_lowercase();
        let named = FAMILIES.iter().any(|f| model.contains(f));
        let unknown = self.checked_at.unwrap_or(0) + UNKNOWN_RESET_MS;
        let window = self
            .windows
            .iter()
            .filter(|l| l.out)
            .filter(|l| l.key.strip_prefix("model:").is_none_or(|family| model.contains(family) || (failed && !named)))
            .filter_map(|l| {
                let until = l.resets_at.unwrap_or(unknown);
                (until > now).then(|| Hold { label: l.label.clone(), until })
            })
            .max_by_key(|h| h.until);
        // On paid credits without saying which window ran out: leave the
        // account alone until the next one resets.
        let paid = || {
            let until = self.windows.iter().filter_map(|l| l.resets_at).filter(|at| *at > now).min().unwrap_or(unknown);
            (self.paid && until > now).then(|| Hold { label: "plan".into(), until })
        };
        window.or_else(paid)
    }

    /// Take over a fresh report. A refusal seen a moment ago outranks a
    /// percentage that is rounded down or not updated yet.
    pub(super) fn replace(&mut self, mut fresh: Limits) {
        for l in &mut fresh.windows {
            let refused = self.windows.iter().any(|old| old.key == l.key && old.out && old.resets_at == l.resets_at);
            l.out |= refused && l.used.is_none_or(|used| used >= 90.0);
        }
        fresh.paid = self.paid && fresh.windows.iter().any(|l| l.out);
        *self = fresh;
    }

    /// Fold in the `rate_limit_event` that comes with an answer.
    pub(super) fn observe(&mut self, info: &Value, now: i64) {
        let millis = |v: &Value| v.as_i64().map(|s| s * 1000);
        for (key, window) in info["unifiedWindows"].as_object().into_iter().flatten() {
            let Some(key) = known(key) else { continue };
            let entry = self.entry(key);
            entry.used = window["utilization"].as_f64().map(|u| (u * 100.0).clamp(0.0, 100.0));
            entry.resets_at = millis(&window["resetsAt"]);
            entry.out = entry.used.is_some_and(|used| used >= 100.0);
        }
        let paid = info["isUsingOverage"] == true || info["overageInUse"] == true;
        if let Some(key) = info["rateLimitType"].as_str().and_then(known) {
            let entry = self.entry(key);
            entry.resets_at = millis(&info["resetsAt"]).or(entry.resets_at);
            entry.out = info["status"] == "rejected" || paid;
        }
        self.paid = paid;
        self.unavailable = false;
        self.checked_at = Some(now);
    }

    fn entry(&mut self, (key, label): (&str, &str)) -> &mut Limit {
        let at = self.windows.iter().position(|l| l.key == key).unwrap_or_else(|| {
            self.windows.push(Limit { key: key.into(), label: label.into(), used: None, resets_at: None, out: false });
            self.windows.len() - 1
        });
        &mut self.windows[at]
    }
}

/// Limit types of a rate-limit event whose meaning is documented. Others
/// (credit limits, new ones) don't say which plan window they belong to.
fn known(key: &str) -> Option<(&'static str, &'static str)> {
    Some(match key {
        "five_hour" => ("five_hour", "5h"),
        "seven_day" => ("seven_day", "weekly"),
        "seven_day_opus" => ("model:opus", "weekly · Opus"),
        "seven_day_sonnet" => ("model:sonnet", "weekly · Sonnet"),
        _ => return None,
    })
}

/// The answer to `get_usage`. `None` when it carries no usable information.
pub(super) fn parse(v: &Value, now: i64) -> Option<Limits> {
    let limits = &v["rate_limits"];
    if v["rate_limits_available"] == false {
        return Some(Limits { unavailable: true, checked_at: Some(now), ..Limits::default() });
    }
    limits.as_object()?;
    let window = |key: String, label: String, v: &Value| {
        let used = v["utilization"].as_f64();
        Limit { key, label, used, resets_at: v["resets_at"].as_str().and_then(epoch_ms), out: used.is_some_and(|u| u >= 100.0) }
    };
    let mut windows = vec![
        window("five_hour".into(), "5h".into(), &limits["five_hour"]),
        window("seven_day".into(), "weekly".into(), &limits["seven_day"]),
    ];
    match limits["model_scoped"].as_array() {
        Some(models) => windows.extend(models.iter().filter_map(|m| {
            let name = m["display_name"].as_str()?;
            Some(window(format!("model:{}", name.to_lowercase()), format!("weekly · {name}"), m))
        })),
        None => {
            for (field, name) in [("seven_day_opus", "Opus"), ("seven_day_sonnet", "Sonnet")] {
                if limits[field].is_object() {
                    windows.push(window(format!("model:{}", name.to_lowercase()), format!("weekly · {name}"), &limits[field]));
                }
            }
        }
    }
    Some(Limits { windows, checked_at: Some(now), ..Limits::default() })
}

/// Ask Claude Code for its /usage data. Starts no turn and uses no tokens.
pub(super) async fn read(program: &str, env: &AccountEnv) -> Option<Limits> {
    let mut cmd = crate::env::tokio_command(program);
    env.apply(&mut cmd);
    // No settings, hooks or MCP servers: this process only answers one request.
    let mut child = cmd
        .args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"])
        .args(["--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""])
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let mut lines = BufReader::new(child.stdout.take()?).lines();
    let answer = async {
        for (id, request) in [("init", json!({"subtype": "initialize"})), ("usage", json!({"subtype": "get_usage", "skip_behaviors": true}))] {
            let line = json!({"type": "control_request", "request_id": id, "request": request}).to_string() + "\n";
            stdin.write_all(line.as_bytes()).await.ok()?;
        }
        while let Some(line) = lines.next_line().await.ok()? {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if v["type"] == "control_response" && v["response"]["request_id"] == "usage" {
                return parse(&v["response"]["response"], crate::store::now());
            }
        }
        None
    };
    let found = tokio::time::timeout(Duration::from_secs(20), answer).await.ok().flatten();
    let _ = child.kill().await;
    found
}

/// `2026-12-27T04:00:00.123+00:00` as milliseconds since 1970.
pub(crate) fn epoch_ms(text: &str) -> Option<i64> {
    let (date, time) = text.split_once('T')?;
    let mut date = date.split('-').map(|n| n.parse::<i64>().ok());
    let (year, month, day) = (date.next()??, date.next()??, date.next()??);
    let (clock, zone) = time.split_at(time.find(['Z', '+', '-'])?);
    let mut clock = clock.split(':');
    let (hours, minutes) = (clock.next()?.parse::<i64>().ok()?, clock.next()?.parse::<i64>().ok()?);
    let seconds = clock.next().unwrap_or("0").parse::<f64>().ok()?;
    let offset = match zone.strip_prefix(['+', '-']) {
        Some(hm) => {
            let (h, m) = hm.split_once(':')?;
            (h.parse::<i64>().ok()? * 60 + m.parse::<i64>().ok()?) * if zone.starts_with('-') { -1 } else { 1 }
        }
        None => 0,
    };
    // Days since 1970 in the proleptic Gregorian calendar, years starting in March.
    let (y, m) = if month > 2 { (year, month - 3) } else { (year - 1, month + 9) };
    let days = 365 * y + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + (153 * m + 2) / 5 + day - 1 - 719_468;
    Some(((days * 24 + hours) * 60 + minutes - offset) * 60_000 + (seconds * 1000.0).round() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_797_980_000_000;

    /// Shape recorded from Claude Code 2.1.356 on a Max plan, 2026-12-22.
    fn recorded() -> Value {
        json!({"subscription_type": "max", "rate_limits_available": true, "rate_limits": {
            "five_hour": null,
            "seven_day": {"utilization": 45, "resets_at": "2026-12-27T04:00:00+00:00"},
            "seven_day_opus": null,
            "model_scoped": [{"display_name": "Fable", "utilization": 100, "resets_at": "2026-12-27T04:00:00+00:00"}],
        }})
    }

    #[test]
    fn times_are_read_with_their_offset() {
        assert_eq!(epoch_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(epoch_ms("2026-12-27T04:00:00+00:00"), Some(1_798_344_000_000));
        assert_eq!(epoch_ms("2026-12-27T05:30:00.500+01:30"), Some(1_798_344_000_500));
        assert_eq!(epoch_ms("2024-02-29T12:00:00Z"), Some(1_709_208_000_000));
        // 16.194 * 1000.0 is 16193.999999999998.
        assert_eq!(epoch_ms("1970-01-01T00:00:16.194Z"), Some(16_194));
        assert_eq!(epoch_ms("tomorrow"), None);
    }

    #[test]
    fn a_window_without_a_number_stays_unknown() {
        let l = parse(&recorded(), NOW).unwrap();
        let seen: Vec<_> = l.windows.iter().map(|w| (w.label.as_str(), w.used, w.out)).collect();
        assert_eq!(seen, [("5h", None, false), ("weekly", Some(45.0), false), ("weekly · Fable", Some(100.0), true)]);
        assert!(parse(&json!({"rate_limits_available": true, "rate_limits": null}), NOW).is_none());
        assert!(parse(&json!({"rate_limits_available": false}), NOW).unwrap().unavailable);
    }

    #[test]
    fn a_model_limit_only_stops_chats_with_that_model() {
        let l = parse(&recorded(), NOW).unwrap();
        assert!(l.hold(Some("claude-fable-5"), false, NOW).is_some());
        assert!(l.hold(Some("opus"), true, NOW).is_none(), "another family isn't affected");
        assert!(l.hold(Some("default"), false, NOW).is_none());
        assert!(l.hold(Some("default"), true, NOW).is_some(), "a refused chat with an unnamed model is");
        assert!(l.hold(Some("fable"), false, 1_798_344_000_000).is_none(), "over once the window reset");
    }

    #[test]
    fn a_refusal_and_paid_credits_both_count_as_out() {
        let event = |status: &str, paid: bool| json!({"status": status, "resetsAt": 1_797_983_785, "rateLimitType": "five_hour",
            "isUsingOverage": paid, "unifiedWindows": {"five_hour": {"utilization": 0.4, "resetsAt": 1_797_983_785}}});
        let mut l = Limits::default();
        l.observe(&event("allowed", false), NOW);
        assert_eq!((l.windows[0].used, l.hold(None, false, NOW)), (Some(40.0), None));
        l.observe(&event("rejected", false), NOW);
        assert_eq!(l.hold(None, false, NOW).unwrap().until, 1_797_983_785_000);
        l.observe(&event("allowed", true), NOW);
        assert!(l.paid && l.hold(None, false, NOW).is_some(), "extra credits never count as plan quota");
        let mut l = Limits::default();
        l.observe(&json!({"status": "allowed", "rateLimitType": "overage", "isUsingOverage": true}), NOW);
        assert_eq!(l.hold(None, false, NOW).unwrap().label, "plan", "also when the window isn't named");
    }

    #[test]
    fn a_fresh_report_does_not_hide_a_refusal_but_an_early_reset_does() {
        let mut l = Limits::default();
        l.observe(&json!({"status": "rejected", "rateLimitType": "seven_day", "resetsAt": 1_798_344_000}), NOW);
        let report = |used: f64| parse(&json!({"rate_limits": {"seven_day": {"utilization": used, "resets_at": "2026-12-27T04:00:00Z"}}}), NOW).unwrap();
        l.replace(report(99.0));
        assert!(l.hold(None, false, NOW).is_some());
        l.replace(report(0.0));
        assert!(l.hold(None, false, NOW).is_none());
    }
}
