import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Autonomy, Task, TaskEvent } from './types.ts';

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

/**
 * On-disk state shared by the CLI and the panel. Only the lock holder writes task.json;
 * other processes leave requests (cancel, answer) as separate files.
 */
export class Store {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
    fs.mkdirSync(path.join(root, 'tasks'), { recursive: true });
  }

  dir(id: string) {
    if (!/^[a-z0-9]{6}$/.test(id)) throw new Error(`Invalid task id: ${id}`);
    return path.join(this.root, 'tasks', id);
  }
  worktree(id: string, repo: string) { return path.join(this.root, 'wt', id, repo); }

  create(prompt: string, autonomy: Autonomy): Task {
    const now = new Date().toISOString();
    const task: Task = {
      id: crypto.randomBytes(3).toString('hex'), prompt, autonomy, createdAt: now, updatedAt: now, status: 'queued',
      notes: [], steps: {}, workspaces: {}, asks: [], warnings: [], costUsd: 0,
    };
    fs.mkdirSync(this.dir(task.id));
    this.save(task);
    return task;
  }

  load(id: string): Task {
    const file = path.join(this.dir(id), 'task.json');
    if (!fs.existsSync(file)) throw new Error(`Task ${id} does not exist`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  save(task: Task) {
    task.updatedAt = new Date().toISOString();
    const file = path.join(this.dir(task.id), 'task.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(task, null, 2));
    // On Windows the rename fails if another process is reading at that very moment.
    for (let i = 0; ; i++) {
      try { fs.renameSync(`${file}.tmp`, file); return; } catch (e) {
        if (i >= 20) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }

  list(): Task[] {
    return fs.readdirSync(path.join(this.root, 'tasks'))
      .flatMap((id) => { try { return [this.load(id)]; } catch { return []; } })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  event(id: string, e: Omit<TaskEvent, 't'>) {
    fs.appendFileSync(path.join(this.dir(id), 'events.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...e }) + '\n');
  }
  events(id: string, from = 0): TaskEvent[] {
    try {
      const text = fs.readFileSync(path.join(this.dir(id), 'events.jsonl'), 'utf8');
      return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).slice(from).map((l) => JSON.parse(l));
    } catch { return []; }
  }

  isLive(id: string) {
    try { return alive(Number(fs.readFileSync(path.join(this.dir(id), 'lock'), 'utf8'))); } catch { return false; }
  }
  lock(id: string): () => void {
    const file = path.join(this.dir(id), 'lock');
    for (let i = 0; i < 2; i++) {
      try {
        fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
        return () => fs.rmSync(file, { force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        if (this.isLive(id)) break;
        fs.rmSync(file, { force: true });
      }
    }
    throw new Error(`Task ${id} is already running in another process`);
  }

  requestCancel(id: string) { fs.writeFileSync(path.join(this.dir(id), 'cancel'), ''); }
  cancelRequested(id: string) { return fs.existsSync(path.join(this.dir(id), 'cancel')); }
  clearCancel(id: string) { fs.rmSync(path.join(this.dir(id), 'cancel'), { force: true }); }

  answerAsk(id: string, askId: string, allow: boolean) {
    if (!this.load(id).asks.some((a) => a.id === askId)) throw new Error('That permission request is no longer pending');
    fs.writeFileSync(path.join(this.dir(id), `ask-${askId}`), allow ? 'allow' : 'deny');
  }
  async waitAsk(id: string, askId: string, signal: AbortSignal, timeoutMs = 30 * 60_000): Promise<boolean> {
    const file = path.join(this.dir(id), `ask-${askId}`);
    const end = Date.now() + timeoutMs;
    while (!signal.aborted && Date.now() < end) {
      const v = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (v) { fs.rmSync(file, { force: true }); return v === 'allow'; }
      await sleep(300);
    }
    return false;
  }
}
