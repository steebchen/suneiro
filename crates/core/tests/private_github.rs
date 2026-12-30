//! Private repositories on GitHub from the clone to the pull request, with the login of the GitHub CLI alone. Real git
//! over HTTPS; github.com and gh are `fixtures/fake-github.mjs` on this machine. Nothing reaches GitHub or a real login.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{json, Value};
use suneiro_core::{forge, git, Core, Event, Workspace};

/// gh's tokens of three states of one account, and of another account that the user's own git signs in with.
const FULL: &str = "gho_fullfullfullfullfullfullfullfull0001";
const READ: &str = "gho_readreadreadreadreadreadreadread0002";
const REVOKED: &str = "gho_gonegonegonegonegonegonegonegone0003";
const OTHER: &str = "gho_otherotherotherotherotherother00004";

struct GitHub {
    root: PathBuf,
    server: Child,
}

impl Drop for GitHub {
    fn drop(&mut self) {
        let _ = self.server.kill();
        let _ = self.server.wait();
    }
}

fn run(at: &Path, args: &[&str]) {
    let out = Command::new("git").args(args).current_dir(at).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

impl GitHub {
    /// Also makes this process one of a user with an empty home, so it has to be the only test here.
    fn start(root: &Path) -> Self {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-github.mjs");
        let node = String::from_utf8(Command::new("node").args(["-p", "process.execPath"]).output().unwrap().stdout).unwrap();
        for dir in ["bin", "home/projects", "repos/acme", "repos/octocat", "repos/other"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        let gh = root.join("bin/gh");
        std::fs::write(&gh, format!("#!/bin/sh\nexec '{}' '{}' '{}' gh \"$@\"\n", node.trim(), script.display(), root.display())).unwrap();
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let server = Command::new(node.trim()).arg(&script).arg(root).arg("serve").stdin(Stdio::piped()).spawn().unwrap();
        let port = (0..400)
            .find_map(|_| {
                std::thread::sleep(Duration::from_millis(25));
                std::fs::read_to_string(root.join("port")).ok().filter(|port| !port.is_empty())
            })
            .expect("the server starts");
        std::fs::write(
            root.join("gitconfig"),
            format!("[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n[http]\n\tproxy = http://127.0.0.1:{port}\n\tsslVerify = false\n"),
        )
        .unwrap();
        for name in ["no_proxy", "NO_PROXY", "https_proxy", "HTTPS_PROXY", "ALL_PROXY", "all_proxy", "GH_TOKEN", "GITHUB_TOKEN"] {
            std::env::remove_var(name);
        }
        std::env::set_var("HOME", root.join("home"));
        std::env::set_var("GIT_CONFIG_GLOBAL", root.join("gitconfig"));
        // Every program that would open a window for a login; `asked` says that one was started.
        let window = root.join("bin/window");
        std::fs::write(&window, format!("#!/bin/sh\necho \"$@\" >> '{}'\necho typed\n", root.join("asked").display())).unwrap();
        std::fs::set_permissions(&window, std::fs::Permissions::from_mode(0o755)).unwrap();
        for name in ["GIT_ASKPASS", "SSH_ASKPASS"] {
            std::env::set_var(name, &window);
        }
        std::env::set_var("SSH_ASKPASS_REQUIRE", "force");
        run(root, &["config", "--global", "core.askPass", &window.to_string_lossy()]);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        std::env::set_var("PATH", format!("{}:{}", root.join("bin").display(), std::env::var("PATH").unwrap()));
        std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
        // No login shell: what is set here is what git and gh get.
        std::env::set_var("SHELL", "/nonexistent");
        for repo in ["acme/api", "octocat/notes", "other/api"] {
            let (bare, seed) = (root.join(format!("repos/{repo}.git")), root.join("seed").join(repo));
            std::fs::create_dir_all(&seed).unwrap();
            run(root, &["init", "-q", "--bare", "-b", "main", &bare.to_string_lossy()]);
            run(&seed, &["init", "-q", "-b", "main"]);
            std::fs::write(seed.join("app.txt"), format!("{repo}\n")).unwrap();
            run(&seed, &["add", "."]);
            run(&seed, &["commit", "-qm", "init"]);
            run(&seed, &["push", "-q", &bare.to_string_lossy(), "main"]);
        }
        let github = Self { root: root.into(), server };
        let all = |access: &str| json!({ "acme/api": access, "octocat/notes": "write", "other/api": "write" });
        github.save(&json!({
            "login": FULL,
            "tokens": { FULL: { "user": "octocat", "access": all("write") }, READ: { "user": "octocat", "access": all("read") }, OTHER: { "user": "work", "access": {} } },
            "prs": [],
        }));
        github
    }
    fn state(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.root.join("state.json")).unwrap()).unwrap()
    }
    fn save(&self, state: &Value) {
        std::fs::write(self.root.join("state.json"), state.to_string()).unwrap();
    }
    fn login(&self, token: Option<&str>) {
        let mut state = self.state();
        state["login"] = json!(token);
        self.save(&state);
    }
    /// Somebody else pushes.
    fn push(&self, repo: &str, branch: &str, file: &str) {
        let seed = self.root.join("seed").join(repo);
        run(&seed, &["checkout", "-qB", branch]);
        std::fs::write(seed.join(file), "theirs\n").unwrap();
        run(&seed, &["add", "."]);
        run(&seed, &["commit", "-qm", file]);
        run(&seed, &["push", "-q", &self.root.join(format!("repos/{repo}.git")).to_string_lossy(), branch]);
    }
    fn commit(&self, repo: &str, branch: &str) -> Option<String> {
        let bare = self.root.join(format!("repos/{repo}.git"));
        let out = Command::new("git").args(["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).current_dir(bare).output().unwrap();
        out.status.success().then(|| String::from_utf8(out.stdout).unwrap().trim().to_string())
    }
}

async fn ready(core: &Core, id: &str) -> Workspace {
    for _ in 0..400 {
        let ws = core.store.workspace(id).unwrap();
        if ws.status == "ready" {
            return ws;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("never ready: {:?}", core.store.workspace(id).unwrap());
}

async fn head(ws: &Workspace) -> String {
    git::git(Path::new(&ws.path), &["rev-parse", "HEAD"]).await.unwrap().trim().to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_private_repository_from_the_clone_to_the_pull_request() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let github = GitHub::start(&root);
    let said: Arc<Mutex<Vec<String>>> = Arc::default();
    let open = || {
        let said = said.clone();
        let sink = move |e: Event| said.lock().push(serde_json::to_string(&e).unwrap());
        Core::new(&root.join("data"), Arc::new(sink)).unwrap()
    };
    let core = open();
    let mut settings = core.settings();
    settings.workspaces_root = root.join("ws").to_string_lossy().into();
    core.save_settings(&settings).unwrap();
    let mut refusals: Vec<String> = Vec::new();
    let mut refused = |e: anyhow::Error, what: &str| {
        let text = format!("{e:#}");
        assert!(text.contains(what), "{text}");
        refusals.push(text);
    };

    // Own and organizations' repositories are offered, private ones too.
    let names = forge::repositories().await.unwrap().into_iter().map(|r| (r.name, r.private, r.can_push)).collect::<Vec<_>>();
    assert!(names.contains(&("acme/api".into(), true, true)) && names.contains(&("octocat/notes".into(), true, true)), "{names:?}");

    // Two of the same name, and an own one by its name alone.
    let acme = core.clone_repo("acme/api").await.unwrap();
    assert_eq!(acme.path, root.join("home/projects/api").to_string_lossy());
    assert_eq!(core.clone_repo("https://github.com/Acme/API.git").await.unwrap().id, acme.id, "it is there already");
    let other = core.clone_repo("other/api").await.unwrap();
    assert_eq!(other.path, root.join("home/projects/other-api").to_string_lossy());
    assert_eq!(std::fs::read_to_string(Path::new(&other.path).join("app.txt")).unwrap(), "other/api\n");
    // A link in the way, to an empty folder or to nothing: nothing is written where it points to.
    let (link, outside) = (root.join("home/projects/notes"), root.join("outside"));
    std::fs::create_dir(&outside).unwrap();
    for target in [&outside, &root.join("nowhere")] {
        std::os::unix::fs::symlink(target, &link).unwrap();
        let said = core.clone_repo("notes").await.unwrap_err().to_string();
        assert!(said.contains("is a link to another place"), "{said}");
        std::fs::remove_file(&link).unwrap();
    }
    assert!(std::fs::read_dir(&outside).unwrap().next().is_none() && !root.join("nowhere").exists());
    assert!(!root.join("home/projects/octocat-notes").exists());
    assert_eq!(core.clone_repo("notes").await.unwrap().name, "notes");
    refused(core.clone_repo("acme/secret").await.unwrap_err(), "GitHub doesn't show this repository to your account.");
    assert!(!root.join("home/projects/secret").exists());

    // The latest base, a branch pushed after the clone, edits, a push and a pull request.
    github.push("acme/api", "main", "later.txt");
    github.push("acme/api", "feature/login", "login.txt");
    let ws = ready(&core, &core.create_workspace(&acme.id).await.unwrap().id).await;
    assert!(Path::new(&ws.path).join("later.txt").exists(), "starts from what is on GitHub now");
    assert!(core.fetched_branches(&acme.id).await.unwrap().iter().any(|b| b.name == "feature/login" && b.remote));
    let feature = ready(&core, &core.create_workspace_from(&acme.id, Some("feature/login"), None).await.unwrap().id).await;
    assert!(Path::new(&feature.path).join("login.txt").exists());
    std::fs::write(Path::new(&ws.path).join("work.txt"), "one\n").unwrap();
    assert_eq!(github.commit("acme/api", &ws.branch), None, "nothing is pushed before it is asked for");
    let url = core.create_pr(&ws.id, "Add work", "Why").await.unwrap();
    assert_eq!(url, "https://github.com/acme/api/pull/1");
    assert_eq!(github.commit("acme/api", &ws.branch), Some(head(&ws).await));
    assert_eq!(core.pr_status(&ws.id).await.unwrap().unwrap()["title"], "Add work");
    assert_eq!(core.github_problem(&feature.id).await.unwrap(), None, "no pull request is no problem");
    core.shutdown();
    drop(core);

    // Going on after a restart, also in the pull request from a second clone's point of view.
    let core = open();
    std::fs::write(Path::new(&ws.path).join("work.txt"), "two\n").unwrap();
    core.commit_all(&ws.id, "More").await.unwrap();
    core.push(&ws.id).await.unwrap();
    assert_eq!(github.commit("acme/api", &ws.branch), Some(head(&ws).await));

    // The user's own git has a login for github.com, but of an account that can't see the repository.
    let own = root.join("gitconfig");
    let plain = std::fs::read_to_string(&own).unwrap();
    std::fs::write(&own, format!("{plain}[credential]\n\thelper = \"!f() {{ echo username=work; echo password={OTHER}; }}; f\"\n")).unwrap();
    core.fetched_branches(&acme.id).await.unwrap();
    let log = std::fs::read_to_string(root.join("log")).unwrap();
    assert!(log.contains("work fetch acme/api") && log.trim_end().ends_with("octocat fetch acme/api"), "its own login goes first");
    std::fs::write(&own, plain).unwrap();

    // Without a connection what is known of the pull request stays.
    core.poll_prs().await;
    assert_eq!(core.cached_prs()[&ws.id]["number"], 1);
    let offline = |on: bool| {
        let mut state = github.state();
        state["offline"] = json!(on);
        github.save(&state);
    };
    assert_eq!(core.pr_details(&ws.id).await.unwrap()["pull"]["title"], "Add work");
    offline(true);
    core.poll_prs().await;
    assert!(core.pr_details(&ws.id).await.unwrap_err().to_string().contains("error connecting"));
    offline(false);
    assert_eq!(core.cached_prs()[&ws.id]["number"], 1);

    // Read only: fetching works, and a push changes nothing on GitHub.
    github.login(Some(READ));
    core.fetched_branches(&acme.id).await.unwrap();
    let before = github.commit("acme/api", &ws.branch);
    std::fs::write(Path::new(&ws.path).join("work.txt"), "three\n").unwrap();
    core.commit_all(&ws.id, "Not allowed").await.unwrap();
    refused(core.push(&ws.id).await.unwrap_err(), "GitHub refused this: your account or its token isn't allowed to do it");
    assert_eq!(github.commit("acme/api", &ws.branch), before);

    // Access to the one repository ended: work on this Mac goes on, and nothing old passes for the latest.
    let access = |on: bool| {
        let mut state = github.state();
        let list = state["tokens"][READ]["access"].as_object_mut().unwrap();
        if on { list.insert("acme/api".into(), json!("read")) } else { list.remove("acme/api") };
        github.save(&state);
    };
    let gone = |ws: &Workspace| {
        let event = format!(r#""workspaceId":"{}","pr":null,"refused":true"#, ws.id);
        said.lock().iter().filter(|e| e.contains(&event)).count()
    };
    // Nor stays the pull request, with what can be done to it, whether its page or a poll hears of it first.
    access(false);
    let details = core.pr_details(&ws.id).await.unwrap();
    refused(anyhow::anyhow!(details["refused"].as_str().unwrap().to_string()), "GitHub doesn't show this repository to your account.");
    assert!(details.get("pull").is_none() && !core.cached_prs().contains_key(&ws.id));
    assert_eq!((gone(&ws), gone(&feature)), (1, 1), "every workspace of the repository, without a poll");
    core.poll_prs().await;
    assert_eq!(gone(&ws), 1, "once");
    access(true);
    core.poll_prs().await;
    assert_eq!(core.cached_prs()[&ws.id]["number"], 1);
    access(false);
    core.poll_prs().await;
    assert!(!core.cached_prs().contains_key(&ws.id));
    assert_eq!(gone(&ws), 2);

    // A poll that GitHub answered before access ended, but that arrives after the page was refused, restores nothing.
    access(true);
    core.poll_prs().await;
    let known = |ws: &Workspace| core.cached_prs().contains_key(&ws.id);
    assert!(known(&ws) && known(&feature));
    let hold = |on: bool| {
        let mut state = github.state();
        state["hold"] = json!(on);
        github.save(&state);
    };
    hold(true);
    let late = tokio::spawn({
        let core = core.clone();
        async move { core.poll_prs().await }
    });
    for _ in 0..400 {
        if root.join("held").exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(root.join("held").exists() && !late.is_finished(), "GitHub has answered, and the poll doesn't know yet");
    hold(false);
    access(false);
    assert!(core.pr_details(&ws.id).await.unwrap()["refused"].is_string());
    assert!(!known(&ws) && !known(&feature) && !late.is_finished());
    let events = || said.lock().iter().filter(|e| e.contains(r#""type":"workspacePr""#)).count();
    let heard = events();
    std::fs::write(root.join("release"), "").unwrap();
    late.await.unwrap();
    assert!(!known(&ws) && !known(&feature), "in no workspace of the repository");
    assert_eq!(events(), heard, "and the UI hears nothing of it");
    // Access that is given again counts with the next poll.
    access(true);
    core.poll_prs().await;
    assert!(core.cached_prs()[&ws.id]["number"] == 1 && known(&feature));
    assert_eq!(events(), heard + 2);
    access(false);
    core.poll_prs().await;
    refused(core.fetched_branches(&acme.id).await.unwrap_err(), "GitHub doesn't show this repository to your account.");
    refused(core.merge_base_branch(&ws.id).await.unwrap_err(), "GitHub doesn't show this repository to your account.");
    refused(anyhow::anyhow!(core.github_problem(&ws.id).await.unwrap().unwrap()), "GitHub doesn't show this repository to your account.");
    refused(core.create_pr(&feature.id, "No", "").await.unwrap_err(), "GitHub doesn't show this repository to your account.");
    ready(&core, &core.create_workspace(&acme.id).await.unwrap().id).await;
    assert!(said.lock().iter().any(|e| e.contains("Started from what this Mac last fetched, which may be out of date. GitHub doesn't show")));

    // A login that was revoked, and none at all.
    for login in [Some(REVOKED), None] {
        github.login(login);
        for refusal in [
            forge::repositories().await.map(|_| ()).unwrap_err(),
            core.clone_repo("octocat/notes2").await.map(|_| ()).unwrap_err(),
            core.push(&ws.id).await.unwrap_err(),
            core.open_prs(&acme.id).await.map(|_| ()).unwrap_err(),
        ] {
            refused(refusal, "Run `gh auth login` in a terminal");
        }
    }
    assert_eq!(github.commit("acme/api", &ws.branch), before);

    // Signed in again, the same task goes on.
    github.login(Some(FULL));
    core.poll_prs().await;
    assert_eq!(core.cached_prs()[&ws.id]["number"], 1);
    core.push(&ws.id).await.unwrap();
    assert_eq!(github.commit("acme/api", &ws.branch), Some(head(&ws).await));

    let asked = std::fs::read_to_string(root.join("asked")).unwrap_or_default();
    assert!(asked.is_empty(), "a window asked: {asked}");

    // gh's login is nowhere but in gh.
    let config = std::fs::read_to_string(Path::new(&acme.path).join(".git/config")).unwrap();
    let shown = format!("{config}{}{}", refusals.join("\n"), said.lock().join("\n"));
    for token in [FULL, READ, REVOKED, OTHER] {
        assert!(!shown.contains(token));
    }
    assert!(!config.contains("credential"), "{config}");
    core.shutdown();
}
