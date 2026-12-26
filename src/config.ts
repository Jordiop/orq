import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const Effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
const DepthPolicy = z.object({ effort: Effort, budgetUsd: z.number().positive() });

const Schema = z.strictObject({
  roots: z.array(z.string()).min(1),
  exclude: z.array(z.string()).default([]),
  autonomy: z.enum(['depth', 'always']).default('depth'),
  model: z.string().default('claude-opus-5-6'),
  concurrency: z.number().int().min(1).max(8).default(3),
  depth: z.object({ trivial: DepthPolicy, standard: DepthPolicy, deep: DepthPolicy }),
  /** Per-repo settings. `setup` and `checks` replace the detected ones; `[]` disables them. */
  repos: z.record(z.string(), z.strictObject({
    description: z.string().optional(),
    setup: z.array(z.string()).optional(),
    checks: z.array(z.string()).optional(),
  })).default({}),
  /** Checks that need several repos at once. They run if the task changes any of them. */
  integration: z.array(z.strictObject({
    name: z.string().min(1),
    repos: z.array(z.string()).min(2),
    /** Repo they run from; the first one by default. */
    cwd: z.string().optional(),
    commands: z.array(z.string()).min(1),
  }).refine((i) => !i.cwd || i.repos.includes(i.cwd), 'cwd must be one of its repos')).default([]),
});
export type Integration = Config['integration'][number];
export type Config = z.infer<typeof Schema>;

export const projectDir = path.resolve(import.meta.dirname, '..');
export const home = () => process.env.ORQ_HOME ?? path.join(os.homedir(), '.orq');

export function loadConfig(file = process.env.ORQ_CONFIG ?? path.join(projectDir, 'orchestrator.config.json')): Config {
  const parsed = Schema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!parsed.success) throw new Error(`Invalid configuration in ${file}:\n${z.prettifyError(parsed.error)}`);
  const base = path.dirname(path.resolve(file));
  return { ...parsed.data, roots: parsed.data.roots.map((r) => path.resolve(base, r)) };
}
