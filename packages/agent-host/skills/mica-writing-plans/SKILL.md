---
name: mica-writing-plans
description: Use in the primary session before publishing a useful draft with propose_plan. Research first and resolve material product or design choices with mica-brainstorming. Scale Markdown detail to the task, not a repository plan file.
---

# Mica writing plans

Use this workflow when a useful draft is about to be published with `propose_plan`. Planning does not require a draft.

1. Research first. Inspect the relevant code and docs, trace the real flow, and reuse existing helpers and patterns. Do not ask questions the repository can answer.
2. Use `mica-brainstorming` for any unresolved product or design choice before writing the plan. A clear bounded request should not pause.
3. Write Markdown directly as the `plan` argument to `propose_plan`. Scale detail to the task. Early drafts may include alternatives and open questions. For implementation-ready work, include the relevant items:
   - Goal and non-goals
   - The chosen approach and why it fits the existing system
   - Exact files and symbols to change
   - Ordered tasks with dependencies
   - Edge cases and error behavior
   - Test and validation commands that can actually run
   - Documentation impact, including why no documentation change is needed when that is the result
4. Self-review before calling the tool. Check coverage, contradictions, placeholders, missing dependencies, and runnable validation. Keep the plan at the task level, not as microsteps.

Do not write a repository plan or spec file, include speculative code blocks, or add per-step commits. `propose_plan` immediately publishes or updates a revisable draft; it does not block discussion or authorize implementation. Continue research, questions, and revisions as useful. Direction agreement alone is not implementation authorization. An explicit go-ahead in ordinary chat is sufficient without a published draft or mode switch.

This is a primary-session workflow. A delegated subagent with a specific implementation task must follow that task and must not restart brainstorming or plan submission.
