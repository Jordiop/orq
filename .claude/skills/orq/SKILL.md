---
name: orq
description: Launches and manages tasks in the multi-repo orchestrator (orq). Use it when the user asks to delegate a task to the orchestrator, work on several repos at once, or check, approve or review an orq task, in any language.
---

Use the CLI from the root of the orq project with `node src/cli.ts`.

- Create: `node src/cli.ts "<task>" --no-input`, in the background because it can take a while. Pass the request in the user's own words; the orchestrator already works out the repos and the depth.
- Check: `node src/cli.ts show <id> --json`. Full list: `node src/cli.ts list`.
- Changes: `node src/cli.ts diff <id>`.

When the status is `awaiting_approval`, show the user the plan and wait for their decision. Run `approve <id>` only if they approve it, or `reply <id> "<changes>"` if they ask for changes. On `needs_input`, pass the questions on and answer with `reply`. If there are `asks`, show the requested permission and use `allow <id>` or `deny <id>` as they say. Never approve or allow anything on your own.

When a task finishes, always pass on the agents' concerns (`concerns` in each step) and the warnings (`warnings`), even if the status is `done`.

Tasks use up the user's Claude plan limits, or API credit if they use a key, and leave local `orq/...` branches. Do not merge or push unless the user asks.
