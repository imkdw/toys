import { spawn } from 'node:child_process';

export type CliFailure = 'timeout' | 'auth' | 'quota' | 'exit' | 'invalid_output';

const FAILURE_LABEL: Record<CliFailure, string> = {
  timeout: '시간 초과',
  auth: '로그인 만료 또는 인증 오류',
  quota: '사용량 한도 초과',
  exit: '비정상 종료',
  invalid_output: '형식에 맞지 않는 출력',
};

export class CliError extends Error {
  readonly kind: CliFailure;
  constructor(command: string, kind: CliFailure, detail = '') {
    super(`${command}: ${FAILURE_LABEL[kind]}${detail ? ` (${detail})` : ''}`);
    this.kind = kind;
  }
}

export function classifyFailure(output: string): CliFailure {
  if (/(usage|rate|session|weekly|daily|opus|sonnet) limit|hit your [\w\s-]{0,30}limit|limit reached|quota|\b429\b/i.test(output)) return 'quota';
  if (/not logged in|please run \/login|log ?in again|unauthorized|authentication|\b401\b|token (has )?expired/i.test(output)) return 'auth';
  return 'exit';
}

export interface CliRequest {
  command: string;
  args: string[];
  input: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export function runCli(req: CliRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(req.command, req.args, { cwd: req.cwd, env: req.env, detached: true, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    }, req.timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr = (stderr + d).slice(-20_000)));
    child.stdin.on('error', () => undefined);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new CliError(req.command, 'exit', (err as { code?: string }).code));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new CliError(req.command, 'timeout'));
      else if (code !== 0) reject(new CliError(req.command, classifyFailure(stderr + stdout.slice(-5_000)), `코드 ${code}`));
      else resolve(stdout);
    });
    child.stdin.end(req.input);
  });
}
