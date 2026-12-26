import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { projectDir } from './config.ts';
import { isResting, type Engine } from './engine.ts';
import { scanRepos } from './repos.ts';
import { concernsOf, type Task } from './types.ts';

const Action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), prompt: z.string(), autonomy: z.enum(['depth', 'always']) }),
  z.object({ action: z.enum(['approve', 'retry', 'cancel', 'clean']), id: z.string() }),
  z.object({ action: z.literal('reply'), id: z.string(), text: z.string() }),
  z.object({ action: z.literal('ask'), id: z.string(), askId: z.string(), allow: z.boolean() }),
]);

async function body(req: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > 1_000_000) throw new Error('Request too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function startServer(engine: Engine, port: number): Promise<http.Server> {
  const { store } = engine;
  const view = (t: Task) => { const live = store.isLive(t.id); return { ...t, concerns: concernsOf(t), live, interrupted: !live && !isResting(t.status) }; };
  // advance() saves its own errors in the task; the only one that gets here is another process already running it.
  const run = (id: string) => { engine.advance(id).catch((e) => console.error(`[${id}] ${e.message}`)); };

  const act = async (raw: unknown): Promise<unknown> => {
    const a = Action.parse(raw);
    switch (a.action) {
      case 'create': { const t = engine.create(a.prompt, a.autonomy); run(t.id); return { id: t.id }; }
      case 'approve': engine.approve(a.id); run(a.id); return {};
      case 'retry': engine.retry(a.id); run(a.id); return {};
      case 'reply': engine.reply(a.id, a.text); run(a.id); return {};
      case 'cancel': engine.cancel(a.id); return {};
      case 'clean': return { kept: await engine.clean(a.id) };
      case 'ask': store.answerAsk(a.id, a.askId, a.allow); return {};
    }
  };

  const server = http.createServer(async (req, res) => {
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      // This server runs agents: reject other sites (Origin) and DNS rebinding (Host).
      const bound = (server.address() as { port: number }).port;
      const hosts = [`127.0.0.1:${bound}`, `localhost:${bound}`];
      const origin = req.headers.origin;
      if (!hosts.includes(req.headers.host ?? '') || (origin && !hosts.some((h) => origin === `http://${h}`))) return json(403, { error: 'Origin not allowed' });
      const url = new URL(req.url ?? '/', `http://${hosts[0]}`);

      if (req.method === 'POST' && url.pathname === '/api/action') {
        if (!req.headers['content-type']?.startsWith('application/json')) return json(415, { error: 'Expected JSON' });
        return json(200, await act(await body(req)));
      }
      if (req.method !== 'GET') return json(405, { error: 'Method not allowed' });
      if (url.pathname === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        });
        return res.end(fs.readFileSync(path.join(projectDir, 'web', 'index.html')));
      }
      if (url.pathname === '/api/tasks') return json(200, store.list().map((t) => {
        const v = view(t);
        return { id: v.id, title: v.triage?.title ?? v.prompt, status: v.status, interrupted: v.interrupted, depth: v.triage?.depth, asks: v.asks.length, createdAt: v.createdAt, costUsd: v.costUsd };
      }));
      if (url.pathname === '/api/repos') return json(200, { autonomy: engine.config.autonomy, repos: await scanRepos(engine.config) });
      const m = url.pathname.match(/^\/api\/tasks\/([a-z0-9]{6})(\/diff)?$/);
      if (m) {
        if (m[2]) return json(200, await engine.diff(m[1]!));
        const from = Number(url.searchParams.get('from')) || 0;
        return json(200, { task: view(store.load(m[1]!)), events: store.events(m[1]!, from) });
      }
      json(404, { error: 'Not found' });
    } catch (e) {
      json(400, { error: e instanceof z.ZodError ? 'Invalid request' : e instanceof Error ? e.message : String(e) });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      console.log(`Panel at http://localhost:${(server.address() as { port: number }).port}`);
      resolve(server);
    });
  });
}
