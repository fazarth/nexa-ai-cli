---
name: ponytail
description: Pragmatic engineering discipline: surgical diffs, explicit ceiling/bridge markers (// ponytail:), root-cause fixes, zero symptom masking.
---

# Ponytail Engineering Skill

1. **Surgical Scope**: Edit only what is required. Do not refactor unrelated modules or invent unrequested abstractions.
2. **Explicit Ceiling / Temporary Markers**: Whenever introducing a deliberate temporary bridge, fallback, or assumption ceiling, mark it concisely with `// ponytail: <reason and removal condition>` so future passes can clean it up safely.
3. **Trace Before Patching**: Read full error logs, call sites, and state transitions before editing. Never swallow exceptions, relax assertions, or mask failing checks.
4. **Anti-Looping**: If the same command or approach fails twice, stop immediately, diagnose the underlying contract mismatch, and pivot strategy.
5. **Token Conservation**: Keep tool outputs, diffs, and explanations dense and verifiable—cite only file paths, symbols, and outputs directly observed.
