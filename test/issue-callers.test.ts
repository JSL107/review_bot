import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { extractChangedSymbols, findCallSites, referencesModule, renderCallerSites } from '../src/callers.js';
import { formatIssueComment, hasSomethingToSay, parseIssueReview } from '../src/issue-review.js';
import { parseTargetReference } from '../src/pr-reference.js';

const DIFF = [
  'diff --git a/src/order.ts b/src/order.ts',
  '--- a/src/order.ts',
  '+++ b/src/order.ts',
  '@@ -1,3 +1,3 @@',
  '-export const totalPrice = (items: Item[]): number => {',
  '+export const totalPrice = (items: Item[], coupon?: Coupon): number | null => {',
  '+export const brandNew = ({',
  '-export function legacyTotal(items) {',
  'diff --git a/src/order.spec.ts b/src/order.spec.ts',
  '--- a/src/order.spec.ts',
  '+++ b/src/order.spec.ts',
  '-const helperForTest = () => {',
  'diff --git a/src/cart.ts b/src/cart.ts',
  '--- a/src/cart.ts',
  '+++ b/src/cart.ts',
  '-  async loadCart(',
  '-  if (ready) {',
].join('\n');

describe('extractChangedSymbols', () => {
  it('base 에 있던 정의(- 줄)만, 테스트 파일과 예약어는 빼고 고른다', () => {
    assert.deepEqual(extractChangedSymbols(DIFF), [
      { name: 'totalPrice', path: 'src/order.ts' },
      { name: 'legacyTotal', path: 'src/order.ts' },
      { name: 'loadCart', path: 'src/cart.ts' },
    ]);
  });
});

describe('referencesModule', () => {
  it('정의 파일을 import 하는 파일만 인정한다', () => {
    assert.equal(referencesModule("import { totalPrice } from '../order';", 'src/order.ts'), true);
    assert.equal(referencesModule("import { totalPrice } from './order.js';", 'src/order.ts'), true);
    assert.equal(referencesModule('from app.order import total_price', 'app/order.py'), true);
    assert.equal(referencesModule("import { x } from './order-history';", 'src/order.ts'), false);
    assert.equal(referencesModule('const totalPrice = 1;', 'src/order.ts'), false);
  });

  it('index 파일이면 폴더 이름을 본다', () => {
    assert.equal(referencesModule("import { a } from '@/billing';", 'src/billing/index.ts'), true);
  });
});

describe('findCallSites', () => {
  it('정의 줄은 빼고, 부르는 곳을 줄 번호와 함께 자른다', () => {
    const content = ['import { totalPrice } from "./order";', 'const totalPriceX = 1;', 'export const totalPrice = () => 0;', 'const sum = totalPrice(items);'].join('\n');
    const sites = findCallSites(content, 'totalPrice');
    assert.equal(sites.length, 1);
    assert.match(sites[0].text, /4: const sum = totalPrice\(items\);/);
    assert.doesNotMatch(sites[0].text.split('\n').find((line) => line.startsWith('3:')) ?? '', /^$/);
  });

  it('호출부가 없으면 블록을 만들지 않는다', () => {
    assert.equal(renderCallerSites([]), '');
  });
});

describe('parseTargetReference', () => {
  it('주소에서 PR 과 issue 를 가른다', () => {
    assert.deepEqual(parseTargetReference('https://github.com/o/r/issues/45'), { repo: 'o/r', number: 45, kind: 'issue' });
    assert.deepEqual(parseTargetReference('https://github.com/o/r/pull/7'), { repo: 'o/r', number: 7, kind: 'pull' });
    assert.deepEqual(parseTargetReference('o/r#9'), { repo: 'o/r', number: 9 });
    assert.throws(() => parseTargetReference('nope'));
  });
});

describe('parseIssueReview', () => {
  it('후보 목록에 없는 중복 번호와 잘못된 종류는 버린다', () => {
    const text = JSON.stringify({
      summary: ' 로그인 후 빈 화면 ',
      kind: 'crash',
      missingInfo: ['앱 버전', '', 3],
      questions: ['어떤 기기에서 보셨나요?'],
      duplicates: [{ number: 12, reason: '같은 빈 화면' }, { number: 999, reason: '없는 번호' }, { number: 12, reason: '중복' }],
    });
    const review = parseIssueReview(`\`\`\`json\n${text}\n\`\`\``, new Set([12, 13]));
    assert.equal(review.kind, 'other');
    assert.equal(review.summary, '로그인 후 빈 화면');
    assert.deepEqual(review.missingInfo, ['앱 버전']);
    assert.deepEqual(review.duplicates, [{ number: 12, reason: '같은 빈 화면' }]);
  });

  it('JSON 이 아니면 실패로 던진다(다른 AI 로 넘길 사유)', () => {
    assert.throws(() => parseIssueReview('잘 모르겠어요', new Set()));
  });
});

describe('formatIssueComment', () => {
  it('물을 문장이 있으면 그것을, 비슷한 issue 는 링크로 쓴다', () => {
    const body = formatIssueComment({
      summary: 's',
      kind: 'bug',
      missingInfo: ['앱 버전'],
      questions: ['앱 버전을 알려 주실 수 있을까요?'],
      duplicates: [{ number: 12, reason: '같은 증상' }],
    });
    assert.match(body, /확인 부탁드려요\*\*\n- 앱 버전을 알려 주실 수 있을까요\?/);
    assert.doesNotMatch(body, /있으면 빨리/);
    assert.match(body, /- #12 — 같은 증상/);
  });

  it('물을 것도 중복도 없으면 올릴 것이 없다', () => {
    assert.equal(hasSomethingToSay({ summary: 's', kind: 'question', missingInfo: [], questions: [], duplicates: [] }), false);
  });
});
