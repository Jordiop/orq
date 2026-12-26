import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { DENY, guard, type AgentRequest, type RunAgent } from '../src/agent.ts';
import type { Config } from '../src/config.ts';
import { Engine, planProblem } from '../src/engine.ts';
import { startServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { concernsOf, type PlanStep, type Triage } from '../src/types.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orq-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const step = (id: string, repo: string, dependsOn: string[] = []): PlanStep => ({ id, repo, title: `Paso ${id}`, instructions: 'x', acceptance: [], dependsOn });

/** Passes on the starting commit and fails with the agent's change, unless `ok` exists. */
const BREAKS = `node -e "const f=require('fs');process.exit(f.existsSync('nuevo.js')&&!f.existsSync('ok')?1:0)"`;

type Handler = (req: AgentRequest<unknown>, kind: string) => unknown;
let n = 0;
function setup(triage: Partial<Triage>, steps: PlanStep[], extra: Handler = () => undefined, checks: string[] = [], integration: Config['integration'] = []) {
  const dir = path.join(tmp, String(n++));
  for (const r of ['api', 'web']) {
    const p = path.join(dir, 'repos', r);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'a.js'), '1\n');
    git(p, 'init', '-q', '-b', 'main');
    git(p, 'config', 'user.name', 'T');
    git(p, 'config', 'user.email', 't@example.com');
    git(p, 'add', '-A');
    git(p, 'commit', '-qm', 'base');
  }
  const policy = { effort: 'low' as const, budgetUsd: 5 };
  const config: Config = {
    roots: [path.join(dir, 'repos')], exclude: [], autonomy: 'depth', model: 'm', concurrency: 3,
    depth: { trivial: policy, standard: policy, deep: policy }, repos: { api: { setup: [], checks }, web: { setup: [], checks: [] } }, integration,
  };
  const calls: string[] = [];
  const agent: RunAgent = async (req) => {
    const keys = Object.keys((req.schema as unknown as { shape: object }).shape);
    const kind = keys.includes('kind') ? 'triage' : keys.includes('steps') ? 'plan' : keys.includes('verdict') ? 'review' : keys.includes('answer') ? 'answer' : req.resume ? 'repair' : 'work';
    calls.push(kind);
    let output = await extra(req as AgentRequest<unknown>, kind);
    if (output === undefined) {
      if (kind === 'triage') output = { kind: 'change', title: 'Título ñ', summary: '', depth: 'standard', rationale: '', repos: [{ name: 'api', role: 'modify', why: '' }], questions: [], ...triage };
      else if (kind === 'plan') output = { overview: '', contracts: '', steps, risks: [] };
      else if (kind === 'review') output = { verdict: 'bien', issues: [] };
      else {
        fs.appendFileSync(path.join(req.cwd, 'nuevo.js'), 'x\n');
        output = { status: 'done', summary: 'hecho', handoff: '', concerns: [] };
      }
    }
    return { output: req.schema.parse(output), costUsd: 0.1, sessionId: 's', sessionCostUsd: 0.1 };
  };
  const store = new Store(path.join(dir, 'home'));
  return { engine: new Engine(config, store, agent), store, calls, repo: (r: string) => path.join(dir, 'repos', r) };
}

describe('orquestador', { concurrency: 6 }, () => {
test('una tarea trivial se ejecuta sin planificador ni aprobación y no toca el clon original', async () => {
  const x = setup({ depth: 'trivial' }, []);
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(x.calls, ['triage', 'work']);
  assert.equal(git(x.repo('api'), 'status', '--porcelain'), '');
  assert.equal(git(x.repo('api'), 'branch', '--show-current'), 'main');
  assert.match(t.workspaces.api!.branch, /^orq\/[a-z0-9]{6}-titulo-n$/);
  assert.match((await x.engine.diff(t.id))[0]!.diff, /nuevo\.js/);
  assert.deepEqual(await x.engine.clean(t.id), []);
  assert.ok(!fs.existsSync(t.workspaces.api!.path));
  assert.ok(git(x.repo('api'), 'branch', '--list', 'orq/*'));
});

test('el modo "always" exige aprobación incluso en tareas triviales', async () => {
  const x = setup({ depth: 'trivial' }, []);
  const t = await x.engine.advance(x.engine.create('cambia', 'always').id);
  assert.equal(t.status, 'awaiting_approval');
  assert.deepEqual(t.workspaces, {});
});

test('multirepo: espera aprobación, respeta dependencias, ve cambios previos y revisa', async () => {
  const order: string[] = [];
  const x = setup({ repos: [{ name: 'api', role: 'modify', why: '' }, { name: 'web', role: 'modify', why: '' }] },
    [step('w', 'web', ['a']), step('a', 'api')], (req, kind) => {
      if (kind !== 'work') return;
      order.push(path.basename(req.cwd));
      if (order.length === 2) assert.ok(req.dirs!.some((d) => fs.existsSync(path.join(d, 'nuevo.js'))));
    });
  const { id } = x.engine.create('cambia');
  assert.equal((await x.engine.advance(id)).status, 'awaiting_approval');
  assert.deepEqual(order, []);
  x.engine.approve(id);
  const t = await x.engine.advance(id);
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(order, ['api', 'web']);
  assert.equal(x.calls.at(-1), 'review');
});

test('los pasos independientes van en paralelo', async () => {
  let active = 0, peak = 0;
  const x = setup({ depth: 'standard' }, [step('a', 'api'), step('w', 'web')], async (_r, kind) => {
    if (kind !== 'work') return;
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 1500));
    active--;
    return { status: 'done', summary: '', handoff: '', concerns: [] };
  });
  const { id } = x.engine.create('cambia');
  await x.engine.advance(id);
  x.engine.approve(id);
  const t = await x.engine.advance(id);
  assert.equal(peak, 2);
  assert.equal(t.status, 'issues', 'sin cambios no se da por buena');
});

test('si una comprobación falla, el agente la repara y se vuelve a ejecutar', async () => {
  const x = setup({}, [step('a', 'api')], (req, kind) => {
    if (kind === 'repair') { fs.writeFileSync(path.join(req.cwd, 'ok'), ''); return { status: 'done', summary: 'reparado', handoff: '', concerns: [] }; }
  }, [BREAKS]);
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.equal(t.status, 'done', t.error);
  assert.ok(x.calls.includes('repair'));
  assert.equal(t.steps.a!.checks![0]!.ok, true);
});

test('lo que generan las comprobaciones no entra en el commit', async () => {
  const x = setup({}, [step('a', 'api')], undefined, [`node -e "const f=require('fs');f.writeFileSync('basura','');f.writeFileSync('a.js','roto')"`]);
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.equal(t.status, 'done', t.error);
  const [d] = await x.engine.diff(t.id);
  assert.match(d!.diff, /nuevo\.js/);
  assert.doesNotMatch(d!.diff, /basura|roto/);
  assert.equal(git(t.workspaces.api!.path, 'status', '--porcelain'), '');
});

test('si la comprobación sigue fallando, la tarea no aparece como terminada', async () => {
  const x = setup({}, [step('a', 'api')], undefined, [BREAKS]);
  assert.equal((await x.engine.advance(x.engine.create('cambia').id)).status, 'issues');
});

test('sin comprobaciones, una tarea estándar pasa por revisión y avisa; una trivial solo avisa', async () => {
  const x = setup({}, [step('a', 'api')]);
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(x.calls, ['triage', 'plan', 'work', 'review']);
  assert.match(t.warnings.join(), /Not verified: api has no checks; only another agent has reviewed the changes/);
  const y = setup({ depth: 'trivial' }, []);
  const u = await y.engine.advance(y.engine.create('cambia').id);
  assert.deepEqual(y.calls, ['triage', 'work']);
  assert.match(u.warnings.join(), /nobody has reviewed the changes/);
});

test('con comprobaciones correctas no hay revisión extra ni aviso', async () => {
  const x = setup({}, [step('a', 'api')], undefined, ['node -e "process.exit(0)"']);
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(x.calls, ['triage', 'plan', 'work']);
  assert.deepEqual(t.warnings, []);
});

test('un fallo que ya existía no se repara ni cuenta como problema, pero se avisa y se revisa', async () => {
  const x = setup({}, [step('a', 'api')], undefined, ['node -e "process.exit(1)"']);
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(x.calls, ['triage', 'plan', 'work', 'review']);
  assert.equal(t.steps.a!.checks![0]!.preexisting, true);
  assert.match(t.warnings.join(), /already failed before the changes/);
  assert.equal(git(x.repo('api'), 'worktree', 'list').split('\n').length, 2, 'el worktree de la base se borra');
});

test('si un paso deja comprobaciones rotas, no se ejecuta nada encima y el reintento parte de su commit', async () => {
  let fixed = false;
  const x = setup({}, [step('a', 'api'), step('b', 'api'), step('w', 'web', ['a'])], (req, kind) => {
    if (kind !== 'work' || !fixed || path.basename(req.cwd) !== 'api' || !req.prompt.includes('Paso a')) return;
    assert.match(req.prompt, /An earlier attempt at this step is already in the latest commit/);
    fs.writeFileSync(path.join(req.cwd, 'ok'), '');
    return { status: 'done', summary: '', handoff: '', concerns: [] };
  }, [BREAKS]);
  const { id } = x.engine.create('cambia');
  await x.engine.advance(id);
  x.engine.approve(id);
  const t = await x.engine.advance(id);
  assert.equal(t.status, 'failed');
  assert.deepEqual(['a', 'b', 'w'].map((s) => t.steps[s]!.status), ['failed', 'skipped', 'skipped']);
  assert.match((await x.engine.diff(id))[0]!.diff, /nuevo\.js/);
  fixed = true;
  x.engine.retry(id);
  const u = await x.engine.advance(id);
  assert.equal(u.status, 'done', u.error);
});

test('reintentar vuelve a comprobar las correcciones de la revisión: pasan si están bien y siguen en rojo si no', async () => {
  let reviews = 0;
  const flag = path.join(tmp, 'arreglado').replaceAll('\\', '/');
  const x = setup({ depth: 'deep' }, [step('a', 'api')], (req, kind) => {
    if (kind === 'review' && reviews++ === 0) return { verdict: '', issues: [{ repo: 'api', file: 'a.js', blocking: true, problem: 'x' }] };
    if (req.prompt.includes('The review found')) fs.writeFileSync(path.join(req.cwd, 'malo'), '');
  }, [`node -e "const f=require('fs');process.exit(f.existsSync('malo')&&!f.existsSync('${flag}')?1:0)"`]);
  const { id } = x.engine.create('cambia');
  await x.engine.advance(id);
  x.engine.approve(id);
  assert.equal((await x.engine.advance(id)).status, 'issues');
  x.engine.retry(id);
  assert.equal((await x.engine.advance(id)).status, 'issues', 'sigue rota');
  fs.writeFileSync(flag, '');
  x.engine.retry(id);
  const t = await x.engine.advance(id);
  assert.equal(t.status, 'done', t.error);
  assert.equal(t.steps['revision-api']!.checks![0]!.ok, true);
});

test('un fallo omite lo que depende de él y se puede reintentar', async () => {
  let broken = true;
  const x = setup({}, [step('a', 'api'), step('w', 'web', ['a'])], (_r, kind) => { if (kind === 'work' && broken) throw new Error('ups'); });
  const { id } = x.engine.create('cambia');
  await x.engine.advance(id);
  x.engine.approve(id);
  const t = await x.engine.advance(id);
  assert.equal(t.status, 'failed');
  assert.equal(t.steps.a!.status, 'failed');
  assert.equal(t.steps.w!.status, 'skipped');
  broken = false;
  x.engine.retry(id);
  assert.equal((await x.engine.advance(id)).status, 'done');
});

test('las preguntas detienen la tarea y la respuesta llega al clasificador', async () => {
  let asked = false;
  const x = setup({ depth: 'trivial' }, [], (req, kind) => {
    if (kind !== 'triage') return;
    if (asked) { assert.match(req.prompt, /el azul/); return; }
    asked = true;
    return { kind: 'change', title: 'T', summary: '', depth: 'trivial', rationale: '', repos: [], questions: ['¿Cuál?'] };
  });
  const { id } = x.engine.create('cambia');
  assert.equal((await x.engine.advance(id)).status, 'needs_input');
  assert.throws(() => x.engine.approve(id));
  x.engine.reply(id, 'el azul');
  assert.equal((await x.engine.advance(id)).status, 'done');
});

test('cancelar detiene la tarea; reintentarla sin plan aprobado vuelve a pedir aprobación', async () => {
  const x = setup({ depth: 'deep' }, [step('a', 'api')], (req, kind) => {
    if (kind === 'plan' && !cancelled) return new Promise((_, no) => req.signal.addEventListener('abort', () => no(new Error('abortado'))));
  });
  let cancelled = false;
  const { id } = x.engine.create('cambia');
  const p = x.engine.advance(id);
  await assert.rejects(x.engine.advance(id), /already running/);
  while (!x.calls.includes('plan')) await new Promise((r) => setTimeout(r, 50));
  x.engine.cancel(id);
  assert.equal((await p).status, 'cancelled');
  cancelled = true;
  x.engine.retry(id);
  assert.equal((await x.engine.advance(id)).status, 'awaiting_approval');
});

test('los permisos de un agente esperan la respuesta del usuario', async () => {
  let granted: boolean | undefined;
  const x = setup({ depth: 'trivial' }, [], async (req, kind) => { if (kind === 'work') granted = await req.onAsk!('Usar red', 'curl'); });
  const { id } = x.engine.create('cambia');
  const p = x.engine.advance(id);
  let ask;
  while (!(ask = x.store.load(id).asks[0])) await new Promise((r) => setTimeout(r, 50));
  x.store.answerAsk(id, ask.id, true);
  assert.equal((await p).status, 'done');
  assert.equal(granted, true);
});

const BOTH = [{ name: 'api', role: 'modify' as const, why: '' }, { name: 'web', role: 'modify' as const, why: '' }];
/** Fails if any repo in the check has the agent's change and api has no `contrato`. */
const JOINT: Config['integration'] = [{ name: 'juntos', repos: ['web', 'api'], commands: [
  `node -e "const f=require('fs');f.writeFileSync('basura','');const n=['../api','../web'].some(d=>f.existsSync(d+'/nuevo.js'));process.exit(n&&!f.existsSync(process.env.ORQ_REPO_API+'/contrato')?1:0)"`] }];

test('integración: el fallo conjunto llega al revisor, se corrige y se repite', async () => {
  let reviews = 0;
  const x = setup({ repos: BOTH }, [step('a', 'api'), step('w', 'web')], (req, kind) => {
    if (kind === 'review' && reviews++ === 0) {
      assert.match(req.prompt, /juntos: node .*: failed/);
      return { verdict: '', issues: [{ repo: 'api', file: 'a.js', blocking: true, problem: 'x' }] };
    }
    if (req.prompt.includes('The review found')) {
      assert.match(req.prompt, /Failing integration checks/);
      fs.writeFileSync(path.join(req.cwd, 'contrato'), '');
    }
  }, [], JOINT);
  const { id } = x.engine.create('cambia');
  await x.engine.advance(id);
  x.engine.approve(id);
  const t = await x.engine.advance(id);
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(t.integration!.map((c) => c.ok), [true]);
  assert.equal(reviews, 2);
  assert.doesNotMatch(t.warnings.join(), /integration/);
  for (const d of await x.engine.diff(id)) assert.doesNotMatch(d.diff, /basura/);
});

test('integración: si sigue fallando no se da por buena, y el reintento la repite', async () => {
  const x = setup({ depth: 'trivial' }, [], undefined, [], JOINT);
  const { id } = x.engine.create('cambia');
  const t = await x.engine.advance(id);
  assert.equal(t.status, 'issues');
  assert.deepEqual(x.calls, ['triage', 'work', 'review'], 'el fallo exige revisión aunque sea trivial');
  assert.ok(t.references!.web, 'el repo que no se modifica participa como copia');
  assert.equal(git(x.repo('web'), 'status', '--porcelain'), '');
  fs.writeFileSync(path.join(t.workspaces.api!.path, 'contrato'), '');
  x.engine.retry(id);
  assert.equal((await x.engine.advance(id)).status, 'done');
  assert.match((await x.engine.diff(id))[0]!.diff, /contrato/, 'lo que se ha probado está en la rama');
  assert.deepEqual(await x.engine.clean(id), []);
  for (const r of ['api', 'web']) assert.equal(git(x.repo(r), 'worktree', 'list').split('\n').length, 1);
});

test('integración: un fallo anterior a los cambios se avisa y no se atribuye a la tarea', async () => {
  const x = setup({ depth: 'trivial' }, [], undefined, [], [{ name: 'juntos', repos: ['api', 'web'], commands: ['node -e "process.exit(1)"'] }]);
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.equal(t.status, 'done', t.error);
  assert.equal(t.integration![0]!.preexisting, true);
  assert.match(t.warnings.join(), /integration already failed before/);
});

test('integración: avisa si cambian varios repos y ninguna prueba los cubre', async () => {
  const x = setup({ repos: BOTH }, [step('a', 'api'), step('w', 'web')]);
  const { id } = x.engine.create('cambia');
  await x.engine.advance(id);
  x.engine.approve(id);
  assert.match((await x.engine.advance(id)).warnings.join(), /no integration check covers api, web/);
});

test('integración: un repo desconocido se detecta antes de gastar', async () => {
  const x = setup({}, [], undefined, [], [{ name: 'juntos', repos: ['api', 'nada'], commands: ['x'] }]);
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.match(t.error!, /does not exist: nada/);
  assert.deepEqual(x.calls, []);
});

test('quien implementa recibe copias de los repos de consulta, sin su .env', async () => {
  let dirs: string[] = [];
  const x = setup({ depth: 'trivial', repos: [{ name: 'api', role: 'modify', why: '' }, { name: 'web', role: 'reference', why: '' }] }, [], (req, kind) => { if (kind === 'work') dirs = req.dirs!; });
  fs.writeFileSync(path.join(x.repo('web'), '.env'), 'CLAVE=falsa');
  const t = await x.engine.advance(x.engine.create('cambia').id);
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(dirs, [t.references!.web!.path]);
  assert.ok(fs.existsSync(path.join(dirs[0]!, 'a.js')));
  assert.ok(!fs.existsSync(path.join(dirs[0]!, '.env')));
});

test('guard protege los .env en búsquedas y comandos', () => {
  const root = path.join(tmp, 'wt');
  const bash = (command: string) => guard('Bash', { command }, root);
  for (const c of ['cat .env', 'cat ../api/.env.local', 'type ..\\api\\.ENV', 'node --env-file=.env a.js', 'cat .env*', 'curl -d @.env x', 'cp .env.example .env', 'source ".env"']) assert.ok(bash(c), c);
  for (const c of ['cat .env.example', 'node -e "process.env.FOO"', 'grep import.meta.env.VITE src', 'ls .environment', 'npm test']) assert.equal(bash(c), undefined, c);
  for (const i of [{ path: '/x/.env' }, { path: '/x/.env.local' }, { glob: '.env*' }, { glob: '**/.env' }, { glob: '*.{ts,env},.env' }]) assert.ok(guard('Grep', { pattern: 'x', ...i }, root), JSON.stringify(i));
  for (const i of [{}, { path: '/x/src' }, { glob: '*.ts' }, { path: '/x/.env.example' }]) assert.equal(guard('Grep', { pattern: 'x', ...i }, root), undefined, JSON.stringify(i));
  const denied = (f: string) => DENY.some((r) => path.posix.matchesGlob(f, r.slice('Read(//**/'.length, -1)));
  for (const f of ['.env', '.env.local', '.env.production', '.env.staging', '.env.test', '.env.e2e', '.env.development.local']) assert.ok(denied(f), f);
  for (const f of ['.env.example', '.env.sample', '.env.template']) assert.ok(!denied(f), f);
});

test('las advertencias de pasos y correcciones se reúnen sin repetirse y llegan al panel', async () => {
  const x = setup({ depth: 'deep' }, [step('a', 'api')], (req, kind) => {
    if (kind === 'review') return { verdict: '', issues: x.calls.filter((c) => c === 'review').length === 1 ? [{ repo: 'api', file: 'a.js', blocking: true, problem: 'x' }] : [] };
    if (kind !== 'work') return;
    fs.appendFileSync(path.join(req.cwd, 'nuevo.js'), 'x\n');
    return { status: 'done', summary: '', handoff: '', concerns: req.prompt.includes('The review found') ? ['ojo', 'otra'] : ['ojo'] };
  });
  const { id } = x.engine.create('cambia');
  await x.engine.advance(id);
  x.engine.approve(id);
  const t = await x.engine.advance(id);
  assert.equal(t.status, 'done', t.error);
  const expected = [{ step: 'a', text: 'ojo' }, { step: 'revision-api', text: 'otra' }];
  assert.deepEqual(concernsOf(t), expected);
  const server = await startServer(x.engine, 0);
  try {
    const { task } = await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/tasks/${id}`)).json() as { task: { concerns: unknown } };
    assert.deepEqual(task.concerns, expected);
  } finally { server.closeAllConnections(); server.close(); }
});

test('planProblem detecta planes que no se pueden ejecutar', () => {
  assert.equal(planProblem([step('a', 'api')], ['api']), undefined);
  assert.match(planProblem([step('a', 'api', ['b']), step('b', 'api', ['a'])], ['api'])!, /circular/);
  assert.match(planProblem([step('a', 'nada')], ['api'])!, /unknown/);
  assert.match(planProblem([step('a', 'api', ['z'])], ['api'])!, /does not exist/);
});

test('guard bloquea lo que nunca debe hacer un agente', () => {
  const root = path.join(tmp, 'wt');
  const bash = (command: string) => guard('Bash', { command }, root);
  for (const c of ['git push', 'git -C x push origin', 'npm test && git commit -m x', 'gh pr create', 'npm publish', 'npx vercel --prod', 'wrangler deploy']) assert.ok(bash(c), c);
  for (const c of ['git status', 'git diff HEAD', 'npm test', 'node build.js']) assert.equal(bash(c), undefined, c);
  assert.ok(guard('Write', { file_path: path.join(tmp, 'fuera.js') }, root));
  assert.ok(guard('Write', { file_path: root + '-otro/a.js' }, root));
  assert.equal(guard('Write', { file_path: path.join(root, 'src/a.js') }, root), undefined);
  assert.ok(guard('Read', { file_path: '/x/.env.local' }, root));
  assert.equal(guard('Read', { file_path: '/x/.env.example' }, root), undefined);
});

test('el panel rechaza otros orígenes y crea tareas desde el suyo', async () => {
  const x = setup({ depth: 'trivial' }, []);
  const server = await startServer(x.engine, 0);
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const post = (headers: Record<string, string>) => fetch(`${base}/api/action`, { method: 'POST', headers, body: JSON.stringify({ action: 'create', prompt: 'x', autonomy: 'depth' }) });
    assert.equal((await post({ 'content-type': 'application/json', origin: 'https://malo.example' })).status, 403);
    assert.equal((await post({ 'content-type': 'text/plain' })).status, 415);
    assert.equal(x.store.list().length, 0);
    const { id } = await (await post({ 'content-type': 'application/json', origin: base })).json() as { id: string };
    while (x.store.load(id).status !== 'done' || x.store.isLive(id)) await new Promise((r) => setTimeout(r, 100));
    const { events } = await (await fetch(`${base}/api/tasks/${id}`)).json() as { events: unknown[] };
    assert.ok(events.length);
  } finally { server.closeAllConnections(); server.close(); }
});
});
