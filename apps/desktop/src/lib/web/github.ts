/**
 * Public GitHub lookups for the web app. Desktop resolves a task's revision
 * with `git ls-remote`; a browser asks the public GitHub REST API instead
 * (anonymous, CORS-enabled, public repositories only).
 */
export type GitHubRepo = { owner: string; name: string };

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

export function githubResolver(fetcher: typeof fetch = (...a) => globalThis.fetch(...a), api = "https://api.github.com"): RevisionResolver {
  const get = async (path: string) => {
    const response = await fetcher(`${api}${path}`, { headers: { Accept: "application/vnd.github+json" }, credentials: "omit" });
    if (!response.ok) throw new Error(response.status === 404 ? "Repository, branch or pull request not found on GitHub (only public repositories work on the web)" : `GitHub lookup failed (HTTP ${response.status})`);
    return response.json();
  };
  return async (repo, branch, pr) => {
    const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    const meta = await get(base);
    if (meta.private) throw new Error("Private repositories are not available on the web; use the desktop app");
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
