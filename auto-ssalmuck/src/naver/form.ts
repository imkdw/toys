import { setTimeout as sleep } from 'node:timers/promises';
import { until, type Tab } from '../shared/browser.ts';
import { GiveUp } from './profile.ts';

export interface FormQuestion {
  index: number;
  title: string;
  description: string;
  kind: 'choice' | 'consent' | 'text' | 'unsupported';
  required: boolean;
  visible: boolean;
  options: string[];
}

export type FormState = 'answering' | 'login' | 'blocked' | 'already' | 'closed' | 'done' | 'unknown';

export interface NaverForm {
  open(url: string): Promise<FormState>;
  intro(): Promise<string>;
  questions(): Promise<FormQuestion[]>;
  choose(index: number, options: number[]): Promise<void>;
  write(index: number, text: string): Promise<void>;
  buttons(): Promise<string[]>;
  press(label: string): Promise<void>;
  submit(): Promise<FormState>;
}

const BUTTONS = "[...document.querySelectorAll('button')].filter((b) => b.offsetParent && !b.disabled)";
const SUBMIT_WAIT_MS = 20_000;
const sameText = (a: string, b: string): boolean => a.replace(/[\s-]/g, '') === b.replace(/[\s-]/g, '');

const GROUPS = "[...document.querySelectorAll('form .nsv_survey_question[role=group]')]";

const READ_QUESTIONS = `JSON.stringify(${GROUPS}.map((group, index) => {
  const text = (selector) => group.querySelector(selector)?.textContent.replace(/\\s+/g, ' ').trim() ?? '';
  const inputs = [...group.querySelectorAll('input[type=checkbox], input[type=radio]')];
  const writable = group.querySelectorAll('textarea, input:not([type=checkbox]):not([type=radio])');
  const consent = group.querySelector('.nsv_survey_question_personal_info_list');
  const kind = consent ? 'consent' : inputs.length > 0 && writable.length === 0 ? 'choice'
    : inputs.length === 0 && writable.length === 1 && writable[0].matches('textarea, input[type=text], input[type=tel], input[type=email]') ? 'text' : 'unsupported';
  return {
    index, kind,
    title: text('.nsv_survey_reply_question_title').replace('답변 필수', '').trim(),
    description: [text('.nsv_survey_reply_question_description'), text('.nsv_survey_question_personal_info_list'), text('p.blind')].filter(Boolean).join(' ').slice(0, 1500),
    required: Boolean(group.querySelector('.nsv_survey_question_required')),
    visible: getComputedStyle(group).display !== 'none',
    options: inputs.map((input) => group.querySelector('label[for="' + input.id + '"]')?.textContent.trim() ?? ''),
  };
}))`;

export function stateOf(url: string, text: string, answering: boolean): FormState {
  if (/^https:\/\/nid\.naver\.com\//.test(url)) return /ID|아이디|QR/.test(text) && !/자동입력|보안문자|captcha/i.test(text) ? 'login' : 'blocked';
  if (/자동입력 방지|보안문자|비정상적인|일시적으로 제한|이용이 제한/.test(text)) return 'blocked';
  if (!/^https:\/\/form\.naver\.com\/response\/[^/?#]+/.test(url)) return 'unknown';
  if (answering) return 'answering';
  if (/이미 (?:참여|응답|제출)/.test(text)) return 'already';
  if (/제출(?:되었|했|이 완료|완료)|응답이 (?:기록|제출)|참여해 주셔서 감사/.test(text)) return 'done';
  if (/종료된|마감된|기간이 (?:아닙|지났|종료)|존재하지 않/.test(text)) return 'closed';
  return 'unknown';
}

export function createNaverForm(tab: Tab): NaverForm {
  let expected = '';
  const run = (script: string): Promise<string> => tab.evaluate(`(() => {
    if (location.origin !== 'https://form.naver.com' || location.pathname !== ${JSON.stringify(expected)}) throw new Error('폼 주소 변경');
    ${script}
  })()`);
  const state = async (): Promise<FormState> => {
    const page = JSON.parse(
      await tab.evaluate("JSON.stringify({ url: location.href, text: document.body?.innerText ?? '', answering: Boolean(document.querySelector('form.nsv_survey_reply')) })"),
    ) as { url: string; text: string; answering: boolean };
    return stateOf(page.url, page.text, page.answering);
  };
  const settled = async (): Promise<FormState> => {
    await sleep(1_500);
    return (await until(async () => {
      const now = await state().catch(() => 'unknown' as const);
      return now === 'unknown' ? null : now;
    }, 12_000)) ?? 'unknown';
  };
  const press = async (label: string): Promise<void> => {
    await run(`${BUTTONS}.find((b) => b.innerText.trim() === ${JSON.stringify(label)})?.click();`);
    await sleep(1_500);
  };
  return {
    press,
    async open(url) {
      expected = new URL(url).pathname;
      await tab.send('Page.navigate', { url });
      return settled();
    },
    intro: () => tab.evaluate("(document.querySelector('.nsv_survey_header')?.innerText ?? '').slice(0, 5000)"),
    questions: async () => JSON.parse(await tab.evaluate(READ_QUESTIONS)) as FormQuestion[],
    async choose(index, options) {
      await run(`const inputs = [...${GROUPS}[${index}].querySelectorAll('input[type=checkbox], input[type=radio]')];
        for (const at of ${JSON.stringify(options)}) if (!inputs[at].checked) inputs[at].click();`);
      await sleep(400 + Math.random() * 900);
    },
    async write(index, text) {
      await run(`const field = ${GROUPS}[${index}].querySelector('textarea, input'); field.scrollIntoView({ block: 'center' }); field.focus(); field.select();`);
      await run(`if (document.activeElement !== ${GROUPS}[${index}].querySelector('textarea, input')) throw new Error('입력 칸 변경');`);
      await tab.send('Input.insertText', { text });
      const written = await run(`return ${GROUPS}[${index}].querySelector('textarea, input').value;`);
      if (!sameText(written, text)) throw new GiveUp('답변이 입력되지 않음');
      await sleep(600 + text.length * 40);
    },
    buttons: async () => JSON.parse(await tab.evaluate(`JSON.stringify(${BUTTONS}.map((b) => b.innerText.trim()).filter(Boolean))`)) as string[],
    async submit() {
      await press('제출');
      const result = await until(async () => {
        const now = await state().catch(() => 'unknown' as const);
        if (now !== 'answering' && now !== 'unknown') return now;
        await press('확인');
        return null;
      }, SUBMIT_WAIT_MS);
      return result ?? 'unknown';
    },
  };
}
