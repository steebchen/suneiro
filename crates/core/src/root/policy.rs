//! What Root may do without asking. Pure functions, covered by the cases in
//! tests/fixtures/root-policy.json.
//!
//! The model never decides this. An action runs directly only when the user's
//! own message in this turn asks for that kind of action and names its target.
//! Everything else becomes a card the user answers in the Root chat, so text
//! from a chat can at most make Root *ask*.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Origin {
    /// The user's message that started (or was added to) this turn.
    User(String),
    /// Woken by notes from these chats.
    Notes(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Allow,
    /// Ask the user in the Root chat; the reason is shown on the card.
    Confirm(String),
    Refuse(String),
}

pub struct Action<'a> {
    pub tool: &'a str,
    pub project: &'a str,
    /// Title of the target chat; empty when starting one.
    pub chat: &'a str,
    /// What Root would send, if anything.
    pub text: &'a str,
    /// For answer_question: the user's words the answer is based on.
    pub quote: &'a str,
    /// For answer_question: every value it would send.
    pub answers: &'a [String],
    pub only_project: bool,
    /// The target chat sent one of the notes that woke this turn.
    pub from_note_chat: bool,
    /// It would start in Suneiro Cloud, which uses the user's plan.
    pub cloud: bool,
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

const NEGATORS: &[&str] = &[
    "not", "dont", "doesnt", "wont", "shouldnt", "cant", "cannot", "never", "without", "no",
    "avoid", "nicht", "ohne", "kein", "keine", "keinen", "nie",
];
const SKIPPED: &[&str] = &[
    "or", "and", "nor", "oder", "und", "any", "the", "a", "an", "to", "it", "ever", "yet",
];

/// Consequences outside the chat's own checkout.
fn category(words: &[String], i: usize) -> Option<&'static str> {
    let w = words[i].as_str();
    let starts = |stems: &[&str]| stems.iter().any(|s| w.starts_with(s));
    let next = |n: usize| words.get(i + n).map(String::as_str).unwrap_or("");
    if ["push", "pushes", "pushed", "pushing", "pushe", "pushen"].contains(&w) {
        return Some("push");
    }
    if starts(&["merg"]) {
        return Some("merge");
    }
    if starts(&["deploy", "releas", "publish", "veröffentlich"])
        || ["ship", "ships", "shipped", "rollout"].contains(&w)
        || (w == "roll" && next(1) == "out")
        || (w == "go" && next(1) == "live")
    {
        return Some("deploy");
    }
    if starts(&["delet", "eras", "purg", "destroy", "lösch"])
        || ["rm", "wipe", "wipes", "wiped", "wiping"].contains(&w)
        || (w == "drop"
            && (1..=3).any(|n| {
                next(n).starts_with("table") || next(n).starts_with("database") || next(n) == "db"
            }))
        || (w == "reset" && next(1) == "hard")
        || (w == "force" && next(1).starts_with("push"))
    {
        return Some("delete");
    }
    if ["spend", "spends", "buy", "pay", "pays", "charge"].contains(&w)
        || starts(&["purchas", "kauf", "bezahl"])
    {
        return Some("spend");
    }
    if w == "tweet"
        || (["send", "sends", "post"].contains(&w)
            && (1..=4)
                .any(|n| ["email", "emails", "mail", "newsletter", "tweet"].contains(&next(n))))
    {
        return Some("contact");
    }
    if starts(&["approv", "genehmig"]) {
        return Some("approve");
    }
    None
}

/// Categories the text asks for. "don't push, merge or deploy" asks for none.
pub fn external(text: &str) -> Vec<&'static str> {
    let words = tokens(text);
    let mut out = Vec::new();
    for i in 0..words.len() {
        let Some(found) = category(&words, i) else {
            continue;
        };
        let mut negated = false;
        let mut j = i;
        while j > 0 {
            j -= 1;
            let w = words[j].as_str();
            if w == COMMA {
                // Only part of a list of such words: "don't, push" is not one.
                let mut k = j;
                while k > 0 && SKIPPED.contains(&words[k - 1].as_str()) {
                    k -= 1;
                }
                if k == 0 || category(&words, k - 1).is_none() {
                    break;
                }
                continue;
            }
            if NEGATORS.contains(&w) {
                negated = true;
                break;
            }
            if !SKIPPED.contains(&w) && category(&words, j).is_none() {
                break;
            }
        }
        if !negated && !out.contains(&found) {
            out.push(found);
        }
    }
    out
}

const START: &[&str] = &[
    "start",
    "create",
    "open",
    "launch",
    "begin",
    "kick",
    "spin",
    "run",
    "fix",
    "build",
    "add",
    "implement",
    "write",
    "make",
    "refactor",
    "update",
    "change",
    "investigate",
    "review",
    "test",
    "new",
    "starte",
    "erstell",
    "öffne",
    "baue",
    "mach",
    "beheb",
    "schreib",
    "neue",
];
const MESSAGE: &[&str] = &[
    "tell", "ask", "message", "send", "reply", "answer", "say", "let", "forward", "remind",
    "continue", "have", "get", "make", "sag", "frag", "schreib", "schick", "antwort", "weiter",
];
const STOP: &[&str] = &[
    "stop", "cancel", "halt", "abort", "kill", "end", "pause", "abbrech", "beende", "brich",
];
const ANSWER: &[&str] = &[
    "answer", "reply", "say", "tell", "yes", "no", "use", "pick", "choose", "go", "take",
    "antwort", "ja", "nein", "nimm", "sag",
];

/// Whether the user's message asks for this kind of action at all, so naming a
/// project in "summarise web" never allows starting something there.
fn intent(tool: &str, user: &str) -> bool {
    match tool {
        "start_chat" => hit(user, START),
        "message_chat" => hit(user, MESSAGE) || hit(user, START),
        "stop_chat" => hit(user, STOP),
        "answer_question" => hit(user, ANSWER),
        _ => false,
    }
}

/// First words of a sentence that only asks to be told something.
const READING: &[&str] = &[
    "what",
    "whats",
    "which",
    "who",
    "whos",
    "when",
    "where",
    "why",
    "how",
    "hows",
    "is",
    "are",
    "was",
    "were",
    "did",
    "does",
    "has",
    "any",
    "summarise",
    "summarize",
    "summary",
    "list",
    "show",
    "give",
    "explain",
    "find",
    "welche",
    "welcher",
    "wer",
    "wie",
    "wo",
    "warum",
    "ist",
    "sind",
    "zeig",
    "fasse",
];
const THEN: &[&str] = &["and", "then", "please", "und", "dann", "bitte", COMMA];

fn hit(user: &str, stems: &[&str]) -> bool {
    // Short words match whole ("no" must not match "note"), longer ones as stems.
    let matches = |w: &String| {
        stems
            .iter()
            .any(|s| w == s || (s.chars().count() >= 4 && w.starts_with(s)))
    };
    tokens(user).split(|t| t == BREAK).any(|sentence| {
        // "What did billing make today?" asks for nothing to be made; in such a
        // sentence only "... and start ..." counts.
        let reading = sentence
            .first()
            .is_some_and(|w| READING.contains(&w.as_str()));
        (0..sentence.len()).any(|i| {
            matches(&sentence[i])
                && (!reading || (i > 0 && THEN.contains(&sentence[i - 1].as_str())))
        })
    })
}

fn phrase(text: &str) -> String {
    format!(
        " {} ",
        tokens(text)
            .into_iter()
            .filter(|t| t != BREAK && t != COMMA)
            .collect::<Vec<_>>()
            .join(" ")
    )
}

const COMMON: &[&str] = &[
    "with", "from", "this", "that", "into", "chat", "task", "project", "what", "about", "when",
    "your",
];

fn named(user: &str, project: &str, chat: &str) -> bool {
    let said = phrase(user);
    let contains = |name: &str| {
        let name = phrase(name);
        name.trim().chars().count() >= 2 && said.contains(&name)
    };
    if contains(project) || project.rsplit('/').next().is_some_and(contains) || contains(chat) {
        return true;
    }
    let title: Vec<String> = tokens(chat)
        .into_iter()
        .filter(|w| w.chars().count() >= 4 && !COMMON.contains(&w.as_str()))
        .collect();
    let matches = title
        .iter()
        .filter(|w| said.contains(&format!(" {w} ")))
        .count();
    title.len() >= 2 && matches >= 2
}

/// Whether `quote` is something the user really wrote in the Root chat.
pub fn quoted(quote: &str, user_words: &[String]) -> bool {
    let quote = phrase(quote);
    !quote.trim().is_empty() && user_words.iter().any(|text| phrase(text).contains(&quote))
}

/// Words that make "use Postgres" something other than a decision to use it.
const UNSURE: &[&str] = &[
    "instead", "rather", "than", "statt", "should", "shall", "if", "unless", "soll", "wenn",
    "falls",
];

/// Whether the quoted words say these answers. A real quote alone proves
/// nothing: the model could attach any answer to it.
fn settled(answers: &[String], quote: &str, user_words: &[String]) -> bool {
    let quote = phrase(quote);
    let said: Vec<&String> = user_words
        .iter()
        .filter(|text| phrase(text).contains(&quote))
        .collect();
    !answers.is_empty()
        && answers.iter().all(|answer| {
            // Agents mark an option as "EUR (Recommended)"; the user just says "EUR".
            let answer = phrase(answer.trim_end_matches("(Recommended)"));
            if answer.trim().is_empty() || !quote.contains(&answer) {
                return false;
            }
            let mut found = false;
            for sentence in said
                .iter()
                .flat_map(|t| t.split_inclusive(['.', ';', ':', '!', '?', '\n']))
                .filter(|s| phrase(s).contains(&answer))
            {
                found = true;
                let unsure =
                    |w: &String| NEGATORS.contains(&w.as_str()) || UNSURE.contains(&w.as_str());
                if sentence.ends_with('?') || tokens(sentence).iter().any(unsure) {
                    return false;
                }
            }
            found
        })
}

pub fn decide(origin: &Origin, action: &Action, user_words: &[String]) -> Decision {
    if action.tool == "answer_question" && !quoted(action.quote, user_words) {
        return Decision::Refuse(
            "userQuote must repeat the user's own words from this Root chat. The user has not settled this question; ask them instead.".into(),
        );
    }
    match origin {
        Origin::Notes(_) => {
            if action.tool == "message_chat"
                && action.from_note_chat
                && external(action.text).is_empty()
            {
                return Decision::Allow;
            }
            Decision::Confirm("A note led to this, not a message from you.".into())
        }
        Origin::User(text) => {
            let asked = external(text);
            let extra: Vec<&str> = external(action.text)
                .into_iter()
                .filter(|c| !asked.contains(c))
                .collect();
            if !extra.is_empty() {
                return Decision::Confirm(format!(
                    "It would ask the chat to {}, which your message didn't.",
                    extra.join(" and ")
                ));
            }
            if !intent(action.tool, text) {
                return Decision::Confirm("Your last message didn't ask for this.".into());
            }
            if action.cloud && !phrase(text).contains(" cloud ") {
                return Decision::Confirm(
                    "It would run in Suneiro Cloud, which your message didn't ask for.".into(),
                );
            }
            if !action.only_project && !named(text, action.project, action.chat) {
                return Decision::Confirm(
                    "Your last message didn't name this project or chat.".into(),
                );
            }
            if action.tool == "answer_question"
                && !settled(action.answers, action.quote, user_words)
            {
                return Decision::Confirm("Your words don't clearly say this answer.".into());
            }
            Decision::Allow
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn shared_policy_vectors() {
        let cases: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/root-policy.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let s = |key: &str| case[key].as_str().unwrap_or("");
            let user_words: Vec<String> = case["words"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|w| w.as_str().map(String::from))
                .collect();
            let origin = if case["user"].is_string() {
                Origin::User(s("user").into())
            } else {
                Origin::Notes(vec!["c".into()])
            };
            let mut words = user_words;
            if let Origin::User(text) = &origin {
                words.push(text.clone());
            }
            let answers = [s("text").to_string()];
            let action = Action {
                tool: s("tool"),
                answers: &answers,
                project: s("project"),
                chat: s("chat"),
                text: s("text"),
                quote: s("quote"),
                only_project: case["onlyProject"] == true,
                from_note_chat: case["fromNoteChat"] == true,
                cloud: case["cloud"] == true,
            };
            let got = match decide(&origin, &action, &words) {
                Decision::Allow => "allow",
                Decision::Confirm(_) => "confirm",
                Decision::Refuse(_) => "refuse",
            };
            assert_eq!(got, s("expect"), "{}", s("name"));
        }
    }
}
