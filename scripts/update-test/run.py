#!/usr/bin/env python3
"""Update test v0.12.0 -> 0.12.1 for a throwaway GitHub-hosted Mac. TEMPORARY.

Refuses to run anywhere else: it replaces /Applications/Suneiro.app, the app's data
and the default keychain. All data and logins are made up. Both cloud addresses (and
error reports) point at this Mac, where a recorder notes who was called and hangs up
before TLS, so no request leaves the runner.

  run.py before-tag   app/target/release/bundle/macos/Suneiro.app is put over v0.12.0
  run.py published    v0.12.0 updates itself from the published release
"""
import base64, hashlib, http.server, json, os, pathlib, plistlib, re, shutil, socket
import sqlite3, subprocess, sys, threading, time, traceback, uuid

OLD, NEW, EARLIER = "0.12.0", "0.12.1", "0.11.0"
HEAD = os.environ.get("HEAD_SHA", "")
STAGING, PROD = "https://cloud.suneiro.com", "https://api.cloud.suneiro.com"
CLOUD_HOSTS = ["cloud.suneiro.com", "api.cloud.suneiro.com"]
ALWAYS_BLOCKED = CLOUD_HOSTS + ["us.i.posthog.com"]
SERVICE, BUNDLE = "com.suneiro.desktop.cloud", "com.suneiro.desktop"
HOME = pathlib.Path.home()
APP = pathlib.Path("/Applications/Suneiro.app")
DATA = HOME / "Library/Application Support/com.suneiro.desktop"
DB = DATA / "suneiro.sqlite"
WORK = pathlib.Path(os.environ.get("RUNNER_TEMP", "/nonexistent")) / "update-test"
OUT = pathlib.Path("out").resolve()
KEYCHAIN, PASSWORD = HOME / "Library/Keychains/update-test.keychain-db", "made-up"
SUBJECT = "user_made_up"
PORT = 18433
LOOPBACK = f"http://127.0.0.1:{PORT}"
SINK_LOG = WORK / "sink.jsonl"
HELPER = WORK / "helper"
REPO, TREE = HOME / "update-test/falcon-repo", HOME / "update-test/falcon-tree"


# ---- recorder on port 443 (runs as root) ----
def sink(log):
    def serve(family, address):
        server = socket.socket(family, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((address, 443))
        server.listen(64)
        while True:
            peer, _ = server.accept()
            peer.settimeout(2)
            hello = b""
            try:
                while len(hello) < 5 or len(hello) < 5 + int.from_bytes(hello[3:5], "big"):
                    part = peer.recv(65535)
                    if not part:
                        break
                    hello += part
            except OSError:
                pass
            peer.close()
            name = re.search(rb"(?:[a-z0-9-]+\.)+(?:com|io)", hello)
            with open(log, "a") as f:
                f.write(json.dumps({"host": name.group().decode() if name else "?", "at": time.time()}) + "\n")

    threading.Thread(target=serve, args=(socket.AF_INET6, "::1"), daemon=True).start()
    serve(socket.AF_INET, "127.0.0.1")


# ---- small tools ----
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


def until(ready, seconds, step=1.0):
    end = time.time() + seconds
    while time.time() < end:
        value = ready()
        if value:
            return value
        time.sleep(step)
    return None


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def digest(text):
    return b64(hashlib.sha256(text.encode()).digest())


def namespace(endpoint):  # auth.rs `key`
    return digest(f"ploy-auth\n{endpoint}")


def fingerprint(endpoint):  # auth.rs `fingerprint`
    return digest(f"{namespace(endpoint)}\n{SUBJECT}")


def jwt(expires, n):
    return ".".join([b64(b'{"alg":"none"}'), b64(json.dumps({"exp": expires, "n": n}).encode()), "made-up"])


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
        found = {a[4][0] for a in socket.getaddrinfo(name, 443)}
        if not found <= {"127.0.0.1", "::1"}:
            raise RuntimeError(f"{name} is not blocked: {found}")


def called():
    if not SINK_LOG.exists():
        return []
    return [json.loads(line)["host"] for line in SINK_LOG.read_text().splitlines()]


PAUSE_LIMIT = 10  # connection attempts of a signed-in app in 30 s; with pauses of 1, 2, 4, 8 s it needs about 6


def attempts(host, start, seconds=30):
    """When the app tried to reach the host, in seconds from its first attempt after `start`. Waits for the whole window."""
    def times():
        lines = SINK_LOG.read_text().splitlines() if SINK_LOG.exists() else []
        return [c["at"] for c in map(json.loads, lines) if c["host"] == host and c["at"] >= start]
    if not until(times, 20):
        return []
    first = times()[0]
    time.sleep(max(0, first + seconds - time.time()))
    return [round(at - first, 1) for at in times() if at <= first + seconds]


# ---- a made-up cloud on this Mac, so signed releases write their own keychain entry ----
class FakeCloud(http.server.BaseHTTPRequestHandler):
    issued, seen, last = 0, [], 0.0  # seen: (app version, method, path, refresh token)

    def log_message(self, *_):
        pass

    def answer(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        FakeCloud.last = time.time()

    def do_GET(self):
        path = self.path.split("?")[0]
        FakeCloud.seen.append((version(), "GET", path, None))
        body = {"/v1/capabilities": {"repositories": [], "features": {}}, "/v1/tasks": {"tasks": []}}.get(path)
        self.answer(200 if body else 404, body or {})

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        token = data.get("refresh_token")
        app = version()
        FakeCloud.seen.append((app, "POST", self.path, token))
        if self.path != "/_ploy/auth/token" or token != f"made-up-refresh-{FakeCloud.issued}":
            return self.answer(401, {})
        FakeCloud.issued += 1
        n = FakeCloud.issued
        lifetime = 45 if app == EARLIER else 10 * 365 * 86400  # the next version has to refresh at once
        self.answer(200, {"session": {
            "accessToken": jwt(int(time.time()) + lifetime, n), "refreshToken": f"made-up-refresh-{n}"}})


def refreshed(app):
    """The refresh tokens this version presented; it is done when nothing came for 5 s."""
    return [s[3] for s in FakeCloud.seen if s[0] == app and s[1] == "POST"] if time.time() - FakeCloud.last > 5 else []


# ---- keychain ----
def entries():
    """Accounts of the app's keychain service with their attributes. Never reads a secret."""
    found = {}
    for item in re.split(r"(?m)^keychain: ", sh("security", "dump-keychain", KEYCHAIN).stdout):
        if f'"svce"<blob>="{SERVICE}"' in item:
            found[re.search(r'"acct"<blob>="([^"]*)"', item).group(1)] = item
    return found


def add_entry(endpoint, credential, partition):
    account = namespace(endpoint)
    sh("security", "delete-generic-password", "-s", SERVICE, "-a", account, KEYCHAIN, check=False)
    sh("security", "add-generic-password", "-s", SERVICE, "-a", account, "-w",
       json.dumps(credential, separators=(",", ":")), "-T", APP, KEYCHAIN)
    sh("security", "set-generic-password-partition-list", "-s", SERVICE, "-a", account,
       "-S", partition, "-k", PASSWORD, KEYCHAIN)


def credential(access, refresh, expires):  # auth.rs `Credential`, in v0.12.0's field order
    return {"access": access, "refresh": refresh, "expires": expires, "subject": SUBJECT,
            "email": "made-up@suneiro.invalid"}


STAGING_LOGIN = credential(jwt(4102444800, 0), "made-up-staging-refresh", 4102444800)


def delete_entries():
    for account in entries():
        sh("security", "delete-generic-password", "-s", SERVICE, "-a", account, KEYCHAIN)


def save_access_rules(name):
    (OUT / f"keychain-{name}.txt").write_text(sh("security", "dump-keychain", "-a", KEYCHAIN).stdout)


# ---- app ----
def signature(app):
    text = sh("codesign", "-dvvv", "-r-", app, check=False)
    text = text.stdout + text.stderr
    team = re.search(r"TeamIdentifier=(\w+)$", text, re.M)
    cdhash = re.search(r"^CDHash=(\w+)", text, re.M)
    rule = re.search(r"designated => (.*)", text)
    return {"team": team and team.group(1), "cdhash": cdhash and cdhash.group(1), "rule": rule and rule.group(1)}


def version():
    try:
        return plistlib.loads((APP / "Contents/Info.plist").read_bytes())["CFBundleShortVersionString"]
    except Exception:
        return None  # in the middle of being replaced


def pids():
    return sh("pgrep", "-f", f"^{APP}/Contents/MacOS/", check=False).stdout.split()


def download(v):
    dmg = WORK / f"{v}.dmg"
    sh("curl", "-fsSL", "--retry", "3", "-o", dmg,
       f"https://github.com/steebchen/suneiro/releases/download/v{v}/Suneiro_{v}_universal.dmg", timeout=180)
    return dmg


def install(source):
    if source.suffix == ".dmg":
        mount = WORK / "mount"
        sh("hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mount, source, timeout=120)
        shutil.rmtree(APP, ignore_errors=True)
        sh("ditto", mount / "Suneiro.app", APP)
        sh("hdiutil", "detach", mount, check=False)
    else:
        shutil.rmtree(APP, ignore_errors=True)
        sh("ditto", source, APP)


def launch():
    output = OUT / "app-output.txt"
    sh("open", "-a", APP, "--stdout", output, "--stderr", output)
    if not until(pids, 20):
        raise RuntimeError("the app did not start")


def quit_app():
    sh(HELPER, "quit", BUNDLE, check=False)
    clean = until(lambda: not pids(), 15) is not None
    for pid in pids():
        sh("kill", "-9", pid, check=False)
    until(lambda: not pids(), 5)
    time.sleep(1)
    return clean


# ---- screen ----
SHOTS = 0


def owners():
    return {w["owner"] for w in json.loads(sh(HELPER, "windows").stdout)}


def asked():
    """macOS is asking for access to the keychain."""
    return "SecurityAgent" in owners()


def flat(text):
    return re.sub(r"\s", "", text).lower()


def screen(name, words=(), seconds=1):
    """A numbered screenshot and its text, retaken until all words are on it."""
    global SHOTS
    SHOTS += 1
    path = OUT / f"{SHOTS:02d}-{name.replace(' ', '-')}.png"

    def look():
        if sh("screencapture", "-x", path, check=False).returncode or not path.exists():
            return None
        lines = json.loads(sh(HELPER, "ocr", path).stdout)
        look.lines = lines
        return lines if all(shows(lines, w) for w in words) else None

    look.lines = []
    until(look, seconds)
    return look.lines


def shows(lines, word):
    return flat(word) in flat("|".join(line["text"] for line in lines))


def open_home(name):
    lines = screen(name + "-before-home")
    button = next((x for x in lines if x["x"] < 0.4 and re.search(r"\bHome\b", x["text"])), None)
    if button:
        sh(HELPER, "click", button["x"], button["y"])
        lines = screen(name + "-home", ["Workspaces", "Archived 0"], 15)
    return lines if shows(lines, "Archived 0") else None


# ---- data ----
def db():
    con = sqlite3.connect(DB, timeout=15)
    con.text_factory = bytes  # compare stored bytes, not decoded text
    return con


def dump():
    con = db()
    tables = [r[0].decode() for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    found = {t: sorted((tuple(r) for r in con.execute(f'SELECT * FROM "{t}"')), key=repr) for t in tables}
    con.close()
    return found


def settings(data):
    return {k.decode(): v.decode() for k, v in data["settings"]}


def rows_of(data, workspace, session):
    w, s = workspace.encode(), session.encode()
    return {t: [r for r in data.get(t, []) if w in r or s in r]
            for t in ["workspaces", "sessions", "events", "cloud_links", "cloud_events", "cloud_commands"]}


def fp(value):
    return hashlib.sha256(repr(value).encode()).hexdigest()[:16]


def files():
    def git(*a):
        return sh("git", "-C", TREE, *a).stdout
    contents = {str(p.relative_to(TREE)): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in sorted(TREE.rglob("*")) if p.is_file() and p.name != ".git"}
    return [git("rev-parse", "HEAD"), git("status", "--porcelain"), git("show-ref"), contents]


def write_settings(values, remove=()):
    con = db()
    for key in remove:
        con.execute("DELETE FROM settings WHERE key=?", [key])
    for key, value in values.items():
        con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", [key, value])
    con.commit()
    con.close()


def insert(con, table, row):
    con.execute(f"INSERT INTO {table}({','.join(row)}) VALUES({','.join('?' * len(row))})", list(row.values()))


LOCAL, LOCAL_CHAT, OLD_CLOUD, OLD_CLOUD_CHAT = (str(uuid.uuid4()) for _ in range(4))
REPO_ID = str(uuid.uuid4())
MESSAGE = "Falcon message 4711"


def seed_local():
    git = ["git", "-c", "user.name=Made Up", "-c", "user.email=made-up@suneiro.invalid", "-C", REPO]
    REPO.mkdir(parents=True)
    sh("git", "init", "-q", "-b", "main", REPO)
    (REPO / "falcon.txt").write_text("falcon\n")
    sh(*git, "add", "falcon.txt")
    sh(*git, "commit", "-qm", "falcon")
    sh(*git, "worktree", "add", "-q", "-b", "suneiro/falcon", TREE)
    (TREE / "unsaved.txt").write_text("work in progress\n")
    now, con = int(time.time() * 1000), db()
    insert(con, "repos", {"id": REPO_ID, "name": "falcon-repo", "path": str(REPO), "default_branch": "main",
                          "created_at": now, "position": 1})
    insert(con, "workspaces", {"id": LOCAL, "repo_id": REPO_ID, "name": "falcon", "branch": "suneiro/falcon",
                               "base_branch": "main", "path": str(TREE), "status": "ready", "created_at": now,
                               "title": "Falcon local task"})
    insert(con, "sessions", {"id": LOCAL_CHAT, "workspace_id": LOCAL, "agent_id": "claude",
                             "title": "Falcon local chat", "created_at": now})
    insert(con, "events", {"session_id": LOCAL_CHAT, "data": json.dumps(
        {"sessionId": LOCAL_CHAT, "text": MESSAGE, "ts": now, "type": "userMessage"}, separators=(",", ":"))})
    con.commit()
    con.close()


def seed_staging_use():
    task, before = str(uuid.uuid4()), int(time.time() * 1000) - 86_400_000
    con = db()
    insert(con, "workspaces", {"id": OLD_CLOUD, "repo_id": REPO_ID, "name": f"Cloud · {task[:8]}",
                               "branch": f"phantom/{task[:8]}", "base_branch": "main",
                               "path": f"phantom://{OLD_CLOUD}", "status": "ready", "created_at": before,
                               "title": "Zebra cloud task"})
    insert(con, "sessions", {"id": OLD_CLOUD_CHAT, "workspace_id": OLD_CLOUD, "agent_id": "claude",
                             "title": "Zebra cloud chat", "created_at": before})
    insert(con, "cloud_links", {"workspace_id": OLD_CLOUD, "session_id": OLD_CLOUD_CHAT, "task_id": task,
                                "fingerprint": fingerprint(STAGING), "repository_id": "made-up-repository",
                                "remote_url": "https://github.com/made-up/falcon-repo", "revision": "a" * 40, "cursor": 1})
    insert(con, "cloud_events", {"workspace_id": OLD_CLOUD, "seq": 1, "event_id": "made-up-event", "raw": "{}",
                                 "normalized": json.dumps({"type": "userMessage", "sessionId": OLD_CLOUD_CHAT,
                                                           "text": "Zebra message", "ts": before})})
    con.commit()
    con.close()
    write_settings({"cloud_auth_namespace": namespace(STAGING)})
    add_entry(STAGING, STAGING_LOGIN, f"teamid:{TEAM}")


def listed(ref):
    """What the app's own list queries (sidebar, Home) return, taken from the source at `ref`."""
    source = sh("git", "-C", "app", "show", f"{ref}:crates/core/src/store.rs").stdout
    queries = re.findall(r'"(SELECT id, repo_id, name, branch[^"]* ORDER BY [^"]*)"', source)
    if len(queries) != 2:
        raise RuntimeError(f"expected 2 list queries at {ref}, found {len(queries)}")
    names = {LOCAL.encode(): "local", OLD_CLOUD.encode(): "old cloud"}
    con = db()
    found = [sorted(names.get(r[0], "other") for r in con.execute(q)) for q in queries]
    con.close()
    return found


# ---- checks ----
def checks(used, before, before_files, since, lines, ref):
    """The same checks for 0.12.1 and, to see them fail, for the unchanged v0.12.0."""
    now, have, saved = dump(), entries(), settings(before)
    after = settings(now)
    result = []

    def add(key, label, ok, evidence):
        result.append({"key": key, "label": label, "ok": bool(ok), "evidence": evidence})

    add("version", f"Version {NEW} is installed and running", version() == NEW and pids(),
        f"Info.plist {version()}, process {','.join(pids()) or 'none'}")
    add("staging", "No staging entry in the keychain", namespace(STAGING) not in have,
        f"{len(have)} entries of {SERVICE}" + (", staging among them" if namespace(STAGING) in have else ""))
    wrote = [n for n, bad in {
        "keychain": namespace(PROD) in have, "other keychain entry": set(have) - {namespace(STAGING), namespace(PROD)},
        "account table": now.get("cloud_accounts"),
        "account setting": after.get("cloud_auth_namespace") == namespace(PROD)}.items() if bad]
    add("production", "Nothing written for a production login", not wrote, ", ".join(wrote) or "keychain and database: none")
    local = [now["repos"] == before["repos"], rows_of(now, LOCAL, LOCAL_CHAT) == rows_of(before, LOCAL, LOCAL_CHAT)]
    add("local", "Local repository, chat and message: same bytes in the database", all(local),
        f"before {fp([before['repos'], rows_of(before, LOCAL, LOCAL_CHAT)])}, now {fp([now['repos'], rows_of(now, LOCAL, LOCAL_CHAT)])}")
    add("files", "Local repository on disk: same commits and files", files() == before_files,
        f"before {fp(before_files)}, now {fp(files())}")
    changed = [t for t in sorted(set(now) | set(before)) if t != "settings" and now.get(t, []) != before.get(t, [])]
    add("rest", "No other table changed", not changed, ", ".join(changed) or f"{len(before) - 1} tables equal")
    expected = {k: v for k, v in saved.items() if k != "cloud_auth_namespace"}
    expected.update({"cloud_default_endpoint": PROD, "cloud_endpoint": PROD}, **({"cloud_moved": "1"} if used else {}))
    odd = sorted(k for k in set(expected) | set(after) if expected.get(k) != after.get(k))
    add("settings", "Settings: only the move to production", not odd,
        "unexpected: " + ", ".join(odd) if odd else f"address {after.get('cloud_endpoint')}")
    calls = called()[since:]
    counts = {h: calls.count(h) for h in CLOUD_HOSTS}
    add("network", "No call to staging", not counts["cloud.suneiro.com"], f"attempts, all stopped here: {counts}")
    if used:
        rows = rows_of(now, OLD_CLOUD, OLD_CLOUD_CHAT)
        add("cloud-kept", "Old Cloud chat is still in the database",
            rows["cloud_links"] and rows["cloud_events"] and rows == rows_of(before, OLD_CLOUD, OLD_CLOUD_CHAT), f"rows {fp(rows)}")
        lists = listed(ref)
        add("cloud-listed", "Old Cloud chat is in no list", lists == [["local"], ["local"]] and shows(lines, "Falcon") and not shows(lines, "Zebra"),
            f"sidebar query {lists[0]}, Home query {lists[1]}, on screen: {'yes' if shows(lines, 'Zebra') else 'no'}")
        add("note-stored", "The note is stored", after.get("cloud_moved") == "1", f"cloud_moved={after.get('cloud_moved')}")
    parts = {w: shows(lines, w) for w in ["Cloud has moved", "Cloud settings", "Got it"]}
    local_seen = shows(lines, "Falcon local") and shows(lines, MESSAGE)
    if used:
        add("note-seen", "The note is visible with both buttons, next to the local chat", all(parts.values()) and local_seen,
            f"read from the screenshot: {[w for w, y in parts.items() if y]}, local chat: {local_seen}")
    else:
        add("note-seen", "No note; the local chat is visible", not any(parts.values()) and local_seen,
            f"read from the screenshot: {[w for w, y in parts.items() if y]}, local chat: {local_seen}")
    return result


REPORT, FACTS = [], []


def record(part, items):
    for item in items:
        REPORT.append({"part": part, **item})
        log(f"{'ok ' if item['ok'] else 'RED'} {part}: {item['label']} ({item['evidence']})")


def gate(part, label, ok, evidence):
    record(part, [{"key": "", "label": label, "ok": bool(ok), "evidence": evidence}])


def fact(text):
    FACTS.append(text)
    log(text)


def self_update(target, ready):
    """The installed release finds, downloads and installs the published one itself. Returns the attempt."""
    for attempt in range(1, 4):  # it only installs unasked within 20 s of a launch
        launch()
        if until(lambda: version() == target and pids() and ready(), 90):
            return attempt
        screen(f"update-to-{target}-attempt-{attempt}")
        quit_app()
    return None


def signed_releases_share_the_entry(old_dmg, latest):
    """v0.11.0 writes an entry; v0.12.0, a different signed release, must read, remove and rewrite it.
    While v0.12.0 is the newest release, v0.11.0 also updates itself to it: a rehearsal of 'published'."""
    install(download(EARLIER))
    earlier = signature(APP)
    block(ALWAYS_BLOCKED + ["github.com"])
    launch()
    until(DB.exists, 20)
    time.sleep(5)
    quit_app()
    write_settings({"cloud_config": json.dumps({"endpoint": LOOPBACK}), "cloud_auth_namespace": namespace(LOOPBACK)})
    add_entry(LOOPBACK, credential("made-up", "made-up-refresh-0", 1), f"teamid:{TEAM}")
    launch()
    wrote = until(lambda: refreshed(EARLIER), 60)
    prompts = [asked()]
    quit_app()
    save_access_rules(f"written-by-{EARLIER}")
    how = "updated itself to the published"
    if latest == OLD:
        block(ALWAYS_BLOCKED)
        attempt = self_update(OLD, lambda: refreshed(OLD))
        accepted = "accepted" in sh("spctl", "-a", "-vv", APP, check=False).stderr
    else:
        how, attempt, accepted = "was replaced by the released", 1, True
        install(old_dmg)
        launch()
        until(lambda: refreshed(OLD), 60)
    prompts.append(asked())
    last, first = refreshed(EARLIER)[-1:], refreshed(OLD)[:1]
    follows = bool(last and first) and int(first[0].split("-")[-1]) == int(last[0].split("-")[-1]) + 1
    screen(f"{OLD}-made-up-cloud")
    quit_app()
    save_access_rules(f"written-by-{OLD}")
    rule = signature(APP)["rule"]
    gate("earlier releases", f"v{EARLIER} {how} v{OLD}, which read, removed and rewrote its keychain entry without a prompt",
         wrote and attempt and accepted and follows and FakeCloud.issued >= int(first[0].split("-")[-1]) + 1
         and not any(prompts) and earlier["rule"] == rule and namespace(LOOPBACK) in entries(),
         f"attempt {attempt}; v{EARLIER} last presented {last}, v{OLD} first presented {first}; prompts {prompts}; same signing rule: {earlier['rule'] == rule}")
    fact(f"Signing rule that decides who may use the entry: {rule}")
    delete_entries()
    shutil.rmtree(DATA)
    block(ALWAYS_BLOCKED + ["github.com"])
    install(old_dmg)


def restore(snapshot):
    shutil.rmtree(DATA, ignore_errors=True)
    shutil.copytree(snapshot, DATA)


def moved():
    return "cloud_default_endpoint" in settings(dump())


def after_update(part, used, before, before_files, since):
    words = ["Falcon local", MESSAGE] + (["Cloud has moved", "Cloud settings", "Got it"] if used else [])
    lines = screen(part, words, 45)
    if not used:
        time.sleep(5)  # the note comes with the account, shortly after the window
        lines = screen(part + "-settled", words, 10)
    record(part, checks(used, before, before_files, since, lines, HEAD))
    if used:
        home = open_home(part)
        if home is None:
            fact("Home page: could not be opened by a click here; its query was checked instead.")
        else:
            gate(part, "Home page: only the local task", shows(home, "Active 1") and not shows(home, "Zebra"), "read from the screenshot")
    quit_app()
    first, first_keys = dump(), entries()
    launch()
    lines = screen(part + "-second-start", words, 45)
    time.sleep(5)
    now, keys = dump(), entries()
    note = shows(lines, "Cloud has moved") and shows(lines, "Got it")
    diff = [t for t in sorted(set(first) | set(now)) if first.get(t) != now.get(t)]
    gate(part, "A second start changes nothing more", not diff and first_keys == keys and note == used and files() == before_files,
         f"changed tables: {diff or 'none'}, keychain equal: {first_keys == keys}, note visible: {note}")
    quit_app()


BUILT = pathlib.Path("app/target/release/bundle/macos/Suneiro.app")


def install_unsigned():
    install(BUILT)
    sh("codesign", "--force", "--sign", "-", "--identifier", BUNDLE, APP)
    return signature(APP)


def bring_in_unsigned():
    """Puts the build over v0.12.0. Its entry is written again so that this build may use it."""
    sig = install_unsigned()
    fact(f"0.12.1 here is an ad-hoc signed build of {HEAD[:12]} (team {sig['team']}, code hash {sig['cdhash']}). For its checks "
         "the made-up entry was written again with access for this build instead of the team.")
    add_entry(STAGING, STAGING_LOGIN, f"cdhash:{sig['cdhash']}")
    save_access_rules("open-to-the-unsigned-build")
    since = len(called())
    launch()
    until(lambda: moved() or asked(), 45)
    time.sleep(3)
    gate("used Cloud", "The entry opened to this build is removed without a prompt", not asked() and moved(), f"prompt: {asked()}")
    return since


def unsigned_with_the_real_entry(old_dmg, snapshot, before):
    """Last, because the prompt outlives the app: the unsigned build with the entry exactly as v0.12.0 leaves it."""
    delete_entries()
    install(old_dmg)  # the entry names the installed app's signature
    restore(snapshot)
    add_entry(STAGING, STAGING_LOGIN, f"teamid:{TEAM}")
    install_unsigned()
    launch()
    outcome = until(lambda: "asked" if asked() else "done" if moved() else None, 45)
    time.sleep(3)
    screen("unsigned-build-with-the-entry-of-v0.12.0")
    fact(f"NOT PROVEN by an unsigned build: removing the entry with the access rules of v0.12.0. Outcome: {outcome or 'no answer'}, "
         f"prompt: {asked()}, entry still there: {namespace(STAGING) in entries()}, move finished: {moved()}.")
    quit_app()
    left = dump()
    changed = [t for t in left if left[t] != before.get(t, [])]
    keys = sorted(k for k, v in settings(left).items() if settings(before).get(k) != v)
    fact(f"After closing it without an answer: changed tables {changed or 'none'}, new settings {keys or 'none'}, "
         f"entry still there: {namespace(STAGING) in entries()}.")


def bring_in_published():
    block(ALWAYS_BLOCKED)
    since, started = len(called()), time.time()
    attempt = self_update(NEW, moved)
    sig = signature(APP)
    accepted = sh("spctl", "-a", "-vv", APP, check=False).stderr.strip().replace("\n", "; ")
    gate("used Cloud", "v0.12.0 updated itself to the published release", attempt,
         f"attempt {attempt}, {time.time() - started:.0f} s, now {version()}")
    gate("used Cloud", "Signed by the same team and accepted by macOS", sig["team"] == TEAM and "accepted" in accepted, accepted)
    time.sleep(3)
    gate("used Cloud", "macOS asked for nothing", not asked(), f"prompt: {asked()}")
    # v0.12.0 itself calls staging while it is still signed in, so count from the first start of 0.12.1.
    fact(f"Calls to staging up to the update, all stopped here: {called()[since:].count('cloud.suneiro.com')} (v0.12.0 was signed in there).")
    return len(called())


def signed_in_and_unreachable():
    """A made-up production login for the installed 0.12.1, whose cloud cannot be reached: how often does it ask?"""
    sig = signature(APP)
    write_settings({"cloud_auth_namespace": namespace(PROD)})
    add_entry(PROD, credential(jwt(4102444800, 0), "made-up-production-refresh", 4102444800),
              f"teamid:{sig['team']}" if sig["team"] else f"cdhash:{sig['cdhash']}")
    start, since = time.time(), len(called())
    launch()
    tried = attempts("api.cloud.suneiro.com", start)
    prompt = asked()
    screen("signed-in-and-unreachable")
    quit_app()
    # Signed out it makes no attempt at all, so a single one is not enough: it has to try again.
    gate("signed in, cloud unreachable", f"At least 3 and at most {PAUSE_LIMIT} connection attempts in 30 s",
         3 <= len(tried) <= PAUSE_LIMIT and not prompt, f"{len(tried)} attempts, seconds after the first: {tried}; prompt: {prompt}")
    gate("signed in, cloud unreachable", "Still signed in, and staging was not called",
         namespace(PROD) in entries() and settings(dump()).get("cloud_auth_namespace") == namespace(PROD)
         and "cloud.suneiro.com" not in called()[since:], f"{len(entries())} entry in the keychain")
    delete_entries()


TEAM = None


def main():
    global TEAM
    published = sys.argv[1] == "published"
    latest = json.loads(sh("curl", "-fsSL", "https://github.com/steebchen/suneiro/releases/latest/download/latest.json").stdout)
    fact(f"Newest published release: {latest['version']} of {latest.get('pub_date')}.")
    latest = latest["version"].lstrip("v")
    if published and latest != NEW:
        raise RuntimeError(f"the published update is {latest}, not {NEW}")
    sh("swiftc", "-O", pathlib.Path(__file__).with_name("helper.swift"), "-o", HELPER, timeout=300)
    fact(f"macOS {sh('sw_vers', '-productVersion').stdout.strip()}, {os.uname().machine}, screen session of {os.environ.get('USER')}.")
    for path in [APP, DATA]:
        if path.exists():
            raise RuntimeError(f"{path} exists: not a clean Mac")

    subprocess.Popen(["sudo", sys.executable, __file__, "sink", str(SINK_LOG)], stdout=subprocess.DEVNULL)
    time.sleep(1)
    old_dmg = download(OLD)
    install(old_dmg)
    sig = signature(APP)
    TEAM = sig["team"]
    trusted = sh("spctl", "-a", "-vv", APP, check=False).stderr
    if version() != OLD or not TEAM or "accepted" not in trusted:
        raise RuntimeError(f"not the released v{OLD}: {version()} {sig} {trusted}")
    fact(f"Installed the released v{OLD}: team {TEAM}, {trusted.strip().splitlines()[-1]}.")

    block(ALWAYS_BLOCKED)
    for host in CLOUD_HOSTS:
        if sh("curl", "-s", "--max-time", "10", f"https://{host}/", check=False).returncode == 0 or host not in called():
            raise RuntimeError(f"{host} is reachable or the recorder does not see it")
    fact("Both cloud addresses lead to this Mac; the recorder saw a test call to each and refused it.")

    sh("security", "create-keychain", "-p", PASSWORD, KEYCHAIN)
    sh("security", "set-keychain-settings", KEYCHAIN)
    sh("security", "unlock-keychain", "-p", PASSWORD, KEYCHAIN)
    sh("security", "list-keychains", "-d", "user", "-s", KEYCHAIN)
    sh("security", "default-keychain", "-d", "user", "-s", KEYCHAIN)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), FakeCloud)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    # GitHub stays reachable until v0.11.0 is downloaded, then blocked so nothing updates early.
    signed_releases_share_the_entry(old_dmg, latest)

    # An install of v0.12.0 that never used Cloud.
    launch()
    until(DB.exists, 20)
    time.sleep(5)
    quit_app()
    seed_local()
    launch()
    if not shows(screen(f"{OLD}-never-used-cloud", ["Falcon local", MESSAGE], 45), MESSAGE):
        raise RuntimeError(f"v{OLD} does not show the local chat; see the screenshot")
    quit_app()
    never, never_before = WORK / "never", dump()
    shutil.copytree(DATA, never)
    if entries():
        raise RuntimeError("keychain is not empty for the install that never used Cloud")

    # The same install, signed in to staging, with an old Cloud chat.
    seed_staging_use()
    since, start = len(called()), time.time()
    launch()
    lines = screen(f"{OLD}-used-cloud", ["Falcon local", MESSAGE, "Zebra"], 45)
    until(lambda: "cloud.suneiro.com" in called()[since:], 20)
    if not shows(lines, "Zebra") or "cloud.suneiro.com" not in called()[since:]:
        raise RuntimeError(f"v{OLD} does not accept the made-up login or old Cloud chat; see the screenshot")
    fact(f"v{OLD} accepted the made-up staging login: it lists the old Cloud chat and called staging "
         f"{called()[since:].count('cloud.suneiro.com')} time(s), stopped here.")
    prompt = asked()
    tried = attempts("cloud.suneiro.com", start)
    gate("can fail", f"v{OLD}, signed in with the cloud unreachable, is over the limit of {PAUSE_LIMIT} attempts in 30 s",
         len(tried) > PAUSE_LIMIT, f"{len(tried)} attempts")
    quit_app()
    before, before_files = dump(), files()
    save_access_rules(f"staging-entry-used-by-{OLD}")

    # The checks must fail on v0.12.0 as it is.
    since = len(called())
    launch()
    lines = screen(f"{OLD}-unchanged", ["Falcon local", MESSAGE, "Zebra"], 45)
    until(lambda: "cloud.suneiro.com" in called()[since:], 20)
    red = {c["key"]: c for c in checks(True, before, before_files, since, lines, "v" + OLD)}
    must_fail = {"version", "staging", "settings", "network", "cloud-listed", "note-stored", "note-seen"}
    failed = {k for k, c in red.items() if not c["ok"]}
    gate("can fail", f"Unchanged v{OLD}: exactly the update checks are red", failed == must_fail and not prompt,
         f"red: {sorted(failed)}; green: {sorted(set(red) - failed)}")
    (OUT / "red-on-unchanged-v0.12.0.json").write_text(json.dumps(list(red.values()), indent=1))
    quit_app()
    untouched = dump()
    con = db()
    con.execute("UPDATE events SET data=replace(data,'4711','4712') WHERE session_id=?", [LOCAL_CHAT])
    con.commit()
    con.close()
    local = next(c for c in checks(True, untouched, before_files, since, lines, "v" + OLD) if c["key"] == "local")
    gate("can fail", "One changed character in the message is red", not local["ok"] and untouched == before, local["evidence"])
    con = db()
    con.execute("UPDATE events SET data=replace(data,'4712','4711') WHERE session_id=?", [LOCAL_CHAT])
    con.commit()
    con.close()
    if dump() != before:
        raise RuntimeError("could not go back to the state before the update")
    snapshot = WORK / "used"
    shutil.copytree(DATA, snapshot)

    since = bring_in_published() if published else bring_in_unsigned()
    after_update("used Cloud", True, before, before_files, since)

    restore(never)
    delete_entries()
    since = len(called())
    launch()
    after_update("never used Cloud", False, never_before, before_files, since)
    signed_in_and_unreachable()
    if not published:
        unsigned_with_the_real_entry(old_dmg, snapshot, before)


def finish(problem):
    red = [r for r in REPORT if not r["ok"]]
    verdict = "NOT POSSIBLE" if problem else "FAIL" if red else "PASS"
    text = [f"# UPDATE TEST: {verdict}", "", f"Way: {sys.argv[1]}, head {HEAD}", ""]
    if problem:
        text += ["```", problem, "```", ""]
    text += ["| Part | Check | Result | Evidence |", "| --- | --- | --- | --- |"]
    text += [f"| {r['part']} | {r['label']} | {'ok' if r['ok'] else '**RED**'} | {r['evidence'].replace('|', '/')} |" for r in REPORT]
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
    if os.environ.get("GITHUB_ACTIONS") != "true" and os.environ.get("SUDO_USER") != "runner":
        sys.exit("Only for a throwaway GitHub-hosted Mac: this replaces the app, its data and the default keychain.")
    if sys.argv[1] == "sink":
        sink(sys.argv[2])
    if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        sys.exit("Only for a GitHub-hosted runner.")
    OUT.mkdir(exist_ok=True)
    WORK.mkdir(parents=True, exist_ok=True)
    problem = None
    try:
        main()
    except Exception:
        problem = traceback.format_exc()
        try:
            screen("stopped-here")
            log(f"windows: {sorted(owners())}, processes: {pids()}")
        except Exception as e:
            log(f"no last screenshot: {e}")
    finally:
        if HOSTS_ORIGINAL is not None:
            sh("sudo", "tee", "/etc/hosts", input=HOSTS_ORIGINAL, check=False)
        sh("sudo", "pkill", "-f", "run.py sink", check=False)
    sys.exit(0 if finish(problem) == "PASS" else 1)
