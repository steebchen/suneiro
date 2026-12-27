#!/bin/sh
# Stands in for `ssh` in the archive's tests, so that an `origin` on github.com is a folder: <root> <host> <command>.
cd "$1/github" || exit 255
eval "exec $(printf '%s' "$3" | sed 's/^git-/git /')"
