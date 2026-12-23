//! What Root may do without asking, and what it may read. Pure functions,
//! covered by the cases in tests/fixtures/root-policy.json.
//!
//! The model never decides this, and nothing here guesses what the user might
//! have meant. An action runs directly only when the user's latest message *is*
//! that command, from its first word to its last:
//!
//!   Start a task in <project>: <words>      (or "... to <words>")
//!   Tell | Ask | Message <chat>: <words>    (or "... to <words>")
//!   Stop <chat>
//!   Clear | Archive <chat>
//!   Answer <chat>: <answer>
//!
//! The target must fit exactly one project or chat, the rest must be one plain
//! sentence, and Root must send exactly those words. One message allows one
//! action. Everything else becomes a card the user answers in the Root chat.
//! The word lists below can only turn a direct action into a card.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Origin {
    /// The user's latest message in this turn.
    User {
        text: String,
        at: i64,
        /// It already allowed its one action.
        spent: bool,
    },
    /// Woken by notes from chats in these projects (ids).
    Notes { projects: Vec<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Allow,
    /// Ask the user in the Root chat; the reason is shown on the card.
    Confirm(String),
    Refuse(String),
}

/// Something the user can call a project or chat, and what it stands for.
#[derive(Debug, Clone)]
pub struct Name {
    pub name: String,
    pub id: String,
}

pub struct Action<'a> {
    pub tool: &'a str,
    /// Id of the project (starting) or the chat (everything else).
    pub target: &'a str,
    /// What Root would send: prompt, message or answer.
    pub text: &'a str,
    /// For answer_question: the user's words the answer is based on.
    pub quote: &'a str,
    /// For answer_question: when the chat asked.
    pub asked_at: i64,
    /// For answer_question: the chat's only open question, with a single answer.
    pub one_question: bool,
    /// It would start or continue work in Suneiro Cloud, which uses the user's plan.
    pub cloud: bool,
    /// Something the user should see first, however clear the command was.
    pub warn: Option<&'a str>,
}

const BREAK: &str = ".";
const COMMA: &str = ",";

/// Lowercase words; sentence ends and commas stay as their own tokens and
/// apostrophes disappear ("don't" -> "dont").
fn tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    for c in text.chars() {
        if c.is_alphanumeric() {
            word.extend(c.to_lowercase());
            continue;
        }
        if matches!(c, '\'' | '’') {
            continue;
        }
        if !word.is_empty() {
            out.push(std::mem::take(&mut word));
        }
        match c {
            '.' | ';' | ':' | '!' | '?' | '\n' => out.push(BREAK.into()),
            ',' => out.push(COMMA.into()),
            _ => {}
        }
    }
    if !word.is_empty() {
        out.push(word);
    }
    out
}

fn is(list: &[&str], word: &str) -> bool {
    list.contains(&word)
}

const NEGATORS: &[&str] = &[
    "not", "dont", "doesnt", "didnt", "isnt", "arent", "wont", "wouldnt", "shouldnt", "couldnt", "cant", "cannot",
    "never", "without", "no", "nothing", "nobody", "none", "avoid", "nicht", "nichts", "ohne", "kein", "keine",
    "keinen", "nie",
];
/// The user may be taking it back, or only thinking aloud.
const DOUBTS: &[&str] = &[
    "if", "unless", "until", "later", "maybe", "perhaps", "actually", "instead", "rather", "should", "would", "could",
    "might", "wait", "wenn", "falls", "vielleicht", "doch", "statt", "soll",
];
/// Answers that say nothing on their own: the user has to see the question.
const BARE: &[&str] = &[
    "yes", "no", "y", "n", "ok", "okay", "sure", "true", "false", "allow", "approve", "confirm", "accept", "continue",
    "proceed", "ja", "nein",
];

/// `text` after `prefix`, ignoring case.
fn after<'t>(text: &'t str, prefix: &str) -> Option<&'t str> {
    let mut chars = text.chars();
    for p in prefix.chars() {
        let c = chars.next()?;
        if c != p && !c.to_lowercase().eq(p.to_lowercase()) {
            return None;
        }
    }
    Some(chars.as_str())
}

/// `text` after one of these words and the space behind it.
fn word<'t>(text: &'t str, options: &[&str]) -> Option<&'t str> {
    options
        .iter()
        .find_map(|o| after(text, o).filter(|rest| rest.starts_with(char::is_whitespace)))
        .map(str::trim_start)
}

/// The words of a command: one sentence that neither negates nor hesitates.
fn plain(body: &str, question: bool) -> bool {
    let ends = |c: char| matches!(c, '.' | '!' | '?' | ';');
    let mut chars = body.trim().chars().peekable();
    while let Some(c) = chars.next() {
        let more = chars.peek();
        if matches!(c, '\n' | '\r')
            || (c == '?' && !(question && more.is_none()))
            || (ends(c) && more.is_some_and(|n| n.is_whitespace() || ends(*n)))
        {
            return false;
        }
    }
    !body.trim().is_empty() && !tokens(body).iter().any(|w| is(NEGATORS, w) || is(DOUBTS, w))
}

/// Target id and words, if the whole message is a command for this tool.
fn command<'t>(tool: &str, text: &'t str, names: &[Name]) -> Option<(String, &'t str)> {
    let rest = text.trim();
    let rest = word(rest, &["please"]).unwrap_or(rest);
    let rest = match tool {
        "start_chat" => {
            let rest = word(rest, &["start", "create", "open"])?;
            let rest = word(rest, &["a new", "another", "a"])?;
            word(word(rest, &["task", "chat"])?, &["in"])?
        }
        "message_chat" => word(rest, &["tell", "ask", "message"])?,
        "stop_chat" => word(rest, &["stop"])?,
        "clear_chats" => word(rest, &["clear", "archive"])?,
        "answer_question" => word(rest, &["answer"])?,
        _ => return None,
    };
    let rest = word(rest, &["the"]).unwrap_or(rest);
    let inner = rest.strip_prefix(['"', '“']);

    let mut found: Vec<(&str, &str)> = Vec::new();
    for n in names.iter().filter(|n| !n.name.trim().is_empty()) {
        let Some(mut tail) = after(inner.unwrap_or(rest), n.name.trim()) else { continue };
        if inner.is_some() {
            let Some(closed) = tail.strip_prefix(['"', '”']) else { continue };
            tail = closed;
        }
        tail = after(tail, " chat").or_else(|| after(tail, " project")).unwrap_or(tail);
        let colon = tail.strip_prefix(':').map(str::trim);
        let body = match tool {
            "stop_chat" | "clear_chats" => matches!(tail.trim(), "" | "." | "!").then_some(""),
            "answer_question" => colon.filter(|b| plain(b, false)),
            "message_chat" if colon.is_some() => colon.filter(|b| plain(b, true)),
            _ => colon
                .or_else(|| tail.starts_with(char::is_whitespace).then(|| word(tail.trim_start(), &["to"])).flatten())
                .filter(|b| plain(b, false)),
        };
        if let Some(body) = body {
            found.push((&n.id, body));
        }
    }
    let first = *found.first()?;
    found.iter().all(|f| *f == first).then(|| (first.0.to_string(), first.1))
}

/// The user's words, unchanged. A capital first letter and the final full stop don't matter.
fn same(a: &str, b: &str) -> bool {
    let trim = |s: &str| s.trim().trim_end_matches(['.', '!']).trim_end().to_string();
    let (a, b) = (trim(a), trim(b));
    let (mut a, mut b) = (a.chars(), b.chars());
    match (a.next(), b.next()) {
        (Some(x), Some(y)) => x.to_lowercase().eq(y.to_lowercase()) && a.as_str() == b.as_str(),
        _ => false,
    }
}

fn phrase(text: &str) -> String {
    let words: Vec<String> = tokens(text).into_iter().filter(|t| t != BREAK && t != COMMA).collect();
    format!(" {} ", words.join(" "))
}

/// Whether `quote` is something the user really wrote in the Root chat.
pub fn quoted(quote: &str, user_words: &[String]) -> bool {
    let quote = phrase(quote);
    !quote.trim().is_empty() && user_words.iter().any(|text| phrase(text).contains(&quote))
}

pub fn decide(origin: &Origin, action: &Action, names: &[Name], user_words: &[String]) -> Decision {
    let answering = action.tool == "answer_question";
    let ask = |reason: &str| Decision::Confirm(reason.into());
    if answering && !quoted(action.quote, user_words) {
        return Decision::Refuse(
            "userQuote must repeat the user's own words from this Root chat. The user has not settled this question; ask them instead.".into(),
        );
    }
    let Origin::User { text, at, spent } = origin else {
        return ask("A note from a chat led to this, not a message from you. Check that it gives away nothing from another project.");
    };
    // Neither sends text nor uses the plan.
    let silent = matches!(action.tool, "stop_chat" | "clear_chats");
    if action.cloud && !silent {
        return ask("This runs in Suneiro Cloud and uses your plan.");
    }
    if action.cloud && action.tool == "clear_chats" {
        return ask("A Suneiro Cloud task may not be restorable once it is cleared.");
    }
    if *spent {
        return ask("Your message already allowed one action. Every further one needs your OK.");
    }
    if let Some(warn) = action.warn {
        return ask(warn);
    }
    let Some((target, words)) = command(action.tool, text, names) else {
        return ask("Your last message isn't a clear command for exactly this.");
    };
    if target != action.target {
        return ask("Your last message doesn't name exactly this project or chat.");
    }
    // Agents mark an option as "EUR (Recommended)"; the user just says "EUR".
    let text = if answering { action.text.trim_end_matches("(Recommended)") } else { action.text };
    if !silent && !same(text, words) {
        return ask("Root wrote this text. It isn't word for word what you typed.");
    }
    if answering && (!action.one_question || action.asked_at >= *at) {
        return ask("This may not be the question you meant.");
    }
    if answering && tokens(text).iter().any(|w| is(BARE, w)) {
        return ask("Check the question before this answer goes out.");
    }
    Decision::Allow
}

const EXCEPT: &[&str] = &["except", "excluding", "ignore", "ignoring", "skip", "besides", "apart", "ausser", "außer"];
/// What may stand between "don't look at" and the project it is about.
const FILLER: &[&str] = &[
    "the", "in", "at", "into", "for", "from", "of", "about", "look", "looking", "read", "reading", "check", "open",
    "include", "including", "show", "me", "and", "or", "project", "projects", "chat", "chats", COMMA,
];

/// Projects Root may read for this message: those it names, else all but the ones it rules out.
pub fn scope(text: &str, projects: &[Name]) -> Vec<String> {
    let words = tokens(text);
    let mut mentions: Vec<(usize, usize, &str)> = Vec::new();
    for p in projects {
        let name = tokens(&p.name);
        if name.is_empty() {
            continue;
        }
        for start in 0..(words.len() + 1).saturating_sub(name.len()) {
            if words[start..start + name.len()] == name[..] {
                mentions.push((start, start + name.len(), &p.id));
            }
        }
    }
    // "web-shop" doesn't also mention a project called "web".
    let all = mentions.clone();
    mentions.retain(|m| !all.iter().any(|o| o.0 <= m.0 && o.1 >= m.1 && o.1 - o.0 > m.1 - m.0));
    mentions.sort();
    let mut judged: Vec<(usize, &str, bool)> = Vec::new();
    for (start, end, id) in mentions {
        let mut i = start;
        let mut out = false;
        while i > 0 {
            if let Some((_, _, before)) = judged.iter().find(|j| j.0 == i) {
                out = *before;
                break;
            }
            let w = words[i - 1].as_str();
            if !is(FILLER, w) {
                out = is(EXCEPT, w) || is(NEGATORS, w);
                break;
            }
            i -= 1;
        }
        judged.push((end, id, out));
    }
    let pick = |out: bool| -> Vec<String> { judged.iter().filter(|j| j.2 == out).map(|j| j.1.to_string()).collect() };
    let (named, excluded) = (pick(false), pick(true));
    if !named.is_empty() {
        return named;
    }
    projects.iter().map(|p| p.id.clone()).filter(|id| !excluded.contains(id)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn shared_policy_vectors() {
        let all: Value = serde_json::from_str(include_str!("../../tests/fixtures/root-policy.json")).unwrap();
        let names = |v: &Value| -> Vec<Name> {
            let pairs = v.as_array().unwrap().iter();
            pairs.map(|p| Name { name: p[0].as_str().unwrap().into(), id: p[1].as_str().unwrap().into() }).collect()
        };
        for case in all["actions"].as_array().unwrap() {
            let s = |key: &str| case[key].as_str().unwrap_or("");
            let mut words: Vec<String> = case["words"].as_array().into_iter().flatten().map(|w| w.as_str().unwrap().into()).collect();
            let origin = if case["user"].is_string() {
                words.push(s("user").into());
                Origin::User { text: s("user").into(), at: 10, spent: case["spent"] == true }
            } else {
                Origin::Notes { projects: vec!["web".into()] }
            };
            let action = Action {
                tool: s("tool"),
                target: s("target"),
                text: s("text"),
                quote: s("quote"),
                asked_at: case["askedAt"].as_i64().unwrap_or(5),
                one_question: case["oneQuestion"] != false,
                cloud: case["cloud"] == true,
                warn: case["warn"].as_str(),
            };
            let known = names(if s("tool") == "start_chat" { &all["projects"] } else { &all["chats"] });
            let got = match decide(&origin, &action, &known, &words) {
                Decision::Allow => "allow".to_string(),
                Decision::Confirm(reason) => format!("confirm: {reason}"),
                Decision::Refuse(_) => "refuse".to_string(),
            };
            assert!(got.starts_with(s("expect")) && !s("expect").is_empty(), "{}: got {got}", case);
        }
        let projects = names(&all["projects"]);
        for case in all["reads"].as_array().unwrap() {
            let mut got = scope(case["user"].as_str().unwrap(), &projects);
            got.sort();
            got.dedup();
            assert_eq!(serde_json::json!(got), case["may"], "{case}");
        }
    }
}
