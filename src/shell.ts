import { execFile, spawn } from 'node:child_process';

export function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.longpaths=true', '-c', 'core.quotepath=false', ...args],
      { cwd, maxBuffer: 256 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => err
        ? reject(new Error(`git ${args[0]} failed: ${(stderr || err.message).trim()}`))
        : resolve(stdout.trimEnd()));
  });
}

/** Runs a shell command and returns the end of its output. */
export function sh(command: string, cwd: string, signal: AbortSignal, timeoutMs = 10 * 60_000, env: Record<string, string> = {}): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve({ ok: false, output: 'Cancelled' });
    const posix = process.platform !== 'win32';
    const child = spawn(command, { cwd, shell: true, windowsHide: true, detached: posix, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', ...env } });
    let out = '';
    let note = '';
    const add = (b: Buffer) => { out = (out + b.toString()).slice(-16_000); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    // The whole tree must be killed: with shell:true the direct child is only the shell.
    const kill = () => {
      if (!child.pid) return;
      if (posix) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already finished */ } }
      else spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    };
    const onAbort = () => { note = '\n[cancelled]'; kill(); };
    const timer = setTimeout(() => { note = `\n[timed out after ${Math.round(timeoutMs / 1000)} s]`; kill(); }, timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    const finish = (ok: boolean, extra = '') => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve({ ok, output: (out + extra + note).trim() });
    };
    child.on('error', (e) => finish(false, e.message));
    child.on('close', (code) => finish(code === 0 && !note));
  });
}
