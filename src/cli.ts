#!/usr/bin/env node
import readline from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, styleText } from 'node:util';
import { home, loadConfig } from './config.ts';
import { Engine, isResting } from './engine.ts';
import { scanRepos } from './repos.ts';
import { startServer } from './server.ts';
import { Store } from './store.ts';
import { concernsOf, type CheckResult, type Task } from './types.ts';

const HELP = `orq: multi-repo agent orchestrator

  orq "<task>"                Create a task and follow it live
      --always                Ask for approval even if the task is simple
      --no-input              Never prompt in the terminal: stop and exit
  orq list                    List tasks
  orq show <id>               Status, plan and result (--json for data)
  orq approve <id>            Approve the plan and run it
  orq reply <id> "<text>"     Answer questions or request plan changes
  orq allow|deny <id>         Resolve an agent's pending permissions
  orq retry <id>              Retry what failed or resume an interrupted task
  orq cancel <id>             Cancel
  orq diff <id>               Changes in every repo
  orq clean <id>              Remove the worktrees and keep the branches
  orq repos                   Detected repos
  orq web [--port 4317]       Local web panel`;

const DEPTH = { trivial: 'trivial', standard: 'standard', deep: 'deep' } as const;
const STATUS: Record<Task['status'], string> = {
  queued: 'triaging', planning: 'planning', needs_input: 'needs input', awaiting_approval: 'awaiting approval',
  executing: 'running', reviewing: 'reviewing', done: 'done', issues: 'finished with issues', failed: 'failed', cancelled: 'cancelled',
};
const dim = (s: string) => styleText('dim', s);
const bold = (s: string) => styleText('bold', s);
/** The SDK reports usage at API prices; with a subscription it is not a charge. */
const usd = (n: number) => `~$${n.toFixed(2)} API value`;

const printCheck = (c: CheckResult) => console.log(`    ${c.ok ? styleText('green', 'ok') : c.preexisting ? styleText('yellow', 'already failing') : styleText('red', 'failed')} ${c.command}`);

function printPlan(t: Task) {
  if (t.triage) {
    console.log(`\n${bold(t.triage.title)}  ${dim(`depth: ${DEPTH[t.triage.depth]}`)}`);
    console.log(`${t.triage.rationale}`);
    for (const r of t.triage.repos) console.log(`  ${r.role === 'modify' ? 'change' : 'consult'} ${bold(r.name)}: ${r.why}`);
  }
  if (t.triage?.questions.length && t.status === 'needs_input') console.log(`\n${t.triage.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`);
  if (t.plan) {
    console.log(`\n${bold('Plan')}  ${t.plan.overview}`);
    if (t.plan.contracts) console.log(`\nContracts: ${t.plan.contracts}`);
    for (const s of t.plan.steps) {
      const st = t.steps[s.id];
      console.log(`\n  ${bold(s.id)} · ${s.repo} · ${s.title}${s.dependsOn.length ? dim(` (after ${s.dependsOn.join(', ')})`) : ''}${st && st.status !== 'pending' ? ` [${st.status}]` : ''}`);
      if (st?.report) {
        console.log(`    ${st.report.summary}`);
      } else console.log(dim(`    ${s.instructions.replace(/\n/g, '\n    ')}`));
      if (st?.error) console.log(styleText('red', `    ${st.error}`));
      st?.checks?.forEach(printCheck);
    }
    t.plan.risks.forEach((r) => console.log(styleText('yellow', `\n  Risk: ${r}`)));
  }
  t.warnings.forEach((w) => console.log(styleText('yellow', `\n  Warning: ${w}`)));
}

function printResult(t: Task) {
  if (t.answer) console.log(`\n${t.answer}`);
  if (t.integration?.length) { console.log(`\n${bold('Integration')}`); t.integration.forEach(printCheck); }
  if (t.review) {
    console.log(`\n${bold('Review')}  ${t.review.verdict}`);
    t.review.issues.forEach((i) => console.log(`  ${i.blocking ? styleText('red', 'blocking') : 'minor'} ${i.repo}/${i.file}: ${i.problem}`));
  }
  const concerns = concernsOf(t);
  if (concerns.length) {
    console.log(`\n${bold('Agent concerns')}`);
    concerns.forEach((c) => console.log(styleText('yellow', `  ! [${c.step}] ${c.text}`)));
  }
  if (t.error) console.log(styleText('red', `\n${t.error}`));
  const spaces = Object.values(t.workspaces);
  if (spaces.length && isResting(t.status)) {
    console.log(`\n${bold('Local branches')} (not pushed)`);
    spaces.forEach((w) => console.log(`  ${w.repo}: git -C "${w.source}" merge ${w.branch}`));
  }
  console.log(dim(`\n${t.id} · ${STATUS[t.status]}${concerns.length ? ` · concerns: ${concerns.length}` : ''} · ${usd(t.costUsd)}`));
}

/** Advances the task while showing its events and, in a terminal, collects whatever it needs from the user. */
async function follow(engine: Engine, id: string, interactive: boolean): Promise<Task> {
  const { store } = engine;
  const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  let interrupted = false;
  const stop = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.log('\nCancelling… (Ctrl+C again to quit now)');
    try { engine.cancel(id); } catch { /* already finished */ }
    rl?.close();
  };
  process.on('SIGINT', stop);
  rl?.on('SIGINT', stop);
  let seen = store.events(id).length;
  const flush = () => {
    const events = store.events(id, seen);
    seen += events.length;
    for (const e of events) {
      const line = `${e.step ? `[${e.step}] ` : ''}${e.kind === 'phase' ? (STATUS[e.msg as Task['status']] ?? e.msg) : e.msg}`;
      console.log(e.kind === 'phase' ? styleText('cyan', line) : e.kind === 'error' ? styleText('red', line) : e.kind === 'check' ? line : dim(line));
    }
  };
  try {
    while (true) {
      let finished = false;
      const work = engine.advance(id).finally(() => { finished = true; });
      work.catch(() => {});
      while (!finished) {
        flush();
        const ask = rl && !interrupted ? store.load(id).asks[0] : undefined;
        if (ask) {
          const a = await rl!.question(`\n${bold(ask.title)}\n  ${ask.detail}\nAllow? [y/N] `).catch(() => 'n');
          try { store.answerAsk(id, ask.id, /^(s|y)/i.test(a.trim())); } catch { /* answered from the panel */ }
          while (!finished && store.load(id).asks.some((x) => x.id === ask.id)) await sleep(100);
        }
        await sleep(200);
      }
      const task = await work;
      flush();
      printPlan(task);
      if (!rl || interrupted || (task.status !== 'awaiting_approval' && task.status !== 'needs_input')) { printResult(task); return task; }
      const approving = task.status === 'awaiting_approval';
      const text = (await rl.question(approving ? '\nRun it? [y = yes, n = quit, or type what to change] ' : '\nYour answer (empty = quit): ').catch(() => '')).trim();
      if (interrupted || !text || /^(n|no)$/i.test(text)) { console.log(`The task is saved: orq show ${id}`); return task; }
      if (approving && /^(s|si|sí|y|yes)$/i.test(text)) engine.approve(id);
      else engine.reply(id, text);
    }
  } finally {
    process.off('SIGINT', stop);
    rl?.close();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      always: { type: 'boolean' }, 'no-input': { type: 'boolean' }, json: { type: 'boolean' },
      port: { type: 'string', default: '4317' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, id = '', ...rest] = positionals;
  if (values.help || !cmd) return console.log(HELP);
  const config = loadConfig();
  const engine = new Engine(config, new Store(home()));
  const { store } = engine;
  const interactive = !values['no-input'] && !!process.stdin.isTTY && !!process.stdout.isTTY;
  const go = async (taskId: string) => {
    const t = await follow(engine, taskId, interactive);
    if (t.status === 'failed' || t.status === 'cancelled') process.exitCode = 1;
  };

  switch (cmd) {
    case 'web': await startServer(engine, Number(values.port)); return;
    case 'repos':
      for (const r of await scanRepos(config)) {
        console.log(`${bold(r.name)}  ${dim(`${r.branch}${r.dirty ? `, ${r.dirty} uncommitted changes` : ''}`)}\n  ${r.stack.join(', ') || 'stack not recognized'}\n  checks: ${r.checks.join(', ') || 'none'}`);
      }
      return;
    case 'list':
      for (const t of store.list()) {
        const stale = !isResting(t.status) && !store.isLive(t.id);
        console.log(`${t.id}  ${(stale ? 'interrupted' : STATUS[t.status]).padEnd(20)} ${usd(t.costUsd).padStart(16)}  ${t.triage?.title ?? t.prompt.slice(0, 70)}`);
      }
      return;
    case 'show': {
      const t = store.load(id);
      if (values.json) return console.log(JSON.stringify({ ...t, live: store.isLive(id) }, null, 2));
      printPlan(t);
      t.asks.forEach((a) => console.log(styleText('yellow', `\nPending permission [${a.step}] ${a.title}\n  ${a.detail}`)));
      return printResult(t);
    }
    case 'approve': engine.approve(id); return go(id);
    case 'reply': engine.reply(id, rest.join(' ')); return go(id);
    case 'retry': engine.retry(id); return go(id);
    case 'allow': case 'deny': {
      const { asks } = store.load(id);
      asks.forEach((a) => store.answerAsk(id, a.id, cmd === 'allow'));
      return console.log(asks.length ? `Permissions answered: ${asks.length}` : 'No pending permissions');
    }
    case 'cancel': engine.cancel(id); return console.log('Cancellation requested');
    case 'diff':
      for (const d of await engine.diff(id)) console.log(`${bold(`# ${d.repo}`)} ${dim(d.branch)}\n${d.stat}\n\n${d.diff}\n`);
      return;
    case 'clean': {
      const kept = await engine.clean(id);
      return console.log(kept.length ? `Could not remove:\n${kept.join('\n')}` : 'Worktrees removed. The branches are still in each repo.');
    }
    default: {
      // A single word is almost always a mistyped command, and a task uses up quota.
      if (positionals.length === 1 && !/\s/.test(cmd)) throw new Error(`Unknown command: ${cmd}. Use orq --help`);
      return go(engine.create(positionals.join(' '), values.always ? 'always' : undefined).id);
    }
  }
}

main().catch((e) => { console.error(styleText('red', e instanceof Error ? e.message : String(e))); process.exitCode = 1; });
