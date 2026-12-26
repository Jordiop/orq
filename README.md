# orq: one task, all your repos

**Describe a change in plain language. orq works out which repos it touches, plans it, has agents build it in isolated copies, runs the checks itself, and hands you local branches ready to review.**

```sh
orq "Add discounts to the API and show them on the web"
```

Coding agents are good at changing one repo. Real features often span several: the API changes, the client has to match, and nobody runs the two together until it's too late. orq is built for that gap.

## Why orq

- **It finds the right repos.** You don't list them. orq reads the code to decide which repos to change, which ones only to consult, and how much care the task needs.
- **Contracts come before code.** For cross-repo work, the plan fixes routes, types and events up front. Consumers wait for the producer and read its actual changes; independent work runs in parallel.
- **"Done" is not the agent's word.** orq runs each repo's checks itself, and a failing check gets one repair attempt. If it still fails, nothing that depends on it is built.
- **It tests repos together.** Define an integration command and orq runs it against the changed repos side by side, before review and again after any fixes.
- **It is honest about what it doesn't know.** Failures that were there before are told apart from new ones. Missing checks, untested integrations and agents' own concerns appear in the summary, even when the task succeeds.
- **Effort matches the task.** A small fix skips planning. Anything deep or cross-repo gets a plan, your approval and an independent review. Each level has its own budget.
- **Your work stays yours.** Agents write in separate git worktrees, so your checkout and uncommitted changes stay out of the way. The result is local commits: orq never pushes or merges.
- **You can walk away.** Tasks are saved to disk. Approve, answer, cancel or retry from the terminal or the web panel; a retry keeps the steps that already passed.

### When to use it

Use orq for changes that span repos, or for work you want to delegate and get back checked. For quick, conversational edits in a single repo, using Claude Code directly is simpler.

## Quick start

You need Node 22.18 or later, git, and either a signed-in Claude Code session or `ANTHROPIC_API_KEY`.

```sh
npm install
npm link                         # makes `orq` available in any folder
orq repos                        # check which repos and checks it detects
orq "Add discounts to the API and show them on the web"
orq web                          # panel at http://localhost:4317
```

By default, orq looks for repos in the folder that contains this project. Change `roots` to point it elsewhere.

Without `npm link`, use `npm run orq -- "<task>"` and `npm run web`. The CLI and the panel share the same tasks. If you open this folder in Claude Code, you can also use the `/orq` skill.

Agents reply in the language of your request.

## How it works

1. **Triage.** Reads the code to find the affected repos, the depth (trivial, standard or deep) and any question that blocks the task.
2. **Plan.** Defines steps per repo, their dependencies and the contracts between repos. Trivial tasks skip this phase.
3. **Approval.** Waits for you if the task is deep or changes several repos. With `--always` or `"autonomy": "always"`, it waits before every change.
4. **Build.** Works in one worktree per repo and runs that repo's checks. If one fails, orq repeats it on the starting commit: old failures are reported, new ones get one repair attempt.
5. **Integrate and review.** Runs your integration checks. A second agent then reviews the result if the task is deep or multi-repo, if integration fails, or if a non-trivial change has no reliable checks. Blocking problems get one round of fixes.

You end up with commits on local `orq/<id>-...` branches, plus the command to merge each one.

You can also just ask: `orq "How does the web app authenticate against the API?"` answers from the code without changing it.

## Commands

| Command | What it does |
| --- | --- |
| `orq "<task>"` | Create a task and follow it live (`--always`, `--no-input`) |
| `orq list` | List tasks |
| `orq show <id>` | Show status, plan and result (`--json` for data) |
| `orq approve <id>` | Approve the plan and run it |
| `orq reply <id> "<text>"` | Answer questions or request changes to the plan |
| `orq allow <id>`, `orq deny <id>` | Resolve an agent's pending permission requests |
| `orq retry <id>` | Retry what failed or resume an interrupted task |
| `orq cancel <id>` | Cancel a task |
| `orq diff <id>` | Show the changes in every repo |
| `orq clean <id>` | Remove the worktrees and keep the branches |
| `orq repos` | List detected repos and their checks |
| `orq web` | Start the local web panel (`--port`) |

## Configuration

Settings live in `orchestrator.config.json`.

| Field | Purpose |
| --- | --- |
| `roots`, `exclude` | Folders to search for repos, and names to ignore |
| `autonomy` | `depth` (approval depends on the task) or `always` |
| `model`, `concurrency` | Model, and how many agents can run at once per task |
| `depth.<level>` | `effort` and `budgetUsd` per task |
| `repos.<name>` | `description`, `setup` and `checks`, when detection isn't enough |
| `integration` | Checks that need several repos at once |

orq detects checks for Node, Rust and Go projects. For anything else, define them:

```json
"repos": { "billing": { "description": "Invoicing service", "checks": ["python -m pytest"] } }
```

### Integration checks

```json
"integration": [
  { "name": "web with api", "repos": ["web", "api"], "cwd": "web", "commands": ["npm run test:e2e"] }
]
```

- They run whenever a task changes code in any of the listed repos.
- Repos sit in sibling folders (`../api`), with the task's changes or, if untouched, at their latest commit. Their paths are also in `ORQ_REPO_API`, `ORQ_REPO_WEB` and so on.
- Dependencies are installed with each repo's `setup`. Your command must start and stop any services it needs.
- The copies leave out files that git ignores, such as `.env`. Pass test settings in the command or the environment.

### Usage and budgets

orq runs on your Claude Code session. With a subscription, tasks count towards your plan's usage limits; with `ANTHROPIC_API_KEY`, they are billed as API usage.

Amounts such as `~$0.26 API value` estimate what the usage would cost at API prices. With a subscription they are not a charge, although extra usage may be billed if your plan has it enabled. `budgetUsd` is measured the same way, so it still stops a task that runs too long.

## Safety and limits

- **It is not a sandbox.** Commands run on your machine under Claude Code's auto permission mode. Extra rules block common ways to push, publish or deploy, and stop the edit tools from writing outside the worktree. A shell command could still get around them.
- **Secrets are guarded, not sealed off.** Agents can't open or search `.env` files with their tools, and commands that name one are blocked. A `.env` committed to git would still be in the copies.
- **Checks run repo code.** So do `setup` and `integration` commands. Only point orq at repos you trust.
- **Agents start from the latest commit.** They don't see uncommitted changes; the plan warns you if there are any.
- **Budgets are approximate.** Each parallel agent can use what is left of the task's budget, so together they can exceed it.
- **State lives in `~/.orq`.** Worktrees stay there until you run `orq clean <id>`.

## Development

```sh
npm run typecheck
npm test          # simulated agents, no API cost
```
