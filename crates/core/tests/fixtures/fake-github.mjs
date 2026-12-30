// github.com for one test, on this machine only: an HTTPS proxy that answers for github.com with the bare repositories in
// <root>/repos, and (as `gh`) the GitHub CLI over the same state. <root>/state.json is read for every request:
// { login, tokens: { <token>: { user, access: { "owner/name": "read" | "write" } } }, prs: [], offline, hold }; `login` is gh's token.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";

const [root, mode, ...args] = process.argv.slice(2);
const read = () => JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
const save = (state) => writeFileSync(join(root, "state.json"), JSON.stringify(state));

if (mode === "serve") serve();
else gh(args);

function serve() {
  const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=github.com"], { stdio: "ignore" });
  const site = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, answer);
  const proxy = http.createServer((_, res) => res.writeHead(403).end());
  proxy.on("connect", (req, socket) => {
    if (req.url !== "github.com:443") return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.on("error", () => {});
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    site.emit("connection", socket);
  });
  proxy.listen(0, "127.0.0.1", () => writeFileSync(join(root, "port"), String(proxy.address().port)));
  // Ends with the test.
  process.stdin.on("end", () => process.exit()).resume();
}

function answer(req, res) {
  const url = new URL(req.url, "https://github.com");
  const repo = /^\/([^/]+\/[^/]+?)(?:\.git)?\//.exec(url.pathname)?.[1];
  const say = (status, text, headers = {}) => res.writeHead(status, { "content-type": "text/plain", ...headers }).end(text);
  const token = Buffer.from(req.headers.authorization?.replace(/^Basic /, "") ?? "", "base64").toString().split(":")[1];
  const who = read().tokens[token];
  const push = url.pathname.endsWith("git-receive-pack") || url.searchParams.get("service") === "git-receive-pack";
  appendFileSync(join(root, "log"), `${who?.user ?? "nobody"} ${push ? "push" : "fetch"} ${repo}\n`);
  if (!who) return say(401, token ? "Invalid username or token." : "", { "www-authenticate": 'Basic realm="GitHub"' });
  const access = who.access[repo];
  if (!access) return say(404, "Repository not found.");
  if (push && access !== "write") return say(403, `Permission to ${repo}.git denied to ${who.user}.`);
  const git = spawn("git", ["http-backend"], {
    env: {
      PATH: process.env.PATH, GIT_PROJECT_ROOT: join(root, "repos"), GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: who.user, REQUEST_METHOD: req.method,
      PATH_INFO: `/${repo}.git${url.pathname.slice(url.pathname.indexOf("/", repo.length + 1))}`, QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers["content-type"] ?? "", HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "", GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
    },
  });
  req.pipe(git.stdin);
  const out = [];
  git.stdout.on("data", (chunk) => out.push(chunk));
  git.on("close", () => {
    const all = Buffer.concat(out);
    const end = all.indexOf("\r\n\r\n");
    const headers = Object.fromEntries(all.subarray(0, end).toString().split("\r\n").map((line) => line.split(/:\s*/, 2)));
    const status = Number.parseInt(headers.Status ?? "200", 10);
    delete headers.Status;
    res.writeHead(status, headers).end(all.subarray(end + 4));
  });
}

function gh(args) {
  const state = read();
  const fail = (text, code = 1) => (process.stderr.write(`${text}\n`), process.exit(code));
  const print = (value) => process.stdout.write(typeof value === "string" ? `${value}\n` : JSON.stringify(value));
  const flag = (name) => args[args.indexOf(name) + 1];
  const git = (...rest) => execFileSync("git", rest, { encoding: "utf8" }).trim();
  const who = state.tokens[state.login];
  const [command, sub] = args;
  if (command === "auth" && sub === "git-credential") {
    if (args[2] === "get" && state.login) print(`username=${who?.user ?? "me"}\npassword=${state.login}`);
    return;
  }
  if (!state.login) return fail("To get started with GitHub CLI, please run:  gh auth login", 4);
  if (state.offline) return fail("error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com");
  if (!who) return fail("HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login");
  if (command === "api" && sub.startsWith("repos/")) {
    const [, repo, kind, number, more] = /^repos\/([^/]+\/[^/]+)\/(pulls|issues)\/(\d+)(\/\w+)?/.exec(sub);
    if (!who.access[repo]) return fail("gh: Not Found (HTTP 404)");
    const pr = state.prs.find((pr) => pr.repo === repo && pr.number === Number(number));
    return print(kind === "pulls" && !more ? { number: pr.number, title: pr.title, state: "open" } : []);
  }
  if (command === "api") {
    if (args.includes("user")) return print(who.user);
    const page = Number(/[?&]page=(\d+)/.exec(args.find((arg) => arg.startsWith("user/repos")))[1]);
    const all = Object.entries(who.access).map(([name, access]) => ({ name, private: name !== "octocat/hello", canPush: access === "write", archived: false, description: null }));
    return print(all.slice((page - 1) * 100, page * 100));
  }
  if (command === "repo" && sub === "clone") {
    const repo = args[2].replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
    if (!who.access[repo]) return fail(`GraphQL: Could not resolve to a Repository with the name '${repo}'. (repository)`);
    const login = "credential.https://github.com.helper=";
    return process.exit(spawnSync("git", ["-c", login, "-c", `${login}!gh auth git-credential`, "clone", `https://github.com/${repo}.git`, args[3]], { stdio: "inherit" }).status);
  }
  const repo = git("config", "--get", "remote.origin.url").replace("https://github.com/", "").replace(/\.git$/, "");
  if (!who.access[repo]) return fail(`GraphQL: Could not resolve to a Repository with the name '${repo}'. (repository)`);
  const prs = state.prs.filter((pr) => pr.repo === repo);
  if (sub === "list") {
    // The answer is what it was when asked, and arrives when the test lets it.
    if (state.hold) {
      writeFileSync(join(root, "held"), "");
      while (!existsSync(join(root, "release"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    return print(prs);
  }
  if (sub === "view") {
    const pr = prs.find((pr) => pr.headRefName === args[2] || String(pr.number) === args[2]);
    return pr ? print(pr) : fail(`no pull requests found for branch "${args[2]}"`);
  }
  if (sub === "create") {
    const headRefName = git("branch", "--show-current");
    // As the real one: it doesn't push for anybody who can't be asked.
    if (!existsSync(join(root, "repos", `${repo}.git`)) || !git("-C", join(root, "repos", `${repo}.git`), "for-each-ref", `refs/heads/${headRefName}`)) return fail("aborted: you must first push the current branch to a remote");
    const number = state.prs.length + 1;
    const url = `https://github.com/${repo}/pull/${number}`;
    state.prs.push({ repo, number, url, title: flag("--title"), headRefName, baseRefName: flag("--base"), isCrossRepository: false, isDraft: false, state: "OPEN", statusCheckRollup: [] });
    save(state);
    return print(url);
  }
  fail(`not here: gh ${args.join(" ")}`);
}
