---
name: code-review
description: Security, correctness, performance, and maintainability audit for code changes and diffs.
---

# Code Review Skill

1. **Correctness & Edge Cases**: Check null/undefined handling, boundary values, race conditions, resource cleanup, and error paths.
2. **Security**: Check injection vectors (SQL, shell, XSS), auth/permission checks, path traversal, and secret exposure.
3. **Performance**: Spot N+1 queries, unbounded memory growth, blocking sync I/O on hot paths, and redundant renders/fetches.
4. **Output Format**: List concrete findings ordered by severity (High / Medium / Low) with exact `file:line` references and minimal fix suggestions.
