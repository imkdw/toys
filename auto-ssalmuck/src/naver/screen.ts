import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BROWSER_DATA, until, type Browser, type Tab } from '../shared/browser.ts';

export interface ScreenElement {
  ref: number;
  kind: string;
  label: string;
  value: string;
  checked: boolean;
  options: string[];
  href: string;
}

export interface ScreenView {
  url: string;
  title: string;
  text: string;
  elements: ScreenElement[];
  dialogs: string[];
}

export interface Screen {
  open(url: string): Promise<void>;
  view(): Promise<ScreenView>;
  click(ref: number): Promise<void>;
  write(ref: number, text: string): Promise<boolean>;
  select(ref: number, option: string): Promise<void>;
  capture(): Promise<void>;
  attach(ref: number): Promise<void>;
  close(): Promise<void>;
}

const VIEW = `(() => {
  const clean = (s) => (s ?? '').replace(/\\s+/g, ' ').trim();
  const docs = [document];
  for (const frame of document.querySelectorAll('iframe')) { try { if (frame.offsetParent && frame.contentDocument?.body) docs.push(frame.contentDocument); } catch { continue; } }
  const selector = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=checkbox],[role=radio],[role=tab],[contenteditable=true]';
  const labelOf = (e) => clean(e.getAttribute('aria-label') || [...(e.labels ?? [])].map((l) => l.innerText).join(' ') || (e.matches('input,textarea,select,[contenteditable=true]') ? '' : e.innerText) || e.placeholder || e.dataset?.placeholder || e.title || e.querySelector?.('img')?.alt || e.name || e.id).slice(0, 120);
  const seen = new Map();
  const found = docs.flatMap((d) => [...d.querySelectorAll(selector)]).filter((e) => {
    const input = e.matches('input,textarea,select,[contenteditable=true]');
    if (!input && !(e.offsetParent || getComputedStyle(e).position === 'fixed')) return false;
    if (input && !e.offsetParent && !(e.labels ?? []).length && e.type !== 'file') return false;
    const key = e.tagName + labelOf(e);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    return input || (labelOf(e) && seen.get(key) <= 3);
  });
  const isInput = (e) => e.matches('input,textarea,select,[contenteditable=true],button');
  window.__screen = [...found.filter(isInput), ...found.filter((e) => !isInput(e))].slice(0, 220);
  return JSON.stringify({
    url: location.href, title: document.title,
    text: docs.map((d) => clean(d.body?.innerText)).join(' ').slice(0, 12000),
    elements: window.__screen.map((e, ref) => ({
      ref, kind: clean(e.tagName.toLowerCase() + ' ' + (e.isContentEditable ? 'editable' : e.type ?? '')), label: labelOf(e),
      value: e.type === 'password' ? '' : clean(e.isContentEditable ? e.innerText : e.matches('input,textarea,select') ? e.value : '').slice(0, 200),
      checked: Boolean(e.checked || e.getAttribute('aria-checked') === 'true'),
      options: e.tagName === 'SELECT' ? [...e.options].map((o) => clean(o.text)).slice(0, 60) : [],
      href: clean(e.getAttribute('href')).slice(0, 160),
    })),
  });
})()`;

const same = (a: string, b: string): boolean => a.replace(/[\s-]/g, '') === b.replace(/[\s-]/g, '');

export async function createScreen(browser: Browser): Promise<Screen> {
  const folder = await mkdtemp(join(BROWSER_DATA, 'ssalmuck-shot-'));
  const shot = join(folder, 'capture.png');
  let viewedUrl = '';
  const act = async (ref: number, script: string, tabOverride?: Tab): Promise<string> => {
    const tab = tabOverride ?? await browser.latest();
    const result = await tab.evaluate(`(() => { if (location.href !== ${JSON.stringify(viewedUrl)}) return 'missing'; const e = window.__screen?.[${ref}]; if (!e?.isConnected) return 'missing'; e.scrollIntoView({ block: 'center' }); ${script} })()`);
    if (result === 'missing') throw new Error('화면이 바뀌어 요소가 없음');
    return result;
  };
  const settle = async (): Promise<void> => {
    await sleep(1_200);
    let last = '';
    await until(async () => {
      const now = await (await browser.latest()).evaluate('document.readyState + (document.body?.innerText.length ?? 0)').catch(() => '');
      const done = now.startsWith('complete') && now === last;
      last = now;
      return done ? true : null;
    }, 10_000);
  };
  return {
    async open(url) {
      await (await browser.latest()).send('Page.navigate', { url });
      await settle();
    },
    async view() {
      const tab = await browser.latest();
      const view = JSON.parse(await tab.evaluate(VIEW)) as Omit<ScreenView, 'dialogs'>;
      viewedUrl = view.url;
      return { ...view, dialogs: tab.takeDialogs() };
    },
    async click(ref) {
      await act(ref, 'e.click();');
      await settle();
    },
    async write(ref, text) {
      const tab = await browser.latest();
      await act(ref, "e.focus(); if (e.isContentEditable) getSelection().selectAllChildren(e); else e.select?.(); if (e.ownerDocument.activeElement !== e) return 'missing';", tab);
      await tab.send('Input.insertText', { text });
      await sleep(500 + text.length * 40);
      return same(await act(ref, 'return e.isContentEditable ? e.innerText : e.value;'), text);
    },
    async select(ref, option) {
      await act(ref, `const at = [...e.options].findIndex((o) => o.text.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(option)}); if (at < 0) return 'missing'; e.selectedIndex = at; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));`);
      await sleep(600);
    },
    async capture() {
      const tab = await browser.latest();
      if (await tab.evaluate('location.href') !== viewedUrl) throw new Error('캡처 화면이 바뀜');
      await writeFile(shot, Buffer.from(await tab.screenshot(), 'base64'));
    },
    async attach(ref) {
      const tab = await browser.latest();
      await act(ref, "document.querySelectorAll('[data-attach]').forEach((o) => o.removeAttribute('data-attach')); e.setAttribute('data-attach', '1');", tab);
      await tab.attachFile('[data-attach]', shot);
      await settle();
    },
    close: () => rm(folder, { recursive: true, force: true }),
  };
}
