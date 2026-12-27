#!/bin/sh
# Stands in for `gh` in the archive's tests. It runs in <root>/repo: every question goes to <root>/gh.log, and the answer
# is <root>/gh.json, or the refusal in <root>/gh.refuse. <root>/gh.next is the answer from the second question on.
root="$PWD/.."
printf '%s\n' "$*" >> "$root/gh.log"
if [ -f "$root/gh.silent" ]; then exec sleep 60; fi
if [ -f "$root/gh.refuse" ]; then cat "$root/gh.refuse" >&2; exit 1; fi
cat "$root/gh.json"
if [ -f "$root/gh.next" ]; then mv "$root/gh.next" "$root/gh.json"; fi
exit 0
