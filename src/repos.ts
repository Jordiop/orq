import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import { git } from './shell.ts';

export type Repo = {
  name: string;
  path: string;
  branch: string;
  dirty: number;
  stack: string[];
  description: string;
  guides: string[];
  scripts: Record<string, string>;
  setup: string[];
  checks: string[];
  mentions: string[];
};

const read = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

const MARKERS: [string, string][] = [
  ['next.config.ts', 'Next.js'], ['next.config.js', 'Next.js'], ['next.config.mjs', 'Next.js'], ['nuxt.config.ts', 'Nuxt'],
  ['electron.vite.config.ts', 'Electron'], ['src-tauri', 'Tauri'], ['vite.config.ts', 'Vite'], ['vite.config.js', 'Vite'],
  ['tsconfig.json', 'TypeScript'], ['package.json', 'Node'], ['Cargo.toml', 'Rust'], ['go.mod', 'Go'], ['pyproject.toml', 'Python'],
  ['requirements.txt', 'Python'], ['build.gradle', 'Gradle/Java'], ['pom.xml', 'Maven/Java'], ['prisma', 'Prisma'],
  ['wrangler.jsonc', 'Cloudflare Workers'], ['wrangler.toml', 'Cloudflare Workers'], ['Dockerfile', 'Docker'],
];

function nodeCommands(dir: string, scripts: Record<string, string>) {
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm';
  const setup = pm === 'npm' ? (has('package-lock.json') ? 'npm ci' : 'npm install --no-package-lock') : `${pm} install --frozen-lockfile`;
  const real = (s: string) => scripts[s] && !scripts[s].includes('no test specified');
  const found = ['typecheck', 'lint', 'test'].filter(real);
  if (!found.length && real('build')) found.push('build');
  return { setup: [setup], checks: found.map((s) => `${pm} run ${s}`) };
}

async function profile(dir: string, config: Config): Promise<Omit<Repo, 'mentions'>> {
  const name = path.basename(dir);
  const own = config.repos[name] ?? {};
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  let pkg: { description?: string; scripts?: Record<string, string> } = {};
  try { pkg = JSON.parse(read(path.join(dir, 'package.json')) || '{}'); } catch { /* broken package.json: ignored */ }
  const scripts = pkg.scripts ?? {};
  let auto: { setup: string[]; checks: string[] } = { setup: [], checks: [] };
  if (has('package.json')) auto = nodeCommands(dir, scripts);
  else if (has('Cargo.toml')) auto.checks = ['cargo test'];
  else if (has('go.mod')) auto.checks = ['go test ./...'];
  const readme = read(path.join(dir, 'README.md')).replace(/<[^>]+>|!\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  const [branch, status] = await Promise.all([
    git(dir, 'branch', '--show-current').catch(() => ''),
    git(dir, 'status', '--porcelain').catch(() => ''),
  ]);
  return {
    name, path: dir, branch, dirty: status ? status.split('\n').length : 0,
    stack: [...new Set(MARKERS.filter(([f]) => has(f)).map(([, s]) => s))],
    description: own.description ?? ([pkg.description, readme.slice(0, 700)].filter(Boolean).join(' — ') || '(no description)'),
    guides: ['CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md'].filter(has),
    scripts, setup: own.setup ?? auto.setup, checks: own.checks ?? auto.checks,
  };
}

export async function scanRepos(config: Config): Promise<Repo[]> {
  const dirs = config.roots.flatMap((root) => fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !config.exclude.includes(e.name))
    .map((e) => path.join(root, e.name))
    // In a worktree .git is a file; only main clones matter.
    .filter((d) => fs.statSync(path.join(d, '.git'), { throwIfNoEntry: false })?.isDirectory()));
  const repos = await Promise.all(dirs.map((d) => profile(d, config)));
  const seen = new Set<string>();
  for (const r of repos) {
    if (seen.has(r.name)) throw new Error(`Two repos are named "${r.name}". Exclude one in the configuration.`);
    seen.add(r.name);
  }
  // Cheap hint of which repos know each other; the agent confirms it by reading code.
  return repos.map((r) => {
    const text = ['package.json', 'README.md', 'CLAUDE.md', 'AGENTS.md', 'docker-compose.yml', 'compose.yaml', '.env.example']
      .map((f) => read(path.join(r.path, f))).join('\n').toLowerCase();
    const mentions = repos.filter((o) => o !== r
      && new RegExp(`(?<![\\w-])${o.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text)).map((o) => o.name);
    return { ...r, mentions };
  });
}

export const catalogText = (repos: Repo[]) => repos.map((r) => [
  `## ${r.name}`, `path: ${r.path}`, `branch: ${r.branch}${r.dirty ? ` (${r.dirty} uncommitted changes)` : ''}`,
  `stack: ${r.stack.join(', ') || 'unknown'}`, `scripts: ${Object.keys(r.scripts).join(', ') || '-'}`,
  `guides: ${r.guides.join(', ') || '-'}`, `mentions: ${r.mentions.join(', ') || '-'}`, `description: ${r.description}`,
].join('\n')).join('\n\n');
