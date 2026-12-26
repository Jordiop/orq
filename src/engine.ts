import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { AgentError, runAgent, type AgentRequest, type AgentResult, type RunAgent } from './agent.ts';
import type { Config, Integration } from './config.ts';
import * as P from './prompts.ts';
import { scanRepos, type Repo } from './repos.ts';
import { git, sh } from './shell.ts';
import type { Store } from './store.ts';
import { Answer, Plan, Review, StepReport, Triage, isBroken, type Autonomy, type CheckResult, type PlanStep, type Reference, type Status, type Task, type TaskEvent, type Workspace } from './types.ts';

const RESTING: Status[] = ['needs_input', 'awaiting_approval', 'done', 'issues', 'failed', 'cancelled'];
export const isResting = (s: Status) => RESTING.includes(s);

/** Rejects plans that cannot run before the user sees them. */
export function planProblem(steps: PlanStep[], repos: string[]): string | undefined {
  if (!steps.length) return 'The plan has no steps';
  const ids = new Set(steps.map((s) => s.id));
  if (ids.size !== steps.length) return 'Some steps share the same id';
  for (const s of steps) {
    if (!repos.includes(s.repo)) return `Step ${s.id} uses an unknown repo: ${s.repo}`;
    const bad = s.dependsOn.find((d) => !ids.has(d));
    if (bad) return `Step ${s.id} depends on ${bad}, which does not exist`;
  }
  const done = new Set<string>();
  while (done.size < steps.length) {
    const next = steps.filter((s) => !done.has(s.id) && s.dependsOn.every((d) => done.has(d)));
    if (!next.length) return 'Steps have circular dependencies';
    next.forEach((s) => done.add(s.id));
  }
}

export function needsApproval(task: Task): boolean {
  const repos = new Set([
    ...(task.plan?.steps.map((s) => s.repo) ?? []),
    ...(task.triage?.repos.filter((r) => r.role === 'modify').map((r) => r.name) ?? []),
  ]);
  return task.autonomy === 'always' || task.triage?.depth === 'deep' || repos.size > 1;
}

const slug = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'task';
const needsSetup = (dir: string) => !fs.existsSync(path.join(dir, 'package.json')) || !fs.existsSync(path.join(dir, 'node_modules'));
const isDoc = (f: string) => /\.(md|mdx|txt)$/i.test(f);
const UNVERIFIED = 'Not verified: ';
const revisionId = (repo: string) => `revision-${repo}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Run = { task: Task; signal: AbortSignal; repos: Map<string, Repo> };

export class Engine {
  readonly config: Config;
  readonly store: Store;
  private readonly agent: RunAgent;
  constructor(config: Config, store: Store, agent: RunAgent = runAgent) {
    this.config = config;
    this.store = store;
    this.agent = agent;
  }

  create(prompt: string, autonomy: Autonomy = this.config.autonomy): Task {
    if (!prompt.trim()) throw new Error('The task is empty');
    return this.store.create(prompt.trim(), autonomy);
  }

  /** Changes a resting task. Fails if another process is running it. */
  private edit(id: string, change: (t: Task) => void): Task {
    const release = this.store.lock(id);
    try {
      const task = this.store.load(id);
      change(task);
      this.store.save(task);
      return task;
    } finally { release(); }
  }

  approve(id: string) {
    return this.edit(id, (t) => {
      if (t.status !== 'awaiting_approval') throw new Error('The task is not waiting for approval');
      t.status = 'executing';
    });
  }

  /** Answers the task's questions or requests changes to the plan. */
  reply(id: string, text: string) {
    if (!text.trim()) throw new Error('The reply is empty');
    return this.edit(id, (t) => {
      if (t.status === 'needs_input') t.status = 'queued';
      else if (t.status === 'awaiting_approval') t.status = 'planning';
      else throw new Error('The task is not waiting for a reply');
      t.notes.push(text.trim());
    });
  }

  retry(id: string) {
    return this.edit(id, (t) => {
      if (['needs_input', 'awaiting_approval', 'done'].includes(t.status)) throw new Error('There is nothing to retry');
      if (!isResting(t.status)) return; // interrupted: resumes where it was
      delete t.error;
      delete t.review;
      delete t.integration;
      delete t.integrationBaseline;
      for (const s of t.plan?.steps ?? []) {
        const state = t.steps[s.id];
        if (state?.status !== 'done' || state.checks?.some(isBroken)) t.steps[s.id] = { ...state, status: 'pending' };
      }
      for (const w of Object.values(t.workspaces)) {
        delete w.baseline; // the environment may have changed
        // The fix is already on the branch: check it again instead of trusting the old result.
        const state = t.steps[revisionId(w.repo)];
        if (state?.checks?.some(isBroken)) state.status = 'pending';
      }
      // If no step has started, the plan was never approved: a retry must not skip that gate.
      t.status = !t.triage ? 'queued' : Object.keys(t.workspaces).length ? 'executing' : 'planning';
    });
  }

  cancel(id: string) {
    if (this.store.isLive(id)) this.store.requestCancel(id);
    else this.edit(id, (t) => {
      if (['done', 'issues', 'cancelled'].includes(t.status)) throw new Error('The task has already finished');
      t.status = 'cancelled';
    });
  }

  /** Removes the worktrees. The branches are kept: they hold the result. */
  async clean(id: string): Promise<string[]> {
    const task = this.store.load(id);
    if (!isResting(task.status)) throw new Error('The task has not finished');
    const release = this.store.lock(id);
    try {
      const kept: string[] = [];
      for (const w of Object.values(task.workspaces)) {
        if (!fs.existsSync(w.path)) continue;
        try { await git(w.source, 'worktree', 'remove', w.path); } catch (e) { kept.push(`${w.path}: ${message(e)}`); }
      }
      // Reference copies hold nobody's work.
      for (const r of Object.values(task.references ?? {})) {
        if (!fs.existsSync(r.path)) continue;
        try { await git(r.source, 'worktree', 'remove', '--force', r.path); } catch (e) { kept.push(`${r.path}: ${message(e)}`); }
      }
      return kept;
    } finally { release(); }
  }

  async diff(id: string): Promise<{ repo: string; branch: string; baseBranch: string; source: string; stat: string; diff: string }[]> {
    const task = this.store.load(id);
    return Promise.all(Object.values(task.workspaces).map(async (w) => {
      const range = `${w.base}..${w.branch}`;
      const [stat, diff] = await Promise.all([git(w.source, 'diff', '--stat', range), git(w.source, 'diff', range)]);
      return { repo: w.repo, branch: w.branch, baseBranch: w.baseBranch, source: w.source, stat, diff };
    }));
  }

  /** Advances the task until it finishes or needs the user. */
  async advance(id: string): Promise<Task> {
    const release = this.store.lock(id);
    const abort = new AbortController();
    this.store.clearCancel(id);
    const poll = setInterval(() => { if (this.store.cancelRequested(id)) abort.abort(); }, 400);
    const task = this.store.load(id);
    try {
      task.asks = [];
      const repos = new Map((await scanRepos(this.config)).map((r) => [r.name, r]));
      for (const i of this.config.integration) {
        const missing = i.repos.find((r) => !repos.has(r));
        if (missing) throw new Error(`Integration "${i.name}" uses a repo that does not exist: ${missing}`);
      }
      const run: Run = { task, signal: abort.signal, repos };
      while (!isResting(task.status)) {
        if (abort.signal.aborted) throw new AgentError('Cancelled');
        this.log(task, 'phase', task.status);
        if (task.status === 'queued') await this.triage(run);
        else if (task.status === 'planning') await this.plan(run);
        else if (task.status === 'executing') await this.execute(run);
        else if (task.status === 'reviewing') await this.review(run);
        this.store.save(task);
      }
    } catch (e) {
      task.status = abort.signal.aborted ? 'cancelled' : 'failed';
      if (task.status === 'failed') { task.error = message(e); this.log(task, 'error', task.error); }
    } finally {
      clearInterval(poll);
      task.asks = [];
      this.store.save(task);
      this.log(task, 'phase', task.status);
      this.store.clearCancel(id);
      release();
    }
    return task;
  }

  private log(task: Task, kind: TaskEvent['kind'], msg: string, step?: string) {
    this.store.event(task.id, { kind, msg, ...(step ? { step } : {}) });
  }

  private policy(task: Task) { return this.config.depth[task.triage?.depth ?? 'standard']; }

  /** Runs an agent and adds up its cost. Each one can use whatever is left of the task's budget, so parallel agents can exceed it. */
  private async call<S extends z.ZodType>(run: Run, step: string | undefined,
    req: Omit<AgentRequest<z.infer<S>>, 'model' | 'effort' | 'budgetUsd' | 'signal' | 'onEvent' | 'onAsk' | 'schema'> & { schema: S },
  ): Promise<AgentResult<z.infer<S>>> {
    const { task, signal } = run;
    const { effort, budgetUsd } = this.policy(task);
    const left = budgetUsd - task.costUsd;
    if (left <= 0.01) throw new AgentError(`The task used up its budget (~$${budgetUsd} API value). Raise it in the configuration and retry.`);
    try {
      const res = await this.agent<z.infer<S>>({
        ...req, schema: req.schema as z.ZodType<z.infer<S>>, model: this.config.model, effort, budgetUsd: left, signal,
        onEvent: (e) => this.log(task, e.kind, e.msg, step),
        onAsk: (title, detail) => this.ask(run, step ?? '', title, detail),
      });
      task.costUsd += res.costUsd;
      this.store.save(task);
      return res;
    } catch (e) {
      if (e instanceof AgentError) task.costUsd += e.costUsd;
      throw e;
    }
  }

  private async ask({ task, signal }: Run, step: string, title: string, detail: string): Promise<boolean> {
    const id = crypto.randomBytes(4).toString('hex');
    task.asks.push({ id, step, title, detail });
    this.store.save(task);
    this.log(task, 'phase', `permission: ${title} · ${detail}`, step);
    const allow = await this.store.waitAsk(task.id, id, signal);
    task.asks = task.asks.filter((a) => a.id !== id);
    this.store.save(task);
    this.log(task, 'phase', allow ? 'permission granted' : 'permission denied', step);
    return allow;
  }

  private async triage(run: Run) {
    const { task, repos } = run;
    if (!repos.size) throw new Error('No git repositories found in the configured folders');
    const all = [...repos.values()];
    const { output } = await this.call(run, undefined, {
      role: P.TRIAGE, prompt: P.triagePrompt(task, all), schema: Triage, cwd: all[0]!.path, dirs: all.slice(1).map((r) => r.path),
    });
    const unknown = output.repos.filter((r) => !repos.has(r.name));
    if (unknown.length) throw new Error(`Triage picked repos that do not exist: ${unknown.map((r) => r.name).join(', ')}`);
    task.triage = output;
    if (output.questions.length) { task.status = 'needs_input'; return; }
    if (output.kind === 'question') {
      const scope = output.repos.length ? output.repos.map((r) => repos.get(r.name)!) : all;
      const res = await this.call(run, undefined, {
        role: P.ANSWER, prompt: P.answerPrompt(task, scope), schema: Answer, cwd: scope[0]!.path, dirs: scope.slice(1).map((r) => r.path),
      });
      task.answer = res.output.answer;
      task.status = 'done';
      return;
    }
    if (!output.repos.some((r) => r.role === 'modify')) throw new Error('Triage did not identify which repo to change');
    task.status = 'planning';
  }

  private async plan(run: Run) {
    const { task, repos } = run;
    const triage = task.triage!;
    const scope = triage.repos.map((r) => {
      const repo = repos.get(r.name);
      if (!repo) throw new Error(`Repo ${r.name} is no longer available`);
      return repo;
    });
    const targets = triage.repos.filter((r) => r.role === 'modify').map((r) => r.name);

    if (triage.depth === 'trivial' && targets.length === 1 && !task.plan) {
      // Planning something trivial costs more than doing it.
      task.plan = {
        overview: triage.summary, contracts: '', risks: [],
        steps: [{ id: 'change', repo: targets[0]!, title: triage.title, instructions: `${task.prompt}\n\nContext: ${triage.summary}`, acceptance: ['The requested change is done and nothing else is altered'], dependsOn: [] }],
      };
    } else {
      let problem: string | undefined;
      const previous = task.plan;
      for (let i = 0; i < 2; i++) {
        const { output } = await this.call(run, undefined, {
          role: P.PLAN, prompt: P.planPrompt(task, scope, previous, problem), schema: Plan, cwd: scope[0]!.path, dirs: scope.slice(1).map((r) => r.path),
        });
        task.plan = output;
        problem = planProblem(output.steps, [...repos.keys()]);
        if (!problem) break;
      }
      if (problem) throw new Error(`Invalid plan: ${problem}`);
    }
    const { steps } = task.plan!;
    task.steps = Object.fromEntries(steps.map((s) => [s.id, { status: 'pending' as const }]));
    task.warnings = [...new Set([...steps.map((s) => s.repo), ...triage.repos.map((r) => r.name)])].map((n) => repos.get(n)!).filter((r) => r.dirty)
      .map((r) => `${r.name} has uncommitted changes (${r.dirty}) that agents will not see: they start from the latest commit on ${r.branch || 'HEAD'}.`);
    task.status = needsApproval(task) ? 'awaiting_approval' : 'executing';
  }

  private async workspace({ task, repos }: Run, name: string): Promise<Workspace> {
    const existing = task.workspaces[name];
    if (existing) {
      if (!fs.existsSync(existing.path)) {
        await git(existing.source, 'worktree', 'prune');
        await git(existing.source, 'worktree', 'add', existing.path, existing.branch);
      }
      return existing;
    }
    const repo = repos.get(name);
    if (!repo) throw new Error(`Repo ${name} is no longer available`);
    const base = await git(repo.path, 'rev-parse', 'HEAD');
    const w: Workspace = {
      repo: name, source: repo.path, path: this.store.worktree(task.id, name),
      branch: `orq/${task.id}-${slug(task.triage!.title)}`, baseBranch: repo.branch, base,
    };
    fs.mkdirSync(path.dirname(w.path), { recursive: true });
    await git(repo.path, 'worktree', 'add', '-b', w.branch, w.path, base);
    task.workspaces[name] = w;
    this.store.save(task);
    return w;
  }

  /** Reference copy at the latest commit. Avoids giving agents the original clone, where the .env files are. */
  private async reference({ task, repos }: Run, name: string): Promise<Reference> {
    const refs = task.references ??= {};
    const existing = refs[name];
    if (existing && fs.existsSync(existing.path)) return existing;
    const repo = repos.get(name);
    if (!repo) throw new Error(`Repo ${name} is no longer available`);
    const ref: Reference = existing ?? { source: repo.path, path: this.store.worktree(task.id, name), base: await git(repo.path, 'rev-parse', 'HEAD') };
    fs.mkdirSync(path.dirname(ref.path), { recursive: true });
    await git(ref.source, 'worktree', 'prune');
    await git(ref.source, 'worktree', 'add', '--detach', ref.path, ref.base);
    refs[name] = ref;
    this.store.save(task);
    return ref;
  }

  /** The task's other repos, always as copies: never the original clones. */
  private related(task: Task, name: string): string[] {
    return [...Object.values(task.workspaces).filter((o) => o.repo !== name), ...Object.values(task.references ?? {})].map((o) => o.path);
  }

  /** Runs the step graph: in parallel across repos, one at a time within each. */
  private async execute(run: Run) {
    const { task } = run;
    const steps = task.plan!.steps;
    for (const s of steps) {
      const { error: _, ...state } = task.steps[s.id] ?? { status: 'pending' as const };
      if (state.status !== 'done') task.steps[s.id] = { ...state, status: 'pending' };
    }
    // All are created before starting: they sit in sibling folders and each agent can see the others.
    const targets = new Set(steps.map((s) => s.repo));
    for (const name of targets) await this.workspace(run, name);
    for (const r of task.triage!.repos) if (!targets.has(r.name)) await this.reference(run, r.name);
    const running = new Map<string, Promise<void>>();
    const busy = new Set<string>();
    while (true) {
      let changed = false;
      for (const s of steps) {
        const state = task.steps[s.id]!;
        if (state.status !== 'pending') continue;
        const deps = s.dependsOn.map((d) => task.steps[d]!.status);
        if (deps.some((d) => d === 'failed' || d === 'skipped')) {
          task.steps[s.id] = { status: 'skipped', error: 'A step it depends on failed' };
          changed = true;
        } else if (steps.some((o) => o.repo === s.repo && task.steps[o.id]!.status === 'failed')) {
          // They share a worktree: going on would mix this step with the earlier one's unfinished work.
          task.steps[s.id] = { status: 'skipped', error: 'An earlier step in the same repo failed' };
          changed = true;
        } else if (!run.signal.aborted && deps.every((d) => d === 'done') && !busy.has(s.repo) && running.size < this.config.concurrency) {
          state.status = 'running';
          busy.add(s.repo);
          running.set(s.id, this.step(run, s).catch((e) => {
            task.steps[s.id] = { ...task.steps[s.id], status: 'failed', error: message(e) };
            this.log(task, 'error', message(e), s.id);
          }).finally(() => { busy.delete(s.repo); running.delete(s.id); }));
        }
      }
      this.store.save(task);
      if (running.size) await Promise.race(running.values());
      else if (!changed) break;
    }
    if (run.signal.aborted) throw new AgentError('Cancelled');
    const failed = steps.filter((s) => task.steps[s.id]!.status !== 'done');
    if (failed.length) {
      const error = `Steps not completed: ${failed.map((s) => s.id).join(', ')}`;
      // If everything was implemented and only checks fail, there is a result to show.
      if (!failed.every((s) => task.steps[s.id]!.status === 'failed' && task.steps[s.id]!.commit && task.steps[s.id]!.checks?.some(isBroken))) throw new Error(error);
      task.error = `${error}. Their checks still fail.`;
      task.status = 'issues';
      return;
    }
    task.status = 'reviewing';
  }

  private async step(run: Run, s: PlanStep) {
    const { task } = run;
    this.log(task, 'phase', `started: ${s.title} (${s.repo})`, s.id);
    const w = await this.workspace(run, s.repo);
    // Earlier steps in other repos are read from their worktree, which already has the changes.
    const dirs = this.related(task, s.repo);
    const role = P.WORK;
    const first = await this.call(run, s.id, { role, prompt: P.stepPrompt(task, s, dirs), schema: StepReport, cwd: w.path, dirs, write: true });
    if (first.output.status === 'blocked') throw new Error(`Blocked: ${first.output.summary}`);

    const { report = first.output, checks } = await this.verify(run, w, s.id, dirs, first);
    if (run.signal.aborted) throw new AgentError('Cancelled');
    const commit = await this.commit(w, s.title) ?? task.steps[s.id]?.commit;
    const broken = checks.filter(isBroken);
    // Commit even on failure, so the work shows in the diff and a retry starts from it.
    task.steps[s.id] = {
      status: broken.length ? 'failed' : 'done', report, checks, ...(commit ? { commit } : {}),
      ...(broken.length ? { error: `Still failing: ${broken.map((c) => c.command).join(', ')}` } : {}),
    };
    this.store.save(task);
    if (broken.length) this.log(task, 'error', task.steps[s.id]!.error!, s.id);
    else this.log(task, 'phase', `finished: ${report.summary}`, s.id);
  }

  /** Checks the worktree and, if the changes broke something, gives the agent one attempt to fix it. */
  private async verify(run: Run, w: Workspace, id: string, dirs: string[], session?: AgentResult<StepReport>): Promise<{ report?: StepReport; checks: CheckResult[] }> {
    const checks = await this.check(run, w, id);
    const broken = checks.filter(isBroken);
    if (!broken.length) return { checks };
    const fix = await this.call(run, id, {
      role: P.WORK, prompt: P.repairPrompt(broken, session ? undefined : run.task), schema: StepReport, cwd: w.path, dirs, write: true,
      ...(session ? { resume: { sessionId: session.sessionId, priorCostUsd: session.sessionCostUsd } } : {}),
    });
    return { report: fix.output, checks: await this.check(run, w, id) };
  }

  private async changedFiles(w: Workspace) {
    const [committed, pending] = await Promise.all([
      git(w.path, 'diff', '--name-only', w.base), git(w.path, 'ls-files', '--others', '--exclude-standard'),
    ]);
    return [...committed.split('\n'), ...pending.split('\n')].filter(Boolean);
  }

  /** Checks run by the orchestrator itself: it does not take the agent's word for it. */
  private async check(run: Run, w: Workspace, step: string): Promise<CheckResult[]> {
    const repo = run.repos.get(w.repo)!;
    const files = await this.changedFiles(w);
    if (!repo.checks.length || files.every(isDoc)) return [];
    // The agent may have installed them already; otherwise a new worktree has no dependencies.
    const setup = needsSetup(w.path) ? repo.setup : [];
    // Stage what the agent left, so that whatever these commands generate stays out of the commit.
    await git(w.path, 'add', '-A');
    const results: CheckResult[] = [];
    for (const command of [...setup, ...repo.checks]) {
      this.log(run.task, 'check', `running ${command}`, step);
      const r = await sh(command, w.path, run.signal);
      if (run.signal.aborted) throw new AgentError('Cancelled');
      this.log(run.task, 'check', `${r.ok ? 'passed' : 'failed'}: ${command}`, step);
      results.push({ command, ...r });
      if (!r.ok && !repo.checks.includes(command)) break;
    }
    await this.discard(w.path);
    return this.compareWithBase(run, w, step, repo, results);
  }

  /** Discards whatever commands have generated since the last `git add`. */
  private async discard(dir: string) {
    await git(dir, 'checkout-index', '--all', '--force');
    await git(dir, 'clean', '-fdq');
  }

  /** Creates temporary worktrees, runs `fn` and removes them. */
  private async withTemporary(run: Run, step: string | undefined, copies: { source: string; dir: string; commit: string }[], fn: () => Promise<void>) {
    const remove = async ({ source, dir }: { source: string; dir: string }) => {
      if (fs.existsSync(dir)) await git(source, 'worktree', 'remove', '--force', dir).catch(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
      await git(source, 'worktree', 'prune');
    };
    try {
      for (const c of copies) {
        await remove(c);
        fs.mkdirSync(path.dirname(c.dir), { recursive: true });
        await git(c.source, 'worktree', 'add', '--detach', c.dir, c.commit);
      }
      await fn();
    } catch (e) {
      this.log(run.task, 'error', `Could not check the starting commit: ${message(e)}`, step);
    } finally {
      for (const c of copies) await remove(c).catch((e) => this.log(run.task, 'error', `Could not delete ${c.dir}: ${message(e)}`, step));
    }
    if (run.signal.aborted) throw new AgentError('Cancelled');
  }

  /** Marks failures that already existed. Only looks at the starting commit if something fails, because it takes an install. */
  private async compareWithBase(run: Run, w: Workspace, step: string, repo: Repo, results: CheckResult[]): Promise<CheckResult[]> {
    const known = w.baseline ??= {};
    const missing = results.filter((c) => !c.ok && !(c.command in known)).map((c) => c.command);
    if (missing.length) {
      const dir = this.store.worktree(run.task.id, `.base-${w.repo}`);
      this.log(run.task, 'check', 'checking whether it already failed before the changes', step);
      await this.withTemporary(run, step, [{ source: w.source, dir, commit: w.base }], async () => {
        const pending = missing.filter((c) => repo.checks.includes(c));
        for (const command of [...repo.setup, ...pending]) {
          const { ok } = await sh(command, dir, run.signal);
          if (run.signal.aborted) break;
          if (missing.includes(command)) known[command] = ok;
          // If the install fails, failing checks on the base prove nothing.
          if (!ok && !repo.checks.includes(command)) break;
        }
      });
    }
    return results.map((c) => (!c.ok && known[c.command] === false ? { ...c, preexisting: true } : c));
  }

  private async changedCode(task: Task): Promise<string[]> {
    const spaces = Object.values(task.workspaces);
    const files = await Promise.all(spaces.map((w) => this.changedFiles(w)));
    return spaces.filter((_, i) => !files[i]!.every(isDoc)).map((w) => w.repo);
  }

  private suites(changed: string[]): Integration[] {
    return this.config.integration.filter((i) => i.repos.some((r) => changed.includes(r)));
  }

  /** Tests related repos together, with the task's changes and the latest commit of the untouched ones. */
  private async integrate(run: Run) {
    const { task } = run;
    task.integration = [];
    const suites = this.suites(await this.changedCode(task));
    if (!suites.length) return;
    const names = [...new Set(suites.flatMap((i) => i.repos))];
    const copies: Record<string, { source: string; path: string; base: string }> = {};
    for (const n of names) copies[n] = task.workspaces[n] ?? await this.reference(run, n);
    const dirs = Object.fromEntries(names.map((n) => [n, copies[n]!.path]));
    for (const d of Object.values(dirs)) await git(d, 'add', '-A');
    const results: { suite: Integration; checks: CheckResult[] }[] = [];
    try {
      for (const suite of suites) results.push({ suite, checks: await this.runSuite(run, suite, dirs) });
    } finally {
      for (const d of Object.values(dirs)) await this.discard(d);
    }

    const known = task.integrationBaseline ??= {};
    const doubtful = results.filter((r) => r.checks.some((c) => !c.ok && !(c.command in known))).map((r) => r.suite);
    if (doubtful.length) {
      this.log(task, 'check', 'checking whether integration already failed before the changes');
      const root = this.store.worktree(task.id, '.base');
      const bases = Object.fromEntries([...new Set(doubtful.flatMap((i) => i.repos))].map((n) => [n, path.join(root, n)]));
      await this.withTemporary(run, undefined, Object.entries(bases).map(([n, dir]) => ({ source: copies[n]!.source, dir, commit: copies[n]!.base })), async () => {
        for (const suite of doubtful) for (const c of await this.runSuite(run, suite, bases)) known[c.command] = c.ok;
      });
    }
    task.integration = results.flatMap((r) => r.checks).map((c) => (!c.ok && known[c.command] === false ? { ...c, preexisting: true } : c));
    this.store.save(task);
  }

  private async runSuite(run: Run, suite: Integration, dirs: Record<string, string>): Promise<CheckResult[]> {
    const results: CheckResult[] = [];
    const env = Object.fromEntries(suite.repos.map((r) => [`ORQ_REPO_${r.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`, dirs[r]!]));
    const exec = async (label: string, command: string, dir: string) => {
      this.log(run.task, 'check', `running ${label}`);
      const r = await sh(command, dir, run.signal, undefined, env);
      if (run.signal.aborted) throw new AgentError('Cancelled');
      this.log(run.task, 'check', `${r.ok ? 'passed' : 'failed'}: ${label}`);
      results.push({ command: label, ...r });
      return r.ok;
    };
    for (const name of suite.repos) {
      if (!needsSetup(dirs[name]!)) continue;
      for (const command of run.repos.get(name)!.setup) if (!await exec(`${suite.name} · install ${name}: ${command}`, command, dirs[name]!)) return results;
    }
    for (const command of suite.commands) await exec(`${suite.name}: ${command}`, command, dirs[suite.cwd ?? suite.repos[0]!]!);
    return results;
  }

  private async commit(w: Workspace, title: string): Promise<string | undefined> {
    await git(w.path, 'add', '-A');
    if (!await git(w.path, 'status', '--porcelain')) return undefined;
    await git(w.path, 'commit', '-m', title);
    return git(w.path, 'rev-parse', 'HEAD');
  }

  private async review(run: Run) {
    const { task } = run;
    const spaces = Object.values(task.workspaces);
    // Leftovers from an interrupted fix, or manual edits: whatever gets tested has to be on the branch.
    for (const w of spaces) {
      const commit = await this.commit(w, 'Save pending review changes');
      if (commit) task.steps[revisionId(w.repo)] = { ...task.steps[revisionId(w.repo)], status: 'pending', commit };
    }
    // Fixes from an earlier review whose checks were failing: check them again after a retry.
    await Promise.all(spaces.map(async (w) => {
      const id = revisionId(w.repo);
      const previous = task.steps[id];
      if (previous?.status !== 'pending') return;
      const dirs = this.related(task, w.repo);
      const { report = previous.report, checks } = await this.verify(run, w, id, dirs);
      const commit = await this.commit(w, 'Fix checks after review') ?? previous.commit;
      task.steps[id] = { status: 'done', checks, ...(report ? { report } : {}), ...(commit ? { commit } : {}) };
      this.store.save(task);
    }));
    const changed = (await Promise.all(spaces.map((w) => this.changedFiles(w)))).some((f) => f.length);
    if (!changed) task.warnings.push('The agents made no changes.');
    await this.integrate(run);
    // Without reliable checks, the review is the only control; for trivial tasks a warning is enough.
    const unverified = task.triage!.depth !== 'trivial' && (await this.unverified(task)).length > 0;
    if (changed && (task.triage!.depth === 'deep' || spaces.length > 1 || unverified || task.integration!.some(isBroken))) {
      task.review = await this.reviewOnce(run, spaces);
      const blocking = task.review.issues.filter((i) => i.blocking);
      const targets = spaces.filter((w) => blocking.some((i) => i.repo === w.repo));
      if (targets.length) {
        await Promise.all(targets.map((w) => this.fix(run, w, blocking)));
        await this.integrate(run);
        task.review = await this.reviewOnce(run, spaces);
      }
    }
    task.warnings = [...task.warnings.filter((x) => !x.startsWith(UNVERIFIED)), ...await this.unverified(task)];
    const broken = [...this.lastChecks(task).values(), task.integration!].flat().some(isBroken);
    task.status = broken || !changed || task.review?.issues.some((i) => i.blocking) ? 'issues' : 'done';
  }

  /** Only each repo's last check counts: a later one may have fixed an earlier one. */
  private lastChecks(task: Task): Map<string, CheckResult[]> {
    const last = new Map<string, CheckResult[]>();
    for (const s of task.plan!.steps) last.set(s.repo, task.steps[s.id]!.checks ?? []);
    for (const { repo } of Object.values(task.workspaces)) { const c = task.steps[revisionId(repo)]?.checks; if (c) last.set(repo, c); }
    return last;
  }

  /** Warnings for repos whose code changes are not fully backed by any check. */
  private async unverified(task: Task): Promise<string[]> {
    const last = this.lastChecks(task);
    const by = task.review ? 'only another agent has reviewed the changes' : 'nobody has reviewed the changes';
    const changed = await this.changedCode(task);
    const warnings = changed.flatMap((repo) => {
      const checks = last.get(repo) ?? [];
      const old = checks.filter((c) => c.preexisting).map((c) => c.command);
      if (!checks.length) return [`${UNVERIFIED}${repo} has no checks; ${by}. You can define them in repos.${repo}.checks.`];
      if (old.length) return [`${UNVERIFIED}these checks in ${repo} already failed before the changes: ${old.join(', ')}. This could hide new failures; ${by}.`];
      return [];
    });
    const suites = this.suites(changed);
    const apart = changed.filter((r) => !suites.some((i) => i.repos.includes(r)));
    if (changed.length > 1 && apart.length) warnings.push(`${UNVERIFIED}no integration check covers ${apart.join(', ')}; each repo was checked separately. You can define one in integration.`);
    const old = (task.integration ?? []).filter((c) => c.preexisting).map((c) => c.command);
    if (old.length) warnings.push(`${UNVERIFIED}integration already failed before the changes: ${old.join(', ')}. This could hide new failures; ${by}.`);
    return warnings;
  }

  private async reviewOnce(run: Run, spaces: Workspace[]): Promise<Review> {
    const { task } = run;
    const file = path.join(this.store.dir(task.id), 'review.diff');
    const diffs = await Promise.all(spaces.map(async (w) => `##### REPO ${w.repo} (${w.path})\n${await git(w.path, 'diff', w.base, 'HEAD')}`));
    fs.writeFileSync(file, diffs.join('\n\n'));
    this.log(task, 'phase', 'reviewing the changes');
    const { output } = await this.call(run, undefined, {
      role: P.REVIEW, prompt: P.reviewPrompt(task, spaces, file), schema: Review, cwd: spaces[0]!.path,
      dirs: [...spaces.slice(1).map((w) => w.path), path.dirname(file)],
    });
    return output;
  }

  private async fix(run: Run, w: Workspace, issues: Review['issues']) {
    const id = revisionId(w.repo);
    const dirs = this.related(run.task, w.repo);
    const first = await this.call(run, id, { role: P.WORK, prompt: P.fixPrompt(run.task, w.repo, issues), schema: StepReport, cwd: w.path, dirs, write: true });
    const { report = first.output, checks } = await this.verify(run, w, id, dirs, first);
    const commit = await this.commit(w, 'Fix review issues');
    run.task.steps[id] = { status: 'done', report, checks, ...(commit ? { commit } : {}) };
    this.store.save(run.task);
  }
}
