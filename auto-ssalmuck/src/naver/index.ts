import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Context } from '../context.ts';
import { BROWSER_DATA, openBrowser, type Tab } from '../shared/browser.ts';
import { applyNext, NAVER_STOPPED, NaverStopped } from './apply.ts';
import { createNaverForm } from './form.ts';
import { loadProfile } from './profile.ts';
import { createScreen } from './screen.ts';

const SESSION = join(BROWSER_DATA, 'auto-ssalmuck-naver');
const LOGIN_URL = `https://nid.naver.com/nidlogin.login?url=${encodeURIComponent('https://form.naver.com/')}&locale=ko_KR`;
const LOGIN_WAIT_MS = 10 * 60_000;
const LOGIN_KEEP_DAYS = 90;
export const LOGIN_PORT = 8799;

const keepLogin = (tab: Tab): Promise<void> =>
  tab.keepSessionCookies('https://nid.naver.com', ['NID_AUT', 'NID_SES'], LOGIN_KEEP_DAYS).catch(() => undefined);

export async function naver(ctx: Context): Promise<void> {
  const profile = loadProfile(ctx.profilePath);
  const { chromium } = ctx;
  if (!profile || !chromium) {
    ctx.log('개인정보나 브라우저가 준비되지 않아 네이버 신청을 건너뜀');
    return;
  }
  await applyNext(ctx, profile, {
    async form(work) {
      const browser = await openBrowser(chromium, SESSION);
      try {
        await work(createNaverForm(browser.tab));
      } finally {
        await keepLogin(browser.tab);
        await browser.close();
      }
    },
    async screen(work) {
      const browser = await openBrowser(chromium, SESSION, 'web');
      const screen = await createScreen(browser);
      try {
        await work(screen);
      } finally {
        await keepLogin(browser.tab);
        await screen.close();
        await browser.close();
      }
    },
  }).catch((err: unknown) => {
    if (!(err instanceof NaverStopped)) throw err;
    ctx.log(err.message);
  });
}

export async function loginNaver(ctx: Context): Promise<boolean> {
  if (!ctx.chromium) throw new Error('CHROMIUM 설정이 없음');
  const browser = await openBrowser(ctx.chromium, SESSION);
  const { tab } = browser;
  let screen = Buffer.alloc(0);
  let done = false;
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && pathname === '/click') {
      tab.click(Number(searchParams.get('x')), Number(searchParams.get('y'))).catch(() => undefined);
      return void res.writeHead(204).end();
    }
    if (pathname === '/done') return void res.end(String(done));
    if (pathname === '/screen') return void res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }).end(screen);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<title>네이버 로그인</title><img id="s" src="/screen"><script>const timer = setInterval(async () => { s.src = "/screen?" + Date.now(); if (await (await fetch("/done")).text() === "true") { clearInterval(timer); document.body.textContent = "로그인 완료. 이 창을 닫아도 됩니다."; } }, 1000); s.onclick = (e) => fetch(`/click?x=${e.offsetX}&y=${e.offsetY}`, { method: "POST" });</script>');
  }).listen(LOGIN_PORT, '127.0.0.1');
  try {
    await tab.send('Page.navigate', { url: LOGIN_URL });
    await sleep(3_000);
    await tab.evaluate("(() => { const stay = document.querySelector('#loginStay'); if (stay && !stay.checked) stay.click(); [...document.querySelectorAll('#qrcode_login, #qrcode_login_en')].find((a) => a.offsetParent)?.click(); })()");
    for (const end = Date.now() + LOGIN_WAIT_MS; Date.now() < end; await sleep(1_000)) {
      const shot = await tab.screenshot().catch(() => '');
      if (shot) screen = Buffer.from(shot, 'base64');
      if (await tab.hasCookie('https://nid.naver.com', 'NID_AUT').catch(() => false)) {
        done = true;
        await sleep(3_000);
        await keepLogin(tab);
        ctx.store.setMeta(NAVER_STOPPED, 'false');
        return true;
      }
    }
    return false;
  } finally {
    server.closeAllConnections();
    server.close();
    await browser.close();
  }
}
