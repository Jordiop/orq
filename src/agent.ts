import path from 'node:path';
import { query, type EffortLevel, type HookCallback, type Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { TaskEvent } from './types.ts';

export type AgentRequest<T> = {
  role: string;
  prompt: string;
  schema: z.ZodType<T>;
  cwd: string;
  dirs?: string[];
  /** With `write` the agent can edit and run commands inside `cwd`. Without it, it only reads. */
  write?: boolean;
  model: string;
  effort: EffortLevel;
  budgetUsd: number;
  /** Resumes an earlier session; `priorCostUsd` avoids counting its cost twice. */
  resume?: { sessionId: string; priorCostUsd: number };
  signal: AbortSignal;
  onEvent: (e: Omit<TaskEvent, 't'>) => void;
  onAsk?: (title: string, detail: string) => Promise<boolean>;
};
export type AgentResult<T> = { output: T; costUsd: number; sessionId: string; sessionCostUsd: number };
export type RunAgent = <T>(req: AgentRequest<T>) => Promise<AgentResult<T>>;

export class AgentError extends Error {
  readonly costUsd: number;
  constructor(message: string, costUsd = 0) { super(message); this.costUsd = costUsd; }
}

const READ = ['Read', 'Glob', 'Grep'];
const WRITE = [...READ, 'Edit', 'Write', 'Bash', 'WebSearch', 'WebFetch'];

const inside = (root: string, target: string) => {
  const rel = path.relative(root, path.resolve(root, target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

const FORBIDDEN: [RegExp, string][] = [
  [/\bgit\b[^|;&\n]*\s(push|commit|worktree|checkout|switch|rebase|merge|remote)\b/, 'The orchestrator manages branches and commits, and nothing is ever pushed. Leave your changes uncommitted.'],
  [/\bgh\s+(pr|release|repo|api|workflow)\b/, 'Acting on GitHub is not allowed.'],
  [/\b(npm|pnpm|yarn|bun|cargo)\s+publish\b|\bdocker\s+push\b/, 'Publishing is not allowed.'],
  [/\b(vercel|wrangler|firebase|netlify|flyctl|fly)\b[^|;&\n]*(deploy|publish|--prod)/, 'Deploying is not allowed.'],
];

const SECRETS = '.env files contain secrets. Use .env.example and pass the variables you need in the command itself.';
const ENV_NAME = /^\.env($|\.(?!example$|sample$|template$))/i;
/** `.env` as a file inside a command or a glob; does not match `process.env` or `.env.example`. */
const ENV_MENTION = /(^|[\s'"`=:;|&<>()\\/{,@])\.env(?![\w-])(?!\.(example|sample|template)(?![\w.-]))/i;
/**
 * Grep with a broad glob ("*") also reads files that git ignores. These SDK rules keep them out of the results.
 * They support neither exceptions nor negation ([!x] does not work), so they list the names other than example, sample and template.
 */
export const DENY = ['.env', '.env.[a-df-ru-z0-9_-]*', '.env.e[a-wyz0-9_-]*', '.env.s[b-z0-9_-]*', '.env.t[a-df-z0-9_-]*', '.env.te[a-ln-z0-9_-]*', '.env.*.local'].map((p) => `Read(//**/${p})`);

/**
 * Hard limits applied before any permission mode. This is not a sandbox:
 * it prevents common mistakes; auto mode and asking the user cover the rest.
 */
export function guard(tool: string, input: Record<string, unknown>, root: string): string | undefined {
  const file = String(input.file_path ?? '');
  if (ENV_NAME.test(path.basename(file))) return SECRETS;
  if (tool === 'Grep' && (ENV_NAME.test(path.basename(String(input.path ?? ''))) || ENV_MENTION.test(String(input.glob ?? '')))) return SECRETS;
  if (tool === 'Bash' && ENV_MENTION.test(String(input.command ?? ''))) return SECRETS;
  if ((tool === 'Edit' || tool === 'Write') && !inside(root, file)) return `You can only write inside ${root}`;
  if (tool === 'Bash') return FORBIDDEN.find(([re]) => re.test(String(input.command ?? '')))?.[1];
}

const describe = (tool: string, input: Record<string, unknown>) => {
  const v = input.command ?? input.file_path ?? input.pattern ?? input.query ?? input.url ?? '';
  const where = input.pattern && input.path ? ` in ${path.basename(String(input.path))}` : '';
  return `${tool} ${String(v).replace(/\s+/g, ' ').slice(0, 160)}${where}`.trim();
};

export const runAgent: RunAgent = async (req) => {
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  if (req.signal.aborted) throw new AgentError('Cancelled');
  req.signal.addEventListener('abort', onAbort, { once: true });

  const hook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const reason = guard(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, req.cwd);
    return reason
      ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
      : {};
  };
  const { $schema: _, ...schema } = z.toJSONSchema(req.schema) as Record<string, unknown>;

  const options: Options = {
    abortController, cwd: req.cwd, additionalDirectories: req.dirs ?? [],
    model: req.model, effort: req.effort, maxBudgetUsd: req.budgetUsd,
    tools: req.write ? WRITE : READ,
    // When writing, auto mode decides: a list here would bypass canUseTool.
    allowedTools: req.write ? [] : READ,
    permissionMode: req.write ? 'auto' : 'dontAsk',
    // 'project' loads the repo's CLAUDE.md; plugins and personal settings are left out.
    settingSources: ['project'], strictMcpConfig: true, settings: { permissions: { deny: DENY } },
    systemPrompt: { type: 'preset', preset: 'claude_code', append: req.role },
    outputFormat: { type: 'json_schema', schema },
    hooks: { PreToolUse: [{ hooks: [hook] }] },
    ...(req.resume ? { resume: req.resume.sessionId } : {}),
    ...(req.write ? {
      canUseTool: async (tool, input, o) => {
        const ok = await req.onAsk?.(o.title ?? `Permission for ${tool}`, describe(tool, input)) ?? false;
        return ok ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user did not authorize this. Find another way or report that you are blocked.' };
      },
    } satisfies Partial<Options> : {}),
  };

  const cost = (total: number) => {
    const prior = req.resume?.priorCostUsd ?? 0;
    return total >= prior ? total - prior : total;
  };
  try {
    for await (const m of query({ prompt: req.prompt, options })) {
      if (m.type === 'assistant') {
        for (const b of m.message.content) {
          if (b.type === 'tool_use' && b.name !== 'StructuredOutput') req.onEvent({ kind: 'tool', msg: describe(b.name, b.input as Record<string, unknown>) });
          else if (b.type === 'text' && b.text.trim()) req.onEvent({ kind: 'text', msg: b.text.trim() });
        }
      } else if (m.type === 'result') {
        const spent = cost(m.total_cost_usd);
        if (m.subtype !== 'success') {
          const why = m.subtype === 'error_max_budget_usd' ? `The task's remaining budget ran out (~$${req.budgetUsd.toFixed(2)} API value)` : `${m.subtype}: ${m.errors.join('; ')}`;
          throw new AgentError(why, spent);
        }
        if (m.is_error) throw new AgentError(m.result, spent);
        const parsed = req.schema.safeParse(m.structured_output);
        if (!parsed.success) throw new AgentError(`The agent did not return the expected format: ${z.prettifyError(parsed.error)}`, spent);
        return { output: parsed.data, costUsd: spent, sessionId: m.session_id, sessionCostUsd: m.total_cost_usd };
      }
    }
    throw new AgentError('The agent finished without a result');
  } catch (e) {
    if (req.signal.aborted) throw new AgentError('Cancelled', e instanceof AgentError ? e.costUsd : 0);
    throw e;
  } finally {
    req.signal.removeEventListener('abort', onAbort);
  }
};
