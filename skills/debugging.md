---
name: debugging
description: Systematic root-cause debugging: trace logs, isolate minimal reproduction, verify invariants, and avoid symptom masking.
---

# Debugging Skill

1. **Read Full Evidence**: Inspect un-truncated stack traces, logs, HTTP status/bodies, and runtime config before forming hypotheses.
2. **Isolate & Reproduce**: Narrow down to the smallest failing input or test case first.
3. **Verify Assumptions**: Check actual types, env vars, paths, and data shapes at runtime rather than assuming from memory.
4. **Fix the Contract**: Fix the root invariant violation, then add or run a regression check proving the fix works end-to-end.
