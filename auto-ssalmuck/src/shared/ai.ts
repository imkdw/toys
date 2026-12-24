import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CliError, classifyFailure, runCli, type CliRequest } from './process.ts';

export const TASKS = ['verify', 'research', 'learn', 'radar', 'naver', 'talk', 'convert'] as const;
export type Task = (typeof TASKS)[number];

export interface CodexModel {
  model: string;
  effort: string;
}

export interface Question<T> {
  engine: 'codex' | 'claude';
  task: Task;
  prompt: string;
  schema: z.ZodType<T>;
  web: boolean;
  timeoutMs: number;
}

export type Ask = <T>(question: Question<T>) => Promise<T>;

export interface AskOptions {
  claudeModel: string;
  codexModels: Record<Task, CodexModel>;
  env: Record<string, string | undefined>;
  run?: (req: CliRequest) => Promise<string>;
}

const CODEX_DISABLED = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'browser_use', 'computer_use', 'image_generation',
];

function pickEnv(env: Record<string, string | undefined>, keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.flatMap((k) => (env[k] ? [[k, env[k]]] : [])));
}

export function parseAnswer<T>(engine: string, schema: z.ZodType<T>, raw: unknown): T {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new CliError(engine, 'invalid_output', 'JSON 아님');
    }
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new CliError(engine, 'invalid_output', parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')).join(', '));
  }
  return parsed.data;
}

export function createAsk(options: AskOptions): Ask {
  const run = options.run ?? runCli;

  async function once<T>(q: Question<T>, dir: string): Promise<T> {
    const schema = JSON.stringify(z.toJSONSchema(q.schema, { target: 'draft-7' }));
    if (q.engine === 'codex') {
      const schemaPath = join(dir, 'schema.json');
      const outPath = join(dir, 'answer.json');
      const { model, effort } = options.codexModels[q.task];
      await writeFile(schemaPath, schema);
      await run({
        command: 'codex',
        args: [
          'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
          '--color', 'never', '-c', `web_search="${q.web ? 'live' : 'disabled'}"`,
          '--model', model, '-c', `model_reasoning_effort="${effort}"`,
          ...CODEX_DISABLED.flatMap((f) => ['--disable', f]),
          '--output-schema', schemaPath, '-o', outPath, '-',
        ],
        input: q.prompt,
        cwd: dir,
        env: pickEnv(options.env, ['PATH', 'HOME', 'LANG', 'CODEX_HOME']),
        timeoutMs: q.timeoutMs,
      });
      return parseAnswer('codex', q.schema, await readFile(outPath, 'utf8').catch(() => ''));
    }
    const tools = q.web ? 'WebSearch,WebFetch' : '';
    const stdout = await run({
      command: 'claude',
      args: [
        '-p', '--model', options.claudeModel, '--output-format', 'json', '--json-schema', schema,
        '--tools', tools, ...(q.web ? ['--allowedTools', tools] : []),
        '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
      ],
      input: q.prompt,
      cwd: dir,
      env: pickEnv(options.env, ['PATH', 'HOME', 'LANG', 'CLAUDE_CODE_OAUTH_TOKEN']),
      timeoutMs: q.timeoutMs,
    });
    const envelope = parseAnswer(
      'claude',
      z.object({ is_error: z.boolean(), result: z.string().optional(), structured_output: z.unknown().optional() }),
      stdout,
    );
    if (envelope.is_error) throw new CliError('claude', classifyFailure(envelope.result ?? ''));
    return parseAnswer('claude', q.schema, envelope.structured_output);
  }

  return async (q) => {
    for (let attempt = 0; ; attempt++) {
      const dir = await mkdtemp(join(tmpdir(), 'ssalmuck-'));
      try {
        return await once(q, dir);
      } catch (err) {
        const retryable = err instanceof CliError && (err.kind === 'exit' || err.kind === 'invalid_output');
        if (attempt >= 1 || !retryable) throw err;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  };
}
