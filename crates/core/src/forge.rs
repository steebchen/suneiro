//! GitHub integration through the `gh` CLI, reusing the user's existing login.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::AsyncWriteExt;

use crate::env::{tokio_command, NO_QUESTIONS};

async fn gh(cwd: &Path, args: &[&str]) -> Result<String> {
    #[cfg(test)]
    let program = &tests::program(cwd);
    #[cfg(not(test))]
    let program = "gh";
    let out = tokio_command(program)
        .args(args)
        .current_dir(cwd)
        .envs(NO_QUESTIONS)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await;
    let out = match out {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && cwd.is_dir() => return Err(Refused(NOT_INSTALLED.into()).into()),
        out => out.context("failed to run gh")?,
    };
    if !out.status.success() {
        return Err(failure(&String::from_utf8_lossy(&out.stderr)));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

const NOT_INSTALLED: &str = "The GitHub CLI (gh) isn't installed. Install it from https://cli.github.com, then run `gh auth login` in a terminal.";
const SIGNED_OUT: &str = "You aren't signed in to GitHub on this Mac. Run `gh auth login` in a terminal, then try again.";

/// GitHub, or the lack of a login for it, stands in the way: no lost connection and no other mistake.
/// The text is for the user and has no credentials in it.
#[derive(Debug)]
pub struct Refused(String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Refused {}

pub fn is_refused(e: &anyhow::Error) -> bool {
    e.downcast_ref::<Refused>().is_some()
}

/// What git or gh said about something on GitHub, as an error to show.
pub(crate) fn failure(said: &str) -> anyhow::Error {
    let said = scrub(said.trim());
    match why_refused(&said) {
        Some(SIGNED_OUT) => Refused(SIGNED_OUT.into()).into(),
        Some(why) => Refused(format!("{why}\n{said}")).into(),
        None => anyhow!("{said}"),
    }
}

fn why_refused(said: &str) -> Option<&'static str> {
    let said = said.to_lowercase();
    let any = |parts: &[&str]| parts.iter().any(|part| said.contains(part));
    if any(&["rate limit"]) {
        None
    } else if any(&["saml", "single sign-on"]) {
        Some("The organization asks you to authorize the GitHub CLI for its single sign-on first.")
    } else if any(&["gh auth login", "http 401", "bad credentials", "could not read username", "could not read password", "authentication failed", "invalid username or"]) {
        Some(SIGNED_OUT)
    } else if any(&["permission denied (publickey"]) {
        Some("This repository uses SSH, and GitHub accepted no SSH key from this Mac.")
    } else if any(&["denied to", "write access to repository not granted", "returned error: 403", "http 403", "resource not accessible by"]) {
        Some("GitHub refused this: your account or its token isn't allowed to do it in this repository.")
    } else if any(&["repository not found", "could not resolve to a repository", "http 404"]) {
        Some("GitHub doesn't show this repository to your account. Check its name, that you still have access, and that the organization allows the GitHub CLI.")
    } else {
        None
    }
}

/// Whether another login could make the difference: none was found, it is no longer valid, or its account can't see the repository.
pub(crate) fn login_missing(said: &str) -> bool {
    why_refused(said) == Some(SIGNED_OUT)
}
pub(crate) fn repository_hidden(said: &str) -> bool {
    said.to_lowercase().contains("repository not found")
}

/// Without the login in a link (quotes can be part of one) and without GitHub tokens.
pub(crate) fn scrub(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("://") {
        let (before, link) = rest.split_at(at + 3);
        out.push_str(before);
        let end = link.find(|c: char| c.is_whitespace() || "/?#".contains(c)).unwrap_or(link.len());
        rest = &link[link[..end].rfind('@').map_or(0, |at| at + 1)..];
    }
    out.push_str(rest);
    for prefix in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"] {
        while let Some(at) = out.find(prefix) {
            let end = out[at..].find(|c: char| !c.is_ascii_alphanumeric() && c != '_').map_or(out.len(), |n| at + n);
            out.replace_range(at..end, "[token]");
        }
    }
    out
}

/// A repository on github.com that the user's GitHub CLI login can open.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    /// `owner/name`
    pub name: String,
    pub private: bool,
    /// Whether the account may push; the token may still allow less.
    pub can_push: bool,
    pub archived: bool,
    pub description: Option<String>,
}

/// The account's own repositories, those it collaborates on and those of its organizations, most recently pushed first.
/// GitHub decides what is in it: organizations that haven't approved the login are left out.
pub async fn repositories() -> Result<Vec<Repository>> {
    const PAGE: usize = 100;
    const PAGES: usize = 5;
    let home = dirs::home_dir().ok_or_else(|| anyhow!("no home directory"))?;
    let mut all: Vec<Repository> = Vec::new();
    for page in 1..=PAGES {
        let path = format!("user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page={PAGE}&page={page}");
        let fields = "[.[] | {name: .full_name, private, canPush: (.permissions.push // false), archived, description}]";
        let args = ["api", "--hostname", "github.com", &path, "--jq", fields];
        let out = tokio::time::timeout(ANSWER, gh(&home, &args)).await.map_err(|_| anyhow!("GitHub didn't answer"))??;
        let found: Vec<Repository> = serde_json::from_str(&out).context("GitHub's answer can't be read")?;
        let last = found.len() < PAGE;
        // One that was pushed to in between moves to another page.
        all.extend(found.into_iter().filter(|r| !all.iter().any(|known| known.name == r.name)).collect::<Vec<_>>());
        if last {
            break;
        }
    }
    Ok(all)
}

/// What to clone: `spec` as gh takes it, and the name of the folder.
#[derive(Debug, PartialEq)]
pub struct CloneSource {
    pub spec: String,
    /// `owner/name` on github.com; `None` for another host.
    pub github: Option<String>,
    pub name: String,
}

impl CloneSource {
    /// From `owner/repo`, the name of an own repository, or a URL.
    pub async fn parse(spec: &str) -> Result<Self> {
        let spec = spec.trim().trim_end_matches('/');
        // gh would take the first for an option.
        if spec.is_empty() || spec.starts_with('-') || spec.contains(|c: char| c.is_whitespace() || c.is_control()) {
            bail!("enter owner/repo or a URL");
        }
        if spec.split_once("://").is_some_and(|(scheme, rest)| scheme.starts_with("http") && rest.split('/').next().unwrap_or_default().contains('@')) {
            bail!("Leave the login out of the URL. The GitHub CLI's own login is used.");
        }
        let spec = match spec.contains(['/', ':']) {
            true => spec.to_string(),
            false => {
                let home = dirs::home_dir().ok_or_else(|| anyhow!("no home directory"))?;
                format!("{}/{spec}", gh(&home, &["api", "--hostname", "github.com", "user", "--jq", ".login"]).await?.trim())
            }
        };
        let github = match spec.contains(':') {
            true => github_repo(&spec),
            false => github_repo(&format!("https://github.com/{}", spec.trim_start_matches("www.").trim_start_matches("github.com/"))),
        };
        let name = match &github {
            Some(repo) => repo.rsplit('/').next().unwrap_or_default(),
            None if !spec.contains(':') || spec.to_lowercase().contains("://github.com/") => bail!("enter owner/repo or a URL"),
            None => spec.rsplit(['/', ':']).next().unwrap_or_default().trim_end_matches(".git"),
        };
        if name.is_empty() || name == "." || name == ".." {
            bail!("enter owner/repo or a URL");
        }
        let name = name.to_string();
        let spec = if spec.contains(':') { spec } else { github.clone().unwrap_or(spec) };
        Ok(Self { spec, github, name })
    }

    async fn is_at(&self, folder: &Path) -> bool {
        if !folder.join(".git").exists() {
            return false;
        }
        let Ok(origin) = crate::git::git(folder, &["config", "--get", "remote.origin.url"]).await else { return false };
        match &self.github {
            Some(repo) => github_repo(origin.trim()).is_some_and(|there| there.eq_ignore_ascii_case(repo)),
            None => origin.trim().trim_end_matches(".git") == self.spec.trim_end_matches(".git"),
        }
    }

    /// Clones into `parent` with the user's gh login, or finds the clone that is there. Another repository of the
    /// same name keeps its folder, and this one gets `owner-name`.
    pub async fn clone_into(&self, parent: &Path) -> Result<PathBuf> {
        let owner = self.github.as_deref().and_then(|repo| repo.split('/').next());
        for name in std::iter::once(self.name.clone()).chain(owner.map(|owner| format!("{owner}-{}", self.name))) {
            let folder = parent.join(name);
            // What it points to is somewhere else, and the user didn't choose that.
            if folder.is_symlink() {
                bail!("{} is a link to another place, so nothing is cloned there. Move it away, or open the project from its folder.", folder.display());
            }
            if self.is_at(&folder).await {
                return Ok(folder);
            }
            let free = folder.symlink_metadata().is_err() || std::fs::read_dir(&folder).is_ok_and(|mut files| files.next().is_none());
            if free {
                gh(parent, &["repo", "clone", &self.spec, &folder.to_string_lossy()]).await?;
                return Ok(folder);
            }
        }
        bail!("{} already has another folder named {}. Move it away, or open the project from its folder.", parent.display(), self.name)
    }
}

pub const PR_FIELDS: &str =
    "number,url,state,title,isDraft,mergeable,mergeStateStatus,statusCheckRollup,headRefName";

/// Recent PRs of a repo (all states), newest first. One call covers every
/// workspace branch of the repo.
pub async fn list_prs(repo: &Path) -> Result<Vec<Value>> {
    let out = gh(repo, &["pr", "list", "--state", "all", "--limit", "200", "--json", PR_FIELDS]).await?;
    Ok(serde_json::from_str(&out)?)
}

/// Open PRs to start a workspace from, newest first.
pub async fn open_prs(repo: &Path) -> Result<Vec<Value>> {
    let fields = "number,title,headRefName,baseRefName,author,isCrossRepository,updatedAt,isDraft";
    let out = gh(repo, &["pr", "list", "--state", "open", "--limit", "100", "--json", fields]).await?;
    Ok(serde_json::from_str(&out)?)
}

/// One PR's branch info, by number.
pub async fn pr_head(repo: &Path, number: u64) -> Result<Value> {
    let out = gh(repo, &["pr", "view", &number.to_string(), "--json", "number,title,headRefName,baseRefName,isCrossRepository"]).await?;
    Ok(serde_json::from_str(&out)?)
}

/// PR for the branch, or `None` if there isn't one yet.
pub async fn pr_status(wt: &Path, branch: &str) -> Result<Option<Value>> {
    match gh(wt, &["pr", "view", branch, "--json", PR_FIELDS]).await {
        Ok(out) => Ok(Some(serde_json::from_str(&out)?)),
        Err(e) if e.to_string().contains("no pull requests found") => Ok(None),
        Err(e) => Err(e),
    }
}

/// `owner/repo` of a git remote on github.com, or `None` for any other place.
pub fn github_repo(url: &str) -> Option<String> {
    let (host, path) = match url.split_once("://") {
        Some((scheme, rest)) => {
            let (host, path) = rest.split_once('/')?;
            let host = host.rsplit('@').next()?.to_ascii_lowercase();
            let known = match scheme {
                "https" | "http" | "git" => host == "github.com" || host == "www.github.com",
                "ssh" | "git+ssh" => ["github.com", "github.com:22", "ssh.github.com:443"].contains(&host.as_str()),
                _ => false,
            };
            (known, path)
        }
        // git@github.com:owner/repo
        None => {
            let (host, path) = url.split_once(':')?;
            (host.rsplit('@').next()?.eq_ignore_ascii_case("github.com"), path)
        }
    };
    let path = path.trim_matches('/');
    let (owner, name) = path.strip_suffix(".git").unwrap_or(path).split_once('/')?;
    let plain = |part: &str| !["", ".", ".."].contains(&part) && part.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    (host && plain(owner) && plain(name)).then(|| format!("{owner}/{name}"))
}

/// How long GitHub has for its answer.
pub(crate) const ANSWER: Duration = Duration::from_secs(if cfg!(test) { 5 } else { 30 });

/// Every pull request, open or closed, from the branch of this name in `repo` (`owner/repo` on github.com), as GitHub
/// has it right now. An error means that nothing is known.
pub async fn prs_of_branch(cwd: &Path, repo: &str, branch: &str) -> Result<Vec<Value>> {
    let owner = repo.split('/').next().unwrap_or_default();
    let (path, head) = (format!("repos/{repo}/pulls"), format!("head={owner}:{branch}"));
    let args = ["api", "--hostname", "github.com", "-X", "GET", &path, "-f", &head, "-f", "state=all", "-f", "per_page=100"];
    let out = tokio::time::timeout(ANSWER, gh(cwd, &args)).await.map_err(|_| anyhow!("GitHub didn't answer"))??;
    serde_json::from_str(&out).context("GitHub's answer can't be read")
}

/// `owner/repo` and number from a PR URL like https://github.com/o/r/pull/12.
fn parse_pr_url(url: &str) -> Option<(String, u64)> {
    let rest = url.split("github.com/").nth(1)?;
    let parts: Vec<&str> = rest.split('/').collect();
    let number = parts.get(3)?.parse().ok()?;
    Some((format!("{}/{}", parts.first()?, parts.get(1)?), number))
}

async fn api(cwd: &Path, path: &str) -> Result<Value> {
    // "full" media type: bodies come pre-rendered as body_html, with images
    // on private repos rewritten to short-lived signed URLs.
    let out = gh(cwd, &["api", path, "-H", "Accept: application/vnd.github.full+json"]).await?;
    Ok(serde_json::from_str(&out)?)
}

/// Everything the PR view needs: the PR (with rendered description), its
/// conversation (comments, reviews, inline review comments) and checks.
pub async fn pr_details(wt: &Path, branch: &str) -> Result<Value> {
    let summary = pr_status(wt, branch).await?.ok_or_else(|| anyhow::anyhow!("no pull request for this branch"))?;
    let url = summary["url"].as_str().unwrap_or_default();
    let (repo, n) = parse_pr_url(url).ok_or_else(|| anyhow::anyhow!("unexpected PR URL {url}"))?;
    let paths = [
        format!("repos/{repo}/pulls/{n}"),
        format!("repos/{repo}/issues/{n}/comments?per_page=100"),
        format!("repos/{repo}/pulls/{n}/reviews?per_page=100"),
        format!("repos/{repo}/pulls/{n}/comments?per_page=100"),
    ];
    let (pull, comments, reviews, review_comments) =
        tokio::join!(api(wt, &paths[0]), api(wt, &paths[1]), api(wt, &paths[2]), api(wt, &paths[3]));
    Ok(serde_json::json!({
        "repo": repo,
        "pull": pull?,
        "comments": comments.unwrap_or_default(),
        "reviews": reviews.unwrap_or_default(),
        "reviewComments": review_comments.unwrap_or_default(),
        "checks": summary["statusCheckRollup"],
    }))
}

/// The address of an image at GitHub, the only place that gets the user's token.
fn image_url(url: &str) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(url).context("not an image address")?;
    let host = url.host_str().unwrap_or_default();
    let github = host == "github.com" || host.ends_with(".githubusercontent.com");
    anyhow::ensure!(url.scheme() == "https" && github && url.port().is_none(), "only images on GitHub are loaded");
    Ok(url)
}

/// Fetch an image from GitHub as a data URL, authenticated with the user's
/// GitHub token (needed for images in private repositories).
pub async fn fetch_image(url: &str) -> Result<String> {
    use base64::Engine;
    let url = image_url(url)?;
    let token = tokio_command("gh").args(["auth", "token", "--hostname", "github.com"]).envs(NO_QUESTIONS).stdin(Stdio::null()).output().await;
    let token = token.map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string()).unwrap_or_default();
    let mut cmd = tokio_command("curl");
    // The login goes through stdin: every process on this Mac can read the arguments of another one.
    cmd.args(["-sSfL", "--proto", "=https", "--max-time", "30", "-w", "\n%{content_type}", "-H", "@-", "--", url.as_str()]);
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn()?;
    let mut stdin = child.stdin.take().context("curl has no stdin")?;
    if !token.is_empty() {
        stdin.write_all(format!("Authorization: token {token}\n").as_bytes()).await?;
    }
    drop(stdin);
    let out = child.wait_with_output().await?;
    if !out.status.success() {
        bail!("couldn't load image ({})", scrub(String::from_utf8_lossy(&out.stderr).trim()));
    }
    // Body, then "\n<content-type>" appended by -w.
    let split = out.stdout.iter().rposition(|b| *b == b'\n').unwrap_or(out.stdout.len());
    let (body, ctype) = out.stdout.split_at(split);
    let ctype = String::from_utf8_lossy(ctype).trim().split(';').next().unwrap_or("").to_string();
    let ctype = if ctype.starts_with("image/") { ctype } else { "image/png".into() };
    Ok(format!("data:{ctype};base64,{}", base64::engine::general_purpose::STANDARD.encode(body)))
}

pub async fn create_pr(wt: &Path, base: &str, title: &str, body: &str) -> Result<String> {
    let out = gh(wt, &["pr", "create", "--base", base, "--title", title, "--body", body]).await?;
    Ok(out.lines().last().unwrap_or("").trim().to_string())
}

pub async fn merge_pr(wt: &Path, branch: &str) -> Result<()> {
    gh(wt, &["pr", "merge", branch, "--squash"]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tests put a program in the place of `gh` for one repository; what it is asked and answers is up to them.
    pub(super) fn program(cwd: &Path) -> String {
        let own = cwd.join(".git/fake-gh");
        if own.exists() { own.to_string_lossy().into() } else { "gh".into() }
    }

    #[test]
    fn knows_a_repository_on_github_by_its_url() {
        for url in [
            "https://github.com/o/r.git", "https://github.com/o/r", "https://GitHub.com/o/r/", "https://me:secret@github.com/o/r.git",
            "git@github.com:o/r.git", "github.com:o/r", "ssh://git@github.com/o/r.git", "ssh://git@ssh.github.com:443/o/r.git",
        ] {
            assert_eq!(github_repo(url).as_deref(), Some("o/r"), "{url}");
        }
        for url in [
            "/home/me/github.com/o/r", "../r.git", "https://gitlab.com/o/r.git", "https://github.com.example.com/o/r", "https://github.com@example.com/o/r",
            "https://example.com/github.com/o/r", "git@work:o/r.git", "file://github.com/o/r", "https://github.com/o", "https://github.com/o/r/x",
            "https://github.com/o/..", "https://github.com/o/r?x=y", "https://github.com:8443/o/r", "",
        ] {
            assert_eq!(github_repo(url), None, "{url}");
        }
    }

    #[test]
    fn a_refusal_is_told_from_everything_else() {
        let refused = |said: &str| is_refused(&failure(said));
        for said in [
            "To get started with GitHub CLI, please run:  gh auth login", "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
            "HTTP 401: Bad credentials (https://api.github.com/graphql)", "fatal: Authentication failed for 'https://github.com/o/r.git/'",
        ] {
            assert_eq!(failure(said).to_string(), SIGNED_OUT, "{said}");
        }
        for said in [
            "GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)", "remote: Repository not found.", "remote: Permission to o/r.git denied to me.",
            "GraphQL: Resource protected by organization SAML enforcement.", "git@github.com: Permission denied (publickey).", "GraphQL: Resource not accessible by personal access token",
        ] {
            assert!(refused(said) && failure(said).to_string().ends_with(said), "{said}");
        }
        for said in [
            "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com", "error connecting to api.github.com", "gh: API rate limit exceeded (HTTP 403)",
            "no pull requests found for branch \"x\"", "! [rejected] main -> main (non-fast-forward)", "GitHub didn't answer",
        ] {
            assert!(!refused(said) && failure(said).to_string() == said, "{said}");
        }
    }

    #[test]
    fn no_login_is_shown() {
        let token = format!("gho_{}", "a1B2".repeat(9));
        let said = format!("fatal: unable to access 'https://me:{token}@github.com/o/r.git/': x@y {token}. See https://a@b.c");
        assert_eq!(scrub(&said), "fatal: unable to access 'https://github.com/o/r.git/': x@y [token]. See https://b.c");
        assert_eq!(scrub("git@github.com:o/r.git"), "git@github.com:o/r.git");
    }

    #[test]
    fn the_token_goes_to_github_only() {
        for url in ["https://github.com/user-attachments/assets/1", "https://private-user-images.githubusercontent.com/1.png?jwt=x"] {
            assert!(image_url(url).is_ok(), "{url}");
        }
        for url in [
            "http://github.com/a.png", "https://evil.com#.githubusercontent.com/", "https://github.com@evil.com/a.png", "https://evilgithubusercontent.com/a.png",
            "https://github.com:8443/a.png", "file:///etc/passwd", "-o/tmp/x", "",
        ] {
            assert!(image_url(url).is_err(), "{url}");
        }
    }

    #[tokio::test]
    async fn what_can_be_cloned() {
        for (spec, github, name) in [
            ("acme/api", Some("acme/api"), "api"), (" https://github.com/acme/api.git ", Some("acme/api"), "api"), ("git@github.com:acme/api.git", Some("acme/api"), "api"),
            ("github.com/acme/api", Some("acme/api"), "api"), ("acme/.github", Some("acme/.github"), ".github"), ("https://git.acme.test/team/api.git", None, "api"),
        ] {
            let source = CloneSource::parse(spec).await.unwrap();
            assert_eq!((source.github.as_deref(), source.name.as_str()), (github, name), "{spec}");
        }
        for spec in ["", "--upload-pack=x", "acme/api --x", "../etc", "acme/..", "https://github.com/acme/api/tree/main", "https://me:secret@github.com/acme/api", "https://git.acme.test/.."] {
            let refused = CloneSource::parse(spec).await.unwrap_err().to_string();
            assert!(!refused.contains("secret"), "{spec}");
        }
    }

    #[test]
    fn parses_pr_urls() {
        assert_eq!(parse_pr_url("https://github.com/o/r/pull/12"), Some(("o/r".into(), 12)));
        assert_eq!(parse_pr_url("https://example.com/x"), None);
    }
}
