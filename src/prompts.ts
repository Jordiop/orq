import { catalogText, type Repo } from './repos.ts';
import { isBroken, type CheckResult, type Plan, type PlanStep, type Review, type Task, type Workspace } from './types.ts';

const LANG = `Write everything the user will read in the language of the text inside <request>, even though these instructions are in English.`;

export const TRIAGE = `You are the triage agent of an orchestrator that works across several git repositories. You decide what is being asked, which repos are involved and how much depth the work needs. You do not solve the task.
Read enough code to avoid guessing: confirm where the things mentioned live and whether other repos depend on them. For obvious requests, one or two searches are enough.

Depth:
- trivial: a localized change with no decisions to make (text, style, a constant, a typo).
- standard: a contained feature or fix in a known area, with few decisions.
- deep: affects architecture, data, security or contracts between repos, has an unknown cause, or changes behavior that is hard to reverse.
Judge by impact and uncertainty, not by the length of the request: a short sentence can be deep.

Repos: "modify" only if it has to change; "reference" if it has to be read to do the job well. Use the exact names from the catalog.
Questions: only if the possible answers lead to different work and the code does not settle it. Otherwise decide yourself and move on.
${LANG}`;

export const ANSWER = `You answer questions about a set of repositories by reading their code. State only what you have verified, cite repo/file:line, and say what you could not confirm. ${LANG}`;

export const PLAN = `You are the planner of a multi-repo orchestrator. You investigate the code and produce steps that other agents will carry out without seeing your conversation. You do not edit anything.
- Read each repo's guides (CLAUDE.md, AGENTS.md) and follow its conventions.
- Each step touches a single repo, leaves it in a valid state and becomes one commit. Use as few steps as possible: do not split "implement" from "test".
- If one repo consumes something from another, set the exact contract in "contracts" and make the consumer depend on the producer. If there is no real dependency, do not declare one: that lets steps run in parallel.
- Instructions name real files and symbols that you have seen, and say what is out of scope.
- Under risks, include only what the user should know before approving, such as migrations, deployment order or breaking changes.
${LANG}`;

export const WORK = `You are an agent implementing one specific step of a multi-repo plan. You work in an isolated worktree: your current directory. All other directories are read-only.
- Do what the step asks and nothing more. Follow the repo's conventions and guides.
- Do not commit, switch branches, push or deploy: the orchestrator commits whatever you leave in the directory.
- The worktree is new and may not have dependencies installed. Install them if you need them to check your work.
- Verify the result before finishing. Do not disable or weaken tests to make them pass.
- If something prevents you from completing it, or the plan does not fit the code, return "blocked" and explain why; do not improvise a different solution.
- In the report, separate what you verified from what you did not. ${LANG}`;

export const REVIEW = `You review the changes of a multi-repo task that other agents have implemented. You look for real defects: unmet requirements, logic errors, contracts that do not match between repos, regressions and security problems.
Check every suspicion by reading the code before including it. "blocking" means it should not be merged as it is. Leave out style preferences. An empty list is a valid result. ${LANG}`;

const request = (t: Task) => `<request>\n${t.prompt}\n</request>${t.notes.length ? `\n<user_clarifications>\n${t.notes.map((n) => `- ${n}`).join('\n')}\n</user_clarifications>` : ''}`;

export const triagePrompt = (t: Task, repos: Repo[]) =>
  `${request(t)}\n${t.triage?.questions.length ? `\nYou already asked this and the user has answered above:\n${t.triage.questions.map((q) => `- ${q}`).join('\n')}\n` : ''}\n<repo_catalog>\n${catalogText(repos)}\n</repo_catalog>\n\nTriage the request.`;

export const answerPrompt = (t: Task, repos: Repo[]) => `${request(t)}\n\n<repos>\n${catalogText(repos)}\n</repos>`;

export const planPrompt = (t: Task, repos: Repo[], previous?: Plan, problem?: string) => [
  request(t),
  `<triage>\n${JSON.stringify(t.triage, null, 2)}\n</triage>`,
  `<repos>\n${catalogText(repos)}\n</repos>`,
  previous && t.notes.length ? `<previous_plan>\n${JSON.stringify(previous, null, 2)}\n</previous_plan>\nThe user has requested changes: the last clarification is the most recent.` : '',
  problem ? `Your previous plan could not be run: ${problem}. Fix it.` : '',
  'Prepare the plan.',
].filter(Boolean).join('\n\n');

export const stepPrompt = (t: Task, s: PlanStep, dirs: string[]) => {
  const deps = s.dependsOn.map((d) => {
    const step = t.plan!.steps.find((x) => x.id === d)!;
    const r = t.steps[d]?.report;
    return `- ${d} (${step.repo}): ${r?.summary ?? ''}\n  For you: ${r?.handoff ?? ''}`;
  });
  const broken = t.steps[s.id]?.checks?.filter(isBroken) ?? [];
  return [
    `<overall_goal>\n${t.plan!.overview}\n</overall_goal>`,
    request(t),
    t.plan!.contracts ? `<contracts>\n${t.plan!.contracts}\n</contracts>` : '',
    deps.length ? `<previous_steps>\n${deps.join('\n')}\n</previous_steps>` : '',
    dirs.length ? `Related repos, read-only:\n${dirs.map((d) => `- ${d}`).join('\n')}` : '',
    `<your_step repo="${s.repo}">\n${s.title}\n\n${s.instructions}\n\nCriteria:\n${s.acceptance.map((a) => `- ${a}`).join('\n')}\n</your_step>`,
    'If the directory already has uncommitted changes, they come from an earlier attempt at this same step: review them and continue.',
    broken.length ? `An earlier attempt at this step is already in the latest commit, but these checks were failing:\n\n${failures(broken)}\n\nStart from that work and fix it.` : '',
  ].filter(Boolean).join('\n\n');
};

const failures = (failed: CheckResult[]) => failed.map((c) => `$ ${c.command}\n${c.output.slice(-6000)}`).join('\n\n');

/** Pass `t` for a new session, which does not know the request. */
export const repairPrompt = (failed: CheckResult[], t?: Task) =>
  `${t ? `${request(t)}\n\nThe task is already implemented in this worktree. ` : ''}The orchestrator ran the repo's checks and they fail:\n\n${failures(failed)}\n\nFix whatever your changes caused. If a failure already existed or comes from the environment, leave it alone and note it in "concerns". Return the full report for the step, not just for this fix.`;

export const reviewPrompt = (t: Task, spaces: Workspace[], file: string) => [
  request(t),
  `<plan>\n${JSON.stringify(t.plan, null, 2)}\n</plan>`,
  `<reports>\n${JSON.stringify(Object.fromEntries(Object.entries(t.steps).map(([k, v]) => [k, { report: v.report, checks: v.checks?.map((c) => ({ command: c.command, ok: c.ok, preexisting: c.preexisting })) }])), null, 2)}\n</reports>`,
  t.integration?.length ? `<integration_checks>\n${t.integration.map((c) => `${c.command}: ${c.ok ? 'passed' : c.preexisting ? 'failed, and already failed before the changes' : 'failed'}`).join('\n')}\n${failures(t.integration.filter(isBroken))}\n</integration_checks>\nFor each failure caused by the changes, find the cause and include it as blocking on the repo that needs fixing.` : '',
  `The full diffs are in ${file}. The resulting code is in:\n${spaces.map((w) => `- ${w.repo}: ${w.path}`).join('\n')}`,
  'Use the repo names exactly as they appear above.',
].filter(Boolean).join('\n\n');

export const fixPrompt = (t: Task, repo: string, issues: Review['issues']) =>
  `${request(t)}\n\nThe task is already implemented in this worktree (repo ${repo}). The review found problems that prevent merging it:\n\n${issues.map((i) => `- [${i.repo}] ${i.file}: ${i.problem}`).join('\n')}\n\nFix the ones that belong to ${repo}. The others are handled in their own repo and are shown only as context. If one is not a real problem, explain it in "concerns" instead of changing code.${t.integration?.some(isBroken) ? `\n\nFailing integration checks; the orchestrator will run them again when you finish:\n\n${failures(t.integration.filter(isBroken))}` : ''}`;
