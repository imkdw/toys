import type { Ask, Question } from './ai.ts';
import { CliError } from './process.ts';

export type Engine = Question<unknown>['engine'];

export interface RestStore {
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
}

const REST_MS = 30 * 60_000;
export const restKey = (engine: Engine): string => `rest_until:${engine}`;

export const isExhausted = (err: unknown): boolean => err instanceof CliError && (err.kind === 'quota' || err.kind === 'auth');

export function withFallback(ask: Ask, store: RestStore, now: () => Date, log: (message: string) => void, enabled: readonly Engine[] = ['codex', 'claude']): Ask {
  const isResting = (engine: Engine): boolean => Number(store.getMeta(restKey(engine)) ?? 0) > now().getTime();
  return async (question) => {
    const preferred: Engine[] = question.engine === 'codex' ? ['codex', 'claude'] : ['claude', 'codex'];
    const order = preferred.filter((engine) => enabled.includes(engine));
    let crash: CliError | null = null;
    for (const engine of order) {
      if (isResting(engine)) continue;
      try {
        return await ask({ ...question, engine });
      } catch (err) {
        if (err instanceof CliError && err.kind === 'exit') {
          crash ??= err;
          log(`${err.message}, 다른 AI 로 넘김`);
          continue;
        }
        if (!isExhausted(err)) throw err;
        store.setMeta(restKey(engine), String(now().getTime() + REST_MS));
        log(`${engine} 한도 또는 인증 문제로 30분 쉼`);
      }
    }
    throw crash ?? new CliError(order.join('/'), 'quota');
  };
}
