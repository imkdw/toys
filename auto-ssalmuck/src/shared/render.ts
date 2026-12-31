import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { safeDestination } from '../verify/destination.ts';
import { extractFacts, isReadable } from '../verify/page.ts';
import { BROWSER_DATA, openBrowser, until, type Reach, type Tab } from './browser.ts';
import type { Probe } from './net.ts';
import { isYoutube } from './youtube.ts';

const NAVER_FORM = 'form.naver.com';
const SCRIPTED_FORMS = new Set(['walla.my', 'tally.so', 'form.typeform.com']);
const MAX_BROWSERS = 2;

interface Snapshot {
  finalUrl: string;
  status: number;
  body: string;
}

export type Render = (url: string, reach: Reach) => Promise<Snapshot | null>;

export function reachToRender(url: string, body: string | undefined): Reach | null {
  if (!safeDestination(url)) return null;
  const { hostname } = new URL(url);
  if (hostname === NAVER_FORM) return 'naver';
  if (body === undefined || isYoutube(url)) return null;
  return SCRIPTED_FORMS.has(hostname) || !isReadable([extractFacts(url, body)]) ? 'web' : null;
}

export function limited(render: Render, max: number): Render {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (url, reach) => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await render(url, reach);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

async function drawnPage(tab: Tab, url: string): Promise<Snapshot | null> {
  const navigation = (await tab.send('Page.navigate', { url })).result;
  if (!navigation?.frameId || navigation.errorText || navigation.isDownload) return null;
  let last = '';
  await until(async () => {
    const text = await tab.evaluate("document.body ? document.body.innerText : ''").catch(() => '');
    const settled = text.length > 80 && text === last;
    last = text;
    return settled ? true : null;
  }, 15_000);
  const world = await tab.send('Page.createIsolatedWorld', { frameId: navigation.frameId });
  const contextId = world.result?.executionContextId;
  if (contextId === undefined) return null;
  const snapshot = await tab.send('Runtime.evaluate', {
    contextId, returnByValue: true,
    expression: `location.href === document.documentURI ? ({
      finalUrl: location.href,
      status: performance.getEntriesByType('navigation')[0]?.responseStatus,
      body: document.documentElement.outerHTML
    }) : null`,
  });
  return (snapshot.result?.result?.value as Snapshot | undefined) ?? null;
}

export function createRender(chromium: string): Render {
  return limited(async (url, reach) => {
    await mkdir(BROWSER_DATA, { recursive: true });
    const profile = await mkdtemp(join(BROWSER_DATA, 'ssalmuck-'));
    try {
      const browser = await openBrowser(chromium, profile, reach);
      try {
        return await drawnPage(browser.tab, url).catch(() => null);
      } finally {
        await browser.close();
      }
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, MAX_BROWSERS);
}

export function withRender(read: Probe, render: Render | null): Probe {
  return async (url) => {
    const page = await read(url);
    if (!render || !('finalUrl' in page)) return page;
    const reach = reachToRender(page.finalUrl, page.body);
    if (!reach) return page;
    let snapshot: Snapshot | null;
    try {
      snapshot = await render(page.finalUrl, reach);
    } catch {
      return page;
    }
    if (!snapshot || snapshot.finalUrl !== page.finalUrl || !(snapshot.status >= 200 && snapshot.status < 300)) {
      return { kind: 'blocked', reason: '브라우저의 최종 주소 또는 응답을 확인할 수 없음' };
    }
    return { ...page, finalUrl: snapshot.finalUrl, body: snapshot.body };
  };
}
