# Repository Agent Instructions

## Completion Workflow

- Before committing a completed task, spawn two independent sub-agents as adversarial reviewers of the full in-scope change. The primary agent should run two read-only delegates in parallel (one flagship model from each of three different providers at high reasoning effort, such as Claude Opus, GPT Sol, and Gemini Pro). For example, if the primary agent is using Claude Opus, the reviewers should use GPT Sol and Gemini Pro.
- Give both reviewers the task requirements and ask them to inspect correctness, regressions, security, maintainability, missing tests, and instruction compliance without editing files.
- Continue only after both reviewers return usable reports. After both reviews finish, spawn a separate fixer sub-agent with both review reports. The fixer must validate each finding, apply every valid in-scope fix, reject invalid findings explicitly, and run focused verification for its edits.
- Continue only after the fixer completes successfully. The primary agent must review the fixer result, run final verification, and only then commit the completed task.
- If a required sub-agent is unavailable, times out, returns an unusable report, or the fixer fails, do not commit until the user explicitly approves proceeding without the complete review workflow.
- If the primary agent makes a substantive in-scope edit after the fixer finishes, restart the two-reviewer and fixer workflow against the updated change. Verification-only actions do not restart the workflow.
- After completing and verifying a task, commit all in-scope changes to the repository before reporting completion.
- Keep each commit focused on the completed task and exclude unrelated user changes.

<!-- BEGIN:convex-agent-rules -->

## This is NOT the Convex you know

<!-- prettier-ignore -->
This version of Convex may differ from your training data: APIs, conventions and
recommended components may all have changed. Before writing any Convex code,
read `node_modules/convex/docs/what-to-use-when.md` first, then the relevant
guide in `node_modules/convex/docs/`. They match the installed version.

<!-- prettier-ignore -->
If your user has no Convex account, `npx convex dev` runs a backend on this
machine only. To put the app online without an account, follow
`node_modules/convex/docs/auth.md`.

`npx convex dev` adds this block back if it's removed, so commit it with your
work.

<!-- To turn this off, run npx convex ai-files disable. -->
<!-- END:convex-agent-rules -->
