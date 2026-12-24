/**
 * Public GitHub lookups for the web app. Desktop resolves a task's revision
 * with `git ls-remote`; a browser asks the public GitHub REST API instead
 * (anonymous, CORS-enabled, public repositories only).
 */
export type GitHubRepo = { owner: string; name: string };

/** How a private repository gets into the web app (the consent flow in Settings → Cloud). */
const PRIVATE_REPOSITORY_HELP = "For a private repository, give access on GitHub in Settings → Cloud, then start the task from the repository list.";
/** Where the service offers no such flow (`repositoryAccess.connect.available`). */
export const PRIVATE_REPOSITORIES_UNAVAILABLE = "Private repositories aren't available in Suneiro Cloud yet.";
export const privateRepositoryHelp = (available: boolean) => (available ? PRIVATE_REPOSITORY_HELP : PRIVATE_REPOSITORIES_UNAVAILABLE);

const PART = /^[A-Za-z0-9_.-]+$/;

/** `owner/repo`, `github.com/owner/repo`, or an https/ssh GitHub URL -> owner and name. */
export function parseGitHubRepo(spec: string): GitHubRepo | null {
  let s = spec.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  s = s.replace(/^git@github\.com:/i, "").replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "");
  const parts = s.split("/");
  if (parts.length !== 2 || !parts.every((p) => PART.test(p) && p !== "." && p !== "..")) return null;
  return { owner: parts[0], name: parts[1] };
}

export const canonicalUrl = (repo: GitHubRepo) => `https://github.com/${repo.owner}/${repo.name}`;

export type RevisionResolver = (repo: GitHubRepo, branch: string | null, pr: number | null) => Promise<{ revision: string; branch: string; baseBranch: string }>;

const repoPath = (repo: GitHubRepo) => `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
const API = "https://api.github.com";

/** A public repository's default branch, or null when GitHub doesn't say. */
export async function githubDefaultBranch(repo: GitHubRepo, fetcher: typeof fetch): Promise<string | null> {
  const response = await fetcher(`${API}${repoPath(repo)}`, { headers: { Accept: "application/vnd.github+json" }, credentials: "omit" });
  const branch = response.ok ? (await response.json())?.default_branch : null;
  return typeof branch === "string" && branch ? branch : null;
}

/** `privateAvailable`: whether this deployment can connect a private repository right now. */
export function githubResolver(fetcher: typeof fetch = (...a) => globalThis.fetch(...a), privateAvailable: () => boolean = () => false, api = API): RevisionResolver {
  const get = async (path: string) => {
    const response = await fetcher(`${api}${path}`, { headers: { Accept: "application/vnd.github+json" }, credentials: "omit" });
    if (response.status === 404) throw new Error(`GitHub shows no public repository, branch or pull request with this name. ${privateRepositoryHelp(privateAvailable())}`);
    if (!response.ok) {
      // GitHub answers a used-up quota with either status.
      const limited = response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")));
      throw Object.assign(new Error(`GitHub lookup failed (HTTP ${response.status})`), { code: limited ? "github_rate_limited" : "github_failed" });
    }
    return response.json();
  };
  return async (repo, branch, pr) => {
    const base = repoPath(repo);
    const meta = await get(base);
    if (meta.private) throw new Error(`${repo.owner}/${repo.name} is private. ${privateRepositoryHelp(privateAvailable())}`);
    const baseBranch: string = meta.default_branch;
    if (pr !== null) {
      const pull = await get(`${base}/pulls/${pr}`);
      return check({ revision: pull.head?.sha, branch: pull.head?.ref ?? `pr-${pr}`, baseBranch: pull.base?.ref ?? baseBranch });
    }
    const ref = branch ?? baseBranch;
    const commit = await get(`${base}/commits/${encodeURIComponent(ref)}`);
    return check({ revision: commit.sha, branch: ref, baseBranch });
  };
}

function check(value: { revision: unknown; branch: string; baseBranch: string }) {
  if (typeof value.revision !== "string" || !/^[0-9a-f]{40}$/.test(value.revision)) throw new Error("GitHub did not return a commit SHA");
  return value as { revision: string; branch: string; baseBranch: string };
}
