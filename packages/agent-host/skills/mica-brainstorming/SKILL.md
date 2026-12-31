---
name: mica-brainstorming
description: Use in the primary session for every request that adds a capability or meaningfully changes behavior. Skip bug fixes, mechanical refactors, docs-only work, and tiny copy or style edits. Do not restart this workflow in a delegated subagent with a specific implementation task.
---

# Mica brainstorming

Use this workflow in a primary session before implementing a feature or meaningful behavior change.

1. Inspect the relevant code and docs first. Trace the existing flow, find reusable patterns, and answer questions from the repository instead of asking the user.
2. Classify the request. Skip this workflow for bug fixes, mechanical refactors, docs-only work, and tiny copy or style edits.
3. If the request is clear and bounded, proceed without pausing. Before implementation or a plan, summarize the explicit requirements separately from the assumptions supported by the repository.
4. If a material product or design choice remains unclear, use `ask_user`. Batch every useful related question into one call, with no more than 8 questions. Give each question at least two options and explain the tradeoffs. Do not ask about facts available in the code or docs.
5. For architectural work with unresolved material choices, use one concise design checkpoint through `ask_user`. Architectural discussion does not require Plan mode or a formal proposal. Do not create a series of approval loops.
6. Separate agreement on direction from authorization to implement. A clear implementation request or explicit go-ahead in normal chat authorizes the agreed scope without a mode switch or published plan. During exploration, continue research and discussion until that authorization arrives. Publish a provisional draft only when useful, using `mica-writing-plans` before `propose_plan`.

A delegated subagent with a specific implementation task follows that task directly. It must not restart this brainstorming workflow or ask the primary session to repeat it.
