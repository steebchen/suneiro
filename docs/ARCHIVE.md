# The archive on this Mac

Archiving a workspace of this Mac hides it. Its folder stays where and as it is, and restoring shows it again. 30 days
after archiving, Suneiro deletes it for good, if it made the workspace itself and nothing in it would be lost. The
archive of Cloud chats has rules of its own: *The archive* in [WEB.md](WEB.md).

It is all or nothing: if one part has to stay, everything stays, also the chats, and the archive says why.

## What goes and what stays

| Part | After 30 days |
| --- | --- |
| The folder, with ignored files such as `.env` or `node_modules` | deleted |
| Git's own folder for the worktree (`.git/worktrees/<name>`) | deleted |
| The branch, if Suneiro made it | deleted, only at the commit that was checked |
| The branch, if the workspace was started from an existing branch or a pull request | stays |
| The entry in the archive, its chats, their notes and settings | deleted |
| Checkpoints of its chats (`refs/runner/checkpoints/<chat>/`) | deleted |
| Images attached in its chats (the app's copies) | deleted, unless another chat uses them |
| Tokens and cost of its turns (numbers, no text) | stay, for the totals in Insights |
| Chats in other workspaces that were started from it | stay |
| Branches at the remote, tags and other branches | stay |
| What Claude Code, Codex or OpenCode keep themselves about a conversation | stays |
| The empty folder of the project in the workspaces folder | stays |

## What is never deleted

Each keeps the whole workspace, and is the reason the archive shows (`Keep` in `archive.rs`):

- It wasn't made by Suneiro (imported), or there is no record that it was: workspaces from before the record was
  introduced, also those that an older version archived and whose folder it removed then.
- Something is uncommitted: changed, staged or new files, also ones git was told to overlook, or an unfinished merge or
  rebase.
- A commit on its branch or checked out isn't in the project's default branch at `origin`, and GitHub didn't merge
  exactly this work with a pull request (see below). Commits that were replaced or dropped (`--amend`, `reset`) and are
  on no branch any more are not looked for.
- GitHub couldn't be asked about such a commit.
- There is a stash from one of its branches. No stash is ever deleted.
- Another repository, worktree, workspace or disk is inside the folder.
- The folder isn't the one Suneiro made: moved, replaced, a link, or another worktree.
- It is locked with `git worktree lock`, or its branch is checked out elsewhere too.
- The project isn't where it was, or has no `origin`.

If the reason goes away, for example because the work is merged later, the archive shows a date that is at least a
week ahead.

## Squashed and rebased merges

"Squash and merge" makes a new commit, so git alone can't tell that the work of a branch is in the default branch. For
commits that aren't there Suneiro asks GitHub, through the `gh` command that it uses for pull requests anyway. The work
counts as merged only if all of this is true at that moment (`merged_on_github`):

- `origin` is a repository on github.com, by the address git itself uses for it. A host name of the user's own in the SSH
  settings isn't recognized.
- There is exactly one pull request from a branch of this name, open or closed, and it is merged. It is from this
  repository into this repository; one from a fork doesn't count.
- What GitHub merged is the same commit that is checked out here, on the branch Suneiro made (or the one the workspace
  was started from). One commit more or less, or another version of it, and everything stays.
- The branch at `origin` is deleted or still at that commit: nobody pushed to it after the merge.
- The commit of the merge is in the default branch. A pull request into another branch counts once that branch was merged
  into the default one with its commits; if that branch was squashed itself, the workspace stays.

If GitHub says no, everything stays, and the archive says that the work isn't in the main branch, or that a pull request
was merged but may not have had all of it. A project whose `origin` still has a name from before it was renamed counts as
not merged. If there is no answer (signed out, offline, refused, too many requests, no `gh`), nothing is deleted: a
workspace without a date gets none, one with a date keeps it, and Suneiro asks again at a later look. GitHub is asked at
archiving, to name the date at once, at every look, and again right before the deletion. All other reasons to stay are
the same with a merged pull request.

## When

The app looks through the archive ten minutes after it starts and then every hour, at each workspace about once a day.
When a date has passed, that is only noticed; the deletion comes a day later at the earliest, after all checks were made
again with the default branch asked of `origin` at that moment, and GitHub where it is needed. Nothing is deleted while
one of them doesn't answer, while an agent, terminal, script or check of Suneiro's is at work in the repository, or in a
second app at the same time. After two weeks without a look, passed dates are noticed anew. At most three are deleted
per look. The project's archive script runs at archiving and never here.

## How

1. The checks (`look`, `unsafe_work`).
2. The folder is moved aside, next to its place (`.suneiro-deleting-<workspace>`), and looked at again there.
3. Git locks branch and checkpoints at the commits that were looked at; the chats go in one transaction, which also
   requires that it is still the same archiving; then the refs go.
4. Folder, git's folder for the worktree and images are removed. Links are removed and not followed.

`workspace_deletions` records a deletion before the first step that changes something. After a crash before the chats are
gone, the folder goes back, at the next look or when the workspace is restored. After that the rest is removed at the
next look.

## Removing a repository

Its archived workspaces and chats leave the app. Their folders stay, and nothing deletes them any more: the app lists them
before it removes the repository.
