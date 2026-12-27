#!/usr/bin/env python3
"""Does archiving in the packaged app 0.13.0 keep the workspace's folder? TEMPORARY.

For a throwaway GitHub-hosted Mac only: it replaces /Applications/Suneiro.app and the
app's data. Everything is done in the app's window: real clicks and keys, found by
reading the screen. The app's database is only read, to know when a step is done.
The addresses of the cloud, of error reports and of the models lead nowhere, so no
model is asked.

  run.py before-tag   app/target/release/bundle/macos/Suneiro.app is put over v0.12.1
  run.py published    v0.12.1 updates itself from the published release
"""
import difflib, hashlib, json, os, pathlib, plistlib, re, shutil, sqlite3, subprocess, sys, time, traceback

OLD, NEW = "0.12.1", "0.13.0"
HEAD = os.environ.get("HEAD_SHA", "")
BLOCKED = ["cloud.suneiro.com", "api.cloud.suneiro.com", "us.i.posthog.com", "api.anthropic.com", "api.openai.com", "chatgpt.com"]
UPDATES = ["github.com"]
BUNDLE = "com.suneiro.desktop"
HOME = pathlib.Path.home()
APP = pathlib.Path("/Applications/Suneiro.app")
DATA = HOME / "Library/Application Support/com.suneiro.desktop"
DB = DATA / "suneiro.sqlite"
WORK = pathlib.Path(os.environ.get("RUNNER_TEMP", "/nonexistent")) / "archive-proof"
OUT = pathlib.Path("out").resolve()
HELPER = WORK / "helper"
REPO = HOME / "proof/shop"
FOUR = {".env": "ignored .env", "local.sqlite": "ignored database", "app.txt": "uncommitted change", "new.txt": "untracked file"}
REPORT, FACTS = [], []


def sh(*cmd, timeout=60, check=True, **kw):
    cmd = [str(c) for c in cmd]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, **kw)
    except subprocess.TimeoutExpired:
        r = subprocess.CompletedProcess(cmd, 124, "", f"no answer in {timeout}s")
    if check and r.returncode:
        raise RuntimeError(f"{cmd[:3]} failed ({r.returncode}): {r.stderr.strip()[-500:]}")
    return r


def log(text):
    print(f"[{time.strftime('%H:%M:%S')}] {text}", flush=True)


def fact(text):
    FACTS.append(text)
    log(text)


def gate(part, label, ok, evidence):
    REPORT.append({"part": part, "label": label, "ok": bool(ok), "evidence": evidence})
    log(f"{'ok ' if ok else 'RED'} {part}: {label} ({evidence})")


def until(ready, seconds, step=0.5):
    end = time.time() + seconds
    while time.time() < end:
        value = ready()
        if value:
            return value
        time.sleep(step)
    return None


# ---- network ----
HOSTS_ORIGINAL = None


def block(names):
    global HOSTS_ORIGINAL
    if HOSTS_ORIGINAL is None:
        HOSTS_ORIGINAL = pathlib.Path("/etc/hosts").read_text()
    lines = "".join(f"127.0.0.1 {n}\n::1 {n}\n" for n in names)
    sh("sudo", "tee", "/etc/hosts", input=HOSTS_ORIGINAL.rstrip("\n") + "\n" + lines)
    sh("sudo", "dscacheutil", "-flushcache", check=False)
    sh("sudo", "killall", "-HUP", "mDNSResponder", check=False)
    time.sleep(2)
    for name in names:
        if sh("curl", "-s", "--max-time", "5", f"https://{name}/", check=False).returncode == 0:
            raise RuntimeError(f"{name} is still reachable")


# ---- app ----
def version():
    try:
        return plistlib.loads((APP / "Contents/Info.plist").read_bytes())["CFBundleShortVersionString"]
    except Exception:
        return None


def pids():
    return sh("pgrep", "-f", f"^{APP}/Contents/MacOS/", check=False).stdout.split()


def signature():
    text = sh("codesign", "-dvvv", APP, check=False)
    team = re.search(r"TeamIdentifier=(\w+)$", text.stdout + text.stderr, re.M)
    return team and team.group(1)


def download(v):
    dmg = WORK / f"{v}.dmg"
    sh("curl", "-fsSL", "--retry", "3", "-o", dmg,
       f"https://github.com/steebchen/suneiro/releases/download/v{v}/Suneiro_{v}_universal.dmg", timeout=180)
    mount = WORK / "mount"
    sh("hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg, timeout=120)
    sh("ditto", mount / "Suneiro.app", WORK / v / "Suneiro.app")
    sh("hdiutil", "detach", mount, check=False)
    return WORK / v / "Suneiro.app"


def install(source):
    shutil.rmtree(APP, ignore_errors=True)
    sh("ditto", source, APP)


def launch():
    output = OUT / "app-output.txt"
    sh("open", "-a", APP, "--stdout", output, "--stderr", output)
    if not until(pids, 20):
        raise RuntimeError("the app did not start")


def quit_app():
    sh(HELPER, "quit", BUNDLE, check=False)
    until(lambda: not pids(), 15)
    for pid in pids():
        sh("kill", "-9", pid, check=False)
    until(lambda: not pids(), 5)
    time.sleep(1)


# ---- screen ----
SHOTS = 0


def flat(text):
    return re.sub(r"\s", "", text).lower()


def screen(name, wanted=None, seconds=1):
    """A numbered screenshot, retaken until `wanted(lines)` gives something. Returns that, or None."""
    global SHOTS
    SHOTS += 1
    path = OUT / f"{SHOTS:02d}-{re.sub(r'[^A-Za-z0-9.]+', '-', name)}.png"  # an artifact takes no colon

    def look():
        if sh("screencapture", "-x", path, check=False).returncode or not path.exists():
            return None
        lines = json.loads(sh(HELPER, "ocr", path).stdout)
        return lines if wanted is None else wanted(lines)
    return until(look, seconds)


def line(text, left=0.0, right=1.0, exact=False, top=0.04):
    """Finds the line with this text between two edges of the screen, also when one letter was misread."""
    want = flat(text)

    def find(lines):
        inside = [x for x in lines if left <= x["x"] <= right and x["y"] > top]
        for x in inside:
            if flat(x["text"]) == want or (not exact and want in flat(x["text"])):
                return x
        close = [(difflib.SequenceMatcher(None, flat(x["text"]), want).ratio(), i) for i, x in enumerate(inside)]
        best = max(close, default=(0, 0))
        return inside[best[1]] if best[0] >= 0.8 else None
    return find


def click(name, wanted, seconds=20, button="click", required=True):
    at = screen(name, wanted, seconds)
    if not at:
        if required:
            raise RuntimeError(f"not found on the screen: {name}; see the last screenshot")
        return None
    sh(HELPER, button, at["x"], at["y"])
    return at


# ---- what the app has stored (read only) ----
def rows(sql, *args):
    if not DB.exists():
        return []
    con = sqlite3.connect(f"file:{str(DB).replace(' ', '%20')}?mode=ro", uri=True, timeout=15)
    con.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in con.execute(sql, args)]
    finally:
        con.close()


def workspace(ws):
    return rows("SELECT * FROM workspaces WHERE id = ?", ws)[0]


def reached(ws, status, seconds):
    return until(lambda: workspace(ws)["status"] == status, seconds, 0.2) is not None


# ---- the folder ----
def git(at, *args):
    r = sh("git", "-C", at, *args, check=False)
    return r.stdout if r.returncode == 0 else f"git: {r.stderr.strip()}"


def fill(path):
    """The four kinds of work of the task. `app.txt` and `.gitignore` are committed."""
    (path / ".env").write_text("SECRET=only in this folder\n")
    con = sqlite3.connect(path / "local.sqlite")
    con.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT)")
    con.executemany("INSERT INTO orders (note) VALUES (?)", [(f"order {i}",) for i in range(500)])
    con.commit()
    con.close()
    (path / "app.txt").write_text("one\nchanged and not committed\n")
    (path / "new.txt").write_text("new and not added\n")
    status = git(path, "status", "--porcelain", "--ignored")
    if sorted(status.splitlines()) != sorted([" M app.txt", "?? new.txt", "!! .env", "!! local.sqlite"]):
        raise RuntimeError(f"not the four kinds of files: {status}")


def look_at(path):
    """Every file with content, size, time of change and inode, and what git says. A copy would have another inode."""
    found = {}
    if path.exists():
        for f in sorted(path.rglob("*")):
            if f.is_file() and f.name != ".git":
                s = f.lstat()
                found[str(f.relative_to(path))] = [hashlib.sha256(f.read_bytes()).hexdigest(), s.st_size, s.st_mtime_ns, s.st_ino]
    return {"files": found, "git": git(path, "status", "--porcelain=v2", "--branch", "--ignored"), "stash": git(REPO, "stash", "list")}


def content(seen):
    return {name: seen["files"].get(name, [None])[0] for name in FOUR}


def orders(path):
    con = sqlite3.connect(f"file:{path / 'local.sqlite'}?mode=ro", uri=True)
    try:
        return con.execute("SELECT count(*), min(note), max(note) FROM orders").fetchone()
    finally:
        con.close()


def same(part, when, path, before):
    now = look_at(path)
    (OUT / f"files-{len(REPORT):02d}-{part}-{when}.json".replace(" ", "-").replace(",", "")).write_text(json.dumps({"before": before, "now": now}, indent=1))
    for name, kind in FOUR.items():
        a, b = before["files"][name], now["files"].get(name)
        gate(part, f"{when}: {kind} `{name}`", a == b,
             f"sha256 {a[0][:16]} before, {b[0][:16] if b else 'MISSING'} now; size, time and inode {'the same' if a == b else 'not the same'}")
    gate(part, f"{when}: every file in the folder, `git status` and the stashes", now == before,
         f"{len(now['files'])} files; {len(before['files'])} before")
    if (path / "local.sqlite").exists():
        gate(part, f"{when}: the local database opens", orders(path)[0] == 500, f"{orders(path)}")


# ---- the data of the old version ----
def stored():
    """Every row that the old version wrote, by table."""
    con = sqlite3.connect(f"file:{str(DB).replace(' ', '%20')}?mode=ro", uri=True, timeout=15)
    con.row_factory = sqlite3.Row
    try:
        tables = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        return {t: [dict(r) for r in con.execute(f'SELECT * FROM "{t}"')] for t in tables}
    finally:
        con.close()


def migrated(part, before):
    """The new version must keep all rows of the old one. Settings may get new values, but none may go."""
    now = stored()
    check = rows("PRAGMA integrity_check")
    gate(part, "The database is whole", check == [{"integrity_check": "ok"}], f"{check}")
    for table, old in before.items():
        new = now.get(table)
        if table == "settings":
            left = {r["key"]: r["value"] for r in new or []}
            missing = [r["key"] for r in old if r["key"] not in left]
            changed = [r["key"] for r in old if left.get(r["key"]) != r["value"]]
            gate(part, "Every setting is still there", new is not None and not missing, f"{len(old)} before, missing: {missing}, other value: {changed}")
            continue
        lost = [r for r in old if not any(all(n.get(k) == v for k, v in r.items()) for n in new or [])]
        gate(part, f"Table {table}: every row is still there, unchanged", new is not None and not lost, f"{len(old)} before, {len(new or [])} now, lost or changed: {len(lost)}")
    fact(f"Tables that v{NEW} added: {', '.join(sorted(set(now) - set(before))) or 'none'}.")


# ---- steps in the window ----
def add_repository(part):
    click(f"{part}: Add repository", line("Add repository", 0.3, 1.0), 45)
    click(f"{part}: Open project", line("Open project", 0.2, 1.0), 10)
    time.sleep(3)
    screen(f"{part}: folder dialog")
    sh(HELPER, "key", 5, "cmd", "shift")  # Go to folder
    time.sleep(2)
    sh(HELPER, "type", str(REPO))
    time.sleep(2)
    screen(f"{part}: folder typed")
    sh(HELPER, "key", 36)
    time.sleep(2)
    sh(HELPER, "key", 36)
    repo = until(lambda: rows("SELECT id, path FROM repos"), 20)
    if not repo:
        screen(f"{part}: no repository")
        raise RuntimeError("the repository was not added through the window")
    fact(f"The repository was added in the window: {repo[0]['path']}.")


def create(part):
    """The start button of the dialog that the app opens. Returns the new workspace."""
    button = "Create task" if part == OLD else "Start on this Mac"
    before = {r["id"] for r in rows("SELECT id FROM workspaces")}
    click(f"{part}: {button}", line(button, 0.3, 1.0), 20)
    new = until(lambda: [r for r in rows("SELECT * FROM workspaces") if r["id"] not in before], 20)
    if not new or not reached(new[0]["id"], "ready", 60):
        raise RuntimeError(f"no ready workspace: {rows('SELECT * FROM workspaces')}")
    time.sleep(6)
    ws = workspace(new[0]["id"])
    screen(f"{part}: created", line(shown(ws), 0, 0.28), 15)
    log(f"workspace {ws['name']} at {ws['path']}, branch {ws['branch']}")
    return ws


def shown(ws):
    return ws["title"] or ws["name"]


def archive(part, ws):
    """Right click on the workspace in the sidebar, then Archive in the menu."""
    click(f"{part}: in the sidebar", line(shown(ws), 0, 0.28), 20, "rightclick")
    click(f"{part}: menu", line("Archive", 0, 0.6, exact=True), 10)
    done = reached(ws["id"], "archived", 30)
    time.sleep(3)
    gone = screen(f"{part}: archived", lambda lines: not line(shown(ws), 0, 0.28)(lines), 15)
    now = workspace(ws["id"])
    gate(part, "Archived with a click in the app", done and now["archived_at"] and gone, f"status {now['status']}, no longer in the sidebar: {bool(gone)}")


def restore(part, ws, seconds=30, required=True):
    """Home, Archived, Restore on the workspace's row."""
    click(f"{part}: Home", line("Home", 0, 0.28), 30)
    click(f"{part}: Archived", line("Archived", 0.5, 1.0), 10)

    def button(lines):
        row = line(shown(ws), 0.28, 0.85)(lines)
        near = [x for x in lines if row and flat(x["text"]).endswith("restore") and x["x"] > 0.8 and abs(x["y"] - row["y"]) < 0.045]
        return min(near, key=lambda x: abs(x["y"] - row["y"])) if near else None
    click(f"{part}: Restore", button, 15)
    back = reached(ws["id"], "ready", seconds)
    if required:
        listed = screen(f"{part}: restored", line(shown(ws), 0, 0.28), 20)
        gate(part, "Restored with a click in the app", back and workspace(ws["id"])["archived_at"] is None and listed,
             f"status {workspace(ws['id'])['status']}, in the sidebar again: {bool(listed)}")
    return back


def update_itself():
    """The installed v0.12.1 finds, downloads and installs the published release."""
    block(BLOCKED)
    for attempt in range(1, 4):
        launch()
        if until(lambda: version() == NEW and pids(), 90, 1):
            time.sleep(8)
            screen("updated itself")
            quit_app()
            return attempt
        quit_app()
    return None


def main():
    published = sys.argv[1] == "published"
    latest = json.loads(sh("curl", "-fsSL", "https://github.com/steebchen/suneiro/releases/latest/download/latest.json").stdout)["version"].lstrip("v")
    fact(f"Newest published release: {latest}.")
    if latest != (NEW if published else OLD):
        raise RuntimeError("not the expected newest release for this way")
    sh("swiftc", "-O", pathlib.Path(__file__).with_name("helper.swift"), "-o", HELPER, timeout=300)
    fact(f"macOS {sh('sw_vers', '-productVersion').stdout.strip()}, {os.uname().machine}.")
    for path in [APP, DATA]:
        if path.exists():
            raise RuntimeError(f"{path} exists: not a clean Mac")
    old = download(OLD)
    new = None if published else pathlib.Path("app/target/release/bundle/macos/Suneiro.app").resolve()
    block(BLOCKED + UPDATES)
    fact(f"Not reachable during the test: {', '.join(BLOCKED)}; github.com until the update.")

    REPO.mkdir(parents=True)
    sh("git", "init", "-q", "-b", "main", REPO)
    for key, value in [("user.name", "Made Up"), ("user.email", "made-up@suneiro.invalid")]:
        sh("git", "-C", REPO, "config", key, value)
    (REPO / ".gitignore").write_text(".env\n*.sqlite\n")
    (REPO / "app.txt").write_text("one\n")
    sh("git", "-C", REPO, "add", ".")
    sh("git", "-C", REPO, "commit", "-qm", "first")

    # The released v0.12.1 first: it loses files, so the same checks have to turn red there.
    part = f"{OLD} (must lose files)"
    install(old)
    team = signature()
    fact(f"Installed the released v{version()}, team {team}.")
    launch()
    add_repository(OLD)
    first = create(OLD)
    folder = pathlib.Path(first["path"])
    fill(folder)
    before = look_at(folder)
    archive(part, first)
    gate(part, "The folder is gone after archiving", not folder.exists(), f"exists: {folder.exists()}")
    restore(part, first)
    after = content(look_at(folder))
    lost = [n for n in FOUR if after[n] != content(before)[n]]
    gate(part, "After restoring exactly the two ignored files are lost, so the check can fail", lost == [".env", "local.sqlite"], f"lost: {lost}")
    (folder / "new.txt").write_text("left in the archive of the old version\n")
    archive(part, first)  # stays archived for the new version
    quit_app()
    data = stored()
    fact(f"Data folder made by the released v{OLD}: " + ", ".join(f"{t} {len(r)}" for t, r in data.items() if r) + ".")

    # 0.13.0 over it, with the same data.
    if published:
        attempt = update_itself()
        accepted = sh("spctl", "-a", "-vv", APP, check=False).stderr.strip().replace("\n", "; ")
        gate("update", f"v{OLD} updated itself to the published v{NEW}", attempt, f"attempt {attempt}, now {version()}")
        if not attempt:  # the archive checks still have to say something about the released build
            quit_app()
            install(download(NEW))
            accepted = sh("spctl", "-a", "-vv", APP, check=False).stderr.strip().replace("\n", "; ")
            fact(f"The app did not update itself; the published v{NEW} was installed from its installer instead.")
        gate("update", "Signed by the same team and accepted by macOS", signature() == team and "accepted" in accepted, accepted)
        new = WORK / NEW / "Suneiro.app"
        sh("ditto", APP, new)
        block(BLOCKED + UPDATES)
    else:
        install(new)
    binary = next((APP / "Contents/MacOS").glob("suneiro-desktop"), None) or next((APP / "Contents/MacOS").iterdir())
    fact(f"Installed v{version()}{' (published)' if published else f', built here from {HEAD}, unsigned'}; {binary.name} sha256 {hashlib.sha256(binary.read_bytes()).hexdigest()}.")
    if version() != NEW:
        raise RuntimeError(f"not {NEW}: {version()}")

    part = NEW
    launch()
    home = screen(f"{part}: started on the data of {OLD}", line("Home", 0, 0.28), 45)
    gate(part, f"The app starts on the data folder of v{OLD} and shows its window", home and pids(), f"processes: {len(pids())}, sidebar read: {bool(home)}")
    time.sleep(5)
    migrated(part, data)
    click(f"{part}: Home", line("Home", 0, 0.28), 45)
    sh(HELPER, "key", 45, "cmd")  # File, New Workspace
    ws = create(part)
    folder = pathlib.Path(ws["path"])
    fill(folder)
    before = look_at(folder)
    fact("In the folder before archiving: " + "; ".join(f"{n} {before['files'][n][0]}" for n in FOUR))
    archive(part, ws)
    same(part, "archived", folder, before)
    marker = pathlib.Path(git(folder, "rev-parse", "--absolute-git-dir").strip()) / "suneiro-archived"
    gate(part, "archived: git's folder of this worktree names the workspace", marker.exists() and marker.read_text() == ws["id"], f"{marker.exists()}")
    quit_app()
    launch()
    screen(f"{part}: started again", line("Home", 0, 0.28), 45)
    time.sleep(5)
    same(part, "archived, app started again", folder, before)
    restore(part, ws)
    time.sleep(3)
    same(part, "restored", folder, before)

    part = f"archived by {OLD}, restored by {NEW}"
    restore(part, first, 60)
    path = pathlib.Path(first["path"])
    got = ((path / "app.txt").read_text(), (path / "new.txt").read_text())
    gate(part, "The uncommitted change and the untracked file come back from the stash", got == ("one\nchanged and not committed\n", "left in the archive of the old version\n"), f"{got}")

    # The way back: what the old version does with a workspace that the new one archived.
    part = f"back to {OLD}"
    before = look_at(folder)
    archive(part, ws)
    quit_app()
    install(old)
    launch()
    back = restore(part, ws, 8, required=False)
    screen(f"{part}: refused")
    gate(part, f"v{OLD} refuses to restore it", not back and workspace(ws["id"])["status"] == "archived", f"status {workspace(ws['id'])['status']}")
    same(part, f"refused by {OLD}", folder, before)
    quit_app()
    install(new)
    launch()
    restore(part, ws)
    same(part, f"restored by {NEW}", folder, before)
    quit_app()


def finish(problem):
    red = [r for r in REPORT if not r["ok"]]
    verdict = "NOT POSSIBLE" if problem else "FAIL" if red else "PASS"
    text = [f"# ARCHIVE PROOF: {verdict}", "", f"Way: {sys.argv[1]}, head {HEAD}", ""]
    if problem:
        text += ["```", problem, "```", ""]
    text += ["| Part | Check | Result | Evidence |", "| --- | --- | --- | --- |"]
    text += [f"| {r['part']} | {r['label']} | {'ok' if r['ok'] else '**RED**'} | {str(r['evidence']).replace('|', '/')} |" for r in REPORT]
    text += ["", "Facts:", ""] + [f"- {f}" for f in FACTS]
    text = "\n".join(text) + "\n"
    (OUT / "report.md").write_text(text)
    (OUT / "report.json").write_text(json.dumps({"verdict": verdict, "checks": REPORT, "facts": FACTS}, indent=1))
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(text)
    print(text, flush=True)
    return verdict


if __name__ == "__main__":
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        sys.exit("Only for a throwaway GitHub-hosted Mac: this replaces the app and its data.")
    OUT.mkdir(exist_ok=True)
    WORK.mkdir(parents=True, exist_ok=True)
    problem = None
    try:
        main()
    except Exception:
        problem = traceback.format_exc()
        try:
            screen("stopped here")
        except Exception as e:
            log(f"no last screenshot: {e}")
    finally:
        if HOSTS_ORIGINAL is not None:
            sh("sudo", "tee", "/etc/hosts", input=HOSTS_ORIGINAL, check=False)
    sys.exit(0 if finish(problem) == "PASS" else 1)
