//! Root's policy exists twice: `root/policy.rs` for the desktop and `rootPolicy.ts` for the cloud
//! API. Both decide the same generated cases here and must agree on every one.
use serde_json::{json, Value};
use suneiro_core::root::policy::{decide, scope, Action, Decision, Name, Origin};

const CASES: usize = 40_000;
const VERBS: &[&str] = &[
    "Start a task in", "Start a new task in", "create another chat in", "Tell", "Ask", "message", "Stop", "Clear", "Archive", "Please clear",
    "please   stop", "Answer", "Don't clear", "CLEAR", "clear the", "Tell the", "Stop the", "Clearing", "Clear\u{a0}", "Tell\u{85}", "Clear\u{feff}", "Clear\u{2003}",
];
const NAMES: &[&str] = &[
    "web-shop", "infra", "web", "Rotate keys", "Übersicht", "İstanbul", "ΣΑΣ", "Straße", "octo/web-shop", "a: b", "the infra", "infra chat",
    "日本語", "Fix 🚀 launch", "ﬁx", "ǅ", "Rotate  keys", "No limits", "K8s", "\u{feff}infra", "infra\u{85}",
];
const TAILS: &[&str] = &[
    "", "", "", " chat", " project", ".", "!", "?", ":", ": rerun the tests", " to rerun the tests", " to rerun the tests.", " to don't push", ": yes", ": EUR",
    ": EUR (Recommended)", ": Postgres 16.2", ": a. b", ": a.b", "…", " to stop, wait", " and infra", " except infra", "\n", "\u{feff}", "\u{85}", " \u{2028}",
    ": x\u{85}y", ": x.\u{85}y", ": x.\u{feff}y", ": x\u{2028}y", ": v½", ": Ⅳ", ": İx", ": e\u{301}x", ": ''", ": it's",
];
const LEADS: &[&str] = &["", "please ", "Look at ", "don't look at ", "without ", "everything except ", "Summarise ", "ignore the ", "ohne "];

struct Dice(u32);
impl Dice {
    fn roll(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_mul(1_103_515_245).wrapping_add(12_345) & 0x7fff_ffff;
        (self.0 >> 8) as usize % n
    }
    fn pick<'a>(&mut self, list: &[&'a str]) -> &'a str {
        list[self.roll(list.len())]
    }
}

fn case(d: &mut Dice) -> Value {
    let names: Vec<(&str, &str)> = (0..1 + d.roll(4)).map(|_| (d.pick(NAMES), d.pick(&["A", "B", "C"]))).collect();
    let named = |d: &mut Dice| names[d.roll(names.len())];
    if d.roll(4) == 0 {
        let user = [d.pick(LEADS), named(d).0, d.pick(&[" ", " and ", ", ", " or the ", ". ", "? "]), d.pick(LEADS), named(d).0, d.pick(&["", "?", " chat"])].concat();
        return json!({"names": names, "user": user});
    }
    let (name, id) = named(d);
    let quote = if d.roll(5) == 0 { ["\"", "“"][d.roll(2)] } else { "" };
    let close = if quote == "“" { "”" } else { quote };
    let tail = d.pick(TAILS);
    let user = [
        d.pick(&["", "", "", " ", "\u{feff}", "\u{85}"]), d.pick(VERBS), d.pick(&[" ", " ", " ", "  ", "\u{a0}"]),
        quote, name, if d.roll(8) == 0 { "" } else { close }, tail, d.pick(&["", "", "", " ", "\n"]),
    ]
    .concat();
    let body = tail.strip_prefix(": ").or(tail.strip_prefix(" to ")).unwrap_or(tail);
    let tool = d.pick(&["start_chat", "message_chat", "stop_chat", "clear_chats", "answer_question"]);
    let text = match d.roll(9) {
        0 => body.to_uppercase(),
        1 => format!("x{body}"),
        2 => format!("{body}."),
        3 => format!(" {body}\u{85}"),
        4 => format!("{body}\u{feff}"),
        5 => format!("{body} (Recommended)"),
        _ => body.to_string(),
    };
    let asked_at = [5, 5, 5, 10, 12][d.roll(5)];
    json!({
        "names": names, "user": user, "tool": tool, "text": text,
        // Mostly the named one, or nearly nothing would ever be allowed.
        "target": if d.roll(4) == 0 { d.pick(&["A", "B", "C"]) } else { id },
        "quote": d.pick(&[body, body, "", user.as_str()]),
        "askedAt": asked_at, "oneQuestion": d.roll(6) > 0, "cloud": d.roll(6) == 0,
        "warn": if d.roll(8) == 0 { Some("W") } else { None }, "note": d.roll(8) == 0, "spent": d.roll(8) == 0,
    })
}

fn rust(c: &Value) -> String {
    let s = |key: &str| c[key].as_str().unwrap_or("");
    let names: Vec<Name> = c["names"].as_array().unwrap().iter().map(|n| Name { name: n[0].as_str().unwrap().into(), id: n[1].as_str().unwrap().into() }).collect();
    if c["tool"].is_null() {
        let mut may = scope(s("user"), &names);
        may.sort();
        may.dedup();
        return may.join(",");
    }
    let origin = match c["note"] == true {
        true => Origin::Notes { projects: vec![] },
        false => Origin::User { text: s("user").into(), at: 10, spent: c["spent"] == true },
    };
    let action = Action {
        tool: s("tool"),
        target: s("target"),
        text: s("text"),
        quote: s("quote"),
        asked_at: c["askedAt"].as_i64().unwrap(),
        one_question: c["oneQuestion"] == true,
        cloud: c["cloud"] == true,
        warn: c["warn"].as_str(),
    };
    match decide(&origin, &action, &names, &[s("user").to_string()]) {
        Decision::Allow => "allow".into(),
        Decision::Confirm(reason) => format!("confirm {reason}"),
        Decision::Refuse(reason) => format!("refuse {reason}"),
    }
}

#[test]
fn both_policies_decide_generated_cases_alike() {
    let mut dice = Dice(7);
    let cases: Vec<Value> = (0..CASES).map(|_| case(&mut dice)).collect();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("cases.jsonl");
    std::fs::write(&file, cases.iter().map(|c| format!("{c}\n")).collect::<String>()).unwrap();
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/root_policy_parity.mjs");
    // Node 22.6 and later run TypeScript without a build.
    let out = suneiro_core::env::std_command("node").args(["--experimental-strip-types", "--no-warnings", script]).arg(&file).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let typescript: Vec<String> = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(typescript.len(), CASES);
    let (mut allowed, mut different) = (0, vec![]);
    for (c, ts) in cases.iter().zip(&typescript) {
        let rs = rust(c);
        allowed += usize::from(rs == "allow");
        if rs != *ts {
            different.push(format!("{c}\n  rust: {rs}\n  typescript: {ts}"));
        }
    }
    assert!(different.is_empty(), "{} of {CASES} differ, for example:\n{}", different.len(), different[..different.len().min(5)].join("\n"));
    assert!(allowed > 200, "only {allowed} cases were allowed, so this proves little");
    println!("{allowed} of {CASES} allowed");
}
