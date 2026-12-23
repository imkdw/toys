import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BROWSER_DATA, openBrowser, until, type Tab } from './browser.ts';
import type { Probe } from './net.ts';

const RENDERED_HOSTS = new Set(['form.naver.com']);

export type Render = (url: string) => Promise<string>;

async function drawnPage(tab: Tab, url: string): Promise<string> {
  await tab.send('Page.navigate', { url });
  let last = '';
  await until(async () => {
    const text = await tab.evaluate("document.body ? document.body.innerText : ''").catch(() => '');
    const settled = text.length > 80 && text === last;
    last = text;
    return settled ? true : null;
  }, 15_000);
  return tab.evaluate('document.documentElement.outerHTML');
}

export function createRender(chromium: string): Render {
  return async (url) => {
    await mkdir(BROWSER_DATA, { recursive: true });
    const profile = await mkdtemp(join(BROWSER_DATA, 'ssalmuck-'));
    try {
      const browser = await openBrowser(chromium, profile);
      try {
        return await drawnPage(browser.tab, url);
      } finally {
        await browser.close();
      }
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };
}

export function withRender(read: Probe, render: Render | null): Probe {
  return async (url) => {
    const page = await read(url);
    if (!render || !('finalUrl' in page) || !RENDERED_HOSTS.has(new URL(page.finalUrl).hostname)) return page;
    try {
      return { ...page, body: await render(page.finalUrl) };
    } catch {
      return page;
    }
  };
}
