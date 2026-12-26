import { z } from 'zod';

export const Depth = z.enum(['trivial', 'standard', 'deep']);
export type Depth = z.infer<typeof Depth>;

export const Triage = z.object({
  kind: z.enum(['change', 'question']),
  title: z.string().describe('Short task title, 8 words at most'),
  summary: z.string().describe('What is really being asked, in 1-3 sentences'),
  depth: Depth,
  rationale: z.string().describe('Why it has that depth, citing what you saw in the code'),
  repos: z.array(z.object({
    name: z.string(),
    role: z.enum(['modify', 'reference']),
    why: z.string(),
  })),
  questions: z.array(z.string()).describe('Only questions that block the task. Empty if work can proceed'),
});
export type Triage = z.infer<typeof Triage>;

export const PlanStep = z.object({
  id: z.string().describe('Short identifier, for example "api-1"'),
  repo: z.string(),
  title: z.string(),
  instructions: z.string().describe('Self-contained assignment: files, behavior and limits'),
  acceptance: z.array(z.string()).describe('Verifiable criteria'),
  dependsOn: z.array(z.string()),
});
export type PlanStep = z.infer<typeof PlanStep>;

export const Plan = z.object({
  overview: z.string(),
  contracts: z.string().describe('Contracts between repos (routes, types, events). Empty string if there are none'),
  steps: z.array(PlanStep),
  risks: z.array(z.string()),
});
export type Plan = z.infer<typeof Plan>;

export const StepReport = z.object({
  status: z.enum(['done', 'blocked']),
  summary: z.string(),
  handoff: z.string().describe('What the steps that depend on this one need to know: names, signatures, routes'),
  concerns: z.array(z.string()),
});
export type StepReport = z.infer<typeof StepReport>;

export const Review = z.object({
  verdict: z.string(),
  issues: z.array(z.object({
    repo: z.string(),
    file: z.string(),
    blocking: z.boolean(),
    problem: z.string(),
  })),
});
export type Review = z.infer<typeof Review>;

export const Answer = z.object({ answer: z.string().describe('Answer in Markdown, with repo/file:line references') });

/** `preexisting`: also fails on the starting commit, so it is not blamed on the agents. */
export type CheckResult = { command: string; ok: boolean; output: string; preexisting?: boolean };
export const isBroken = (c: CheckResult) => !c.ok && !c.preexisting;

export type StepState = {
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  report?: StepReport;
  checks?: CheckResult[];
  commit?: string;
  error?: string;
};

export type Workspace = { repo: string; source: string; path: string; branch: string; baseBranch: string; base: string; /** Result on `base` of the checks that failed. */ baseline?: Record<string, boolean> };

/** Read-only copy of a repo the task does not change. */
export type Reference = { source: string; path: string; base: string };

export type Ask = { id: string; step: string; title: string; detail: string };

/** Resting: needs_input, awaiting_approval, done, issues, failed, cancelled. The rest need a live process. */
export type Status =
  | 'queued' | 'planning' | 'needs_input' | 'awaiting_approval' | 'executing' | 'reviewing'
  | 'done' | 'issues' | 'failed' | 'cancelled';

export type Task = {
  id: string;
  prompt: string;
  autonomy: Autonomy;
  createdAt: string;
  updatedAt: string;
  status: Status;
  notes: string[];
  triage?: Triage;
  plan?: Plan;
  steps: Record<string, StepState>;
  workspaces: Record<string, Workspace>;
  references?: Record<string, Reference>;
  integration?: CheckResult[];
  integrationBaseline?: Record<string, boolean>;
  review?: Review;
  answer?: string;
  asks: Ask[];
  warnings: string[];
  costUsd: number;
  error?: string;
};

/** What agents flagged in their reports, including review fixes. */
export const concernsOf = (t: Task): { step: string; text: string }[] => {
  const seen = new Set<string>();
  return Object.entries(t.steps).flatMap(([step, s]) => (s.report?.concerns ?? []).map((text) => ({ step, text })))
    .filter(({ text }) => !seen.has(text) && seen.add(text));
};

export type Autonomy = 'depth' | 'always';
export type TaskEvent = { t: string; kind: 'phase' | 'tool' | 'text' | 'check' | 'error'; step?: string; msg: string };
