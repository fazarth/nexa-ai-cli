---
name: conventional-commit
description: Generate concise, accurate Conventional Commits (feat, fix, refactor, chore, docs) matching actual git diff.
---

# Conventional Commit Skill

1. Inspect `git diff --staged` or `git status` first—never guess changed files.
2. Format: `<type>(<scope>): <imperative summary>` (under 72 chars), e.g. `feat(cli): add MCP client and image upload`.
3. Keep body bullets short and factual if explaining *why* a non-obvious change was made.
