import { spawn } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openGate } from './gate.ts';

const NAVER_ONLY = ['127.0.0.1', '*.naver.com', '*.pstatic.net', '*.naver.net'];
const PRIVATE_URLS = ['localhost', '127.*', '10.*', '192.168.*', '169.254.*', '172.16.*', '[::1]'].map((host) => `*://${host}*`);

export type Reach = 'naver' | 'web';

const MAC = process.platform === 'darwin';

export const BROWSER_DATA = MAC ? join(homedir(), 'Library', 'Caches', 'auto-ssalmuck') : join(homedir(), 'snap', 'chromium', 'common');

interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  session: boolean;
  sameSite?: string;
}

interface Reply {
  id?: number;
  method?: string;
  params?: { message?: string };
  result?: {
    result?: { value?: unknown };
    frameId?: string;
    errorText?: string;
    isDownload?: boolean;
    executionContextId?: number;
    data?: string;
    cookies?: Cookie[];
    root?: { nodeId: number };
    nodeId?: number;
  };
}

export class Tab {
  private readonly socket: WebSocket;
  private readonly waiting = new Map<number, (reply: Reply) => void>();
  private readonly dialogs: string[] = [];
  private seq = 0;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event) => {
      const reply = JSON.parse(String(event.data)) as Reply;
      if (reply.id !== undefined) this.waiting.get(reply.id)?.(reply);
      if (reply.method === 'Page.javascriptDialogOpening') {
        this.dialogs.push(reply.params?.message ?? '');
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
      }
    });
  }

  static open(url: string): Promise<Tab> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener('open', () => resolve(new Tab(socket)));
      socket.addEventListener('error', () => reject(new Error('브라우저 연결 실패')));
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Reply> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`브라우저 응답 없음: ${method}`)), 15_000);
      this.waiting.set(id, (reply) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(reply);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  takeDialogs(): string[] {
    return this.dialogs.splice(0);
  }

  async attachFile(selector: string, path: string): Promise<void> {
    const root = (await this.send('DOM.getDocument')).result?.root?.nodeId;
    const nodeId = (await this.send('DOM.querySelector', { nodeId: root, selector })).result?.nodeId;
    if (!nodeId) throw new Error('첨부 칸을 찾지 못함');
    await this.send('DOM.setFileInputFiles', { nodeId, files: [path] });
  }

  async evaluate(expression: string): Promise<string> {
    const reply = await this.send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true });
    return String(reply.result?.result?.value ?? '');
  }

  async screenshot(): Promise<string> {
    const reply = await this.send('Page.captureScreenshot', { format: 'png' });
    return reply.result?.data ?? '';
  }

  async click(x: number, y: number): Promise<void> {
    for (const type of ['mousePressed', 'mouseReleased']) await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  }

  private async cookies(url: string): Promise<Cookie[]> {
    return (await this.send('Network.getCookies', { urls: [url] })).result?.cookies ?? [];
  }

  async hasCookie(url: string, name: string): Promise<boolean> {
    return (await this.cookies(url)).some((c) => c.name === name);
  }

  async keepSessionCookies(url: string, names: string[], keepDays: number): Promise<void> {
    const expires = Math.floor(Date.now() / 1000) + keepDays * 86_400;
    for (const { session, name, value, domain, path, secure, httpOnly, sameSite } of await this.cookies(url)) {
      if (session && names.includes(name)) await this.send('Network.setCookie', { name, value, domain, path, secure, httpOnly, sameSite, expires });
    }
  }

  close(): void {
    this.socket.close();
  }
}

export async function until<T>(read: () => Promise<T | null>, timeoutMs: number): Promise<T | null> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(300)) {
    const value = await read();
    if (value !== null) return value;
  }
  return null;
}

export interface Browser {
  tab: Tab;
  latest(): Promise<Tab>;
  close(): Promise<void>;
}

export async function openBrowser(chromium: string, profile: string, reach: Reach = 'naver'): Promise<Browser> {
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, { force: true });
  const gate = reach === 'web' ? await openGate() : null;
  const browser = spawn(
    chromium,
    [
      '--headless=new', '--disable-gpu', ...(MAC ? ['--use-mock-keychain', '--disable-background-networking', '--mute-audio'] : []), '--no-first-run', '--lang=ko-KR', '--window-size=1200,1600', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
      ...(reach === 'naver' ? [`--host-resolver-rules=${['MAP * ~NOTFOUND', ...NAVER_ONLY.map((h) => `EXCLUDE ${h}`)].join(' , ')}`] : ['--disable-popup-blocking']),
      ...(gate ? [`--proxy-server=http://127.0.0.1:${gate.port}`, '--proxy-bypass-list=<-loopback>', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] : []), 'about:blank',
    ],
    {
      cwd: homedir(), detached: true, stdio: 'ignore',
      env: { PATH: process.env.PATH ?? '', HOME: homedir(), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? '' },
    },
  );
  let exited = false;
  browser.on('error', () => (exited = true));
  browser.on('exit', () => (exited = true));
  const kill = (): void => {
    gate?.close();
    if (!browser.pid) return;
    try {
      process.kill(-browser.pid, 'SIGKILL');
    } catch {
      browser.kill('SIGKILL');
    }
  };
  process.once('exit', kill);
  try {
    const pageUrls = async (): Promise<string[]> => {
      const port = (await readFile(portFile, 'utf8').catch(() => '')).split('\n')[0];
      if (!port) return [];
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
      return targets.filter((t) => t.type === 'page').map((t) => t.webSocketDebuggerUrl);
    };
    const target = await until(async () => (await pageUrls())[0] ?? null, 20_000);
    if (!target) throw new Error('브라우저가 뜨지 않음');
    const prepared = async (url: string): Promise<Tab> => {
      const opened = await Tab.open(url);
      if (reach === 'web') {
        await opened.send('Page.enable');
        await opened.send('Network.enable');
        await opened.send('Network.setBlockedURLs', { urls: PRIVATE_URLS });
      }
      return opened;
    };
    const tab = await prepared(target);
    const tabs = new Map([[target, tab]]);
    return {
      tab,
      async latest() {
        const open = await pageUrls();
        for (const url of tabs.keys()) if (!open.includes(url)) tabs.delete(url);
        for (const url of open) if (!tabs.has(url)) tabs.set(url, await prepared(url));
        return [...tabs.values()].at(-1) ?? tab;
      },
      async close() {
        await tab.send('Browser.close').catch(() => undefined);
        await until(async () => (exited ? true : null), 5_000);
        for (const opened of new Set([tab, ...tabs.values()])) opened.close();
        kill();
        process.off('exit', kill);
      },
    };
  } catch (err) {
    kill();
    throw err;
  }
}
