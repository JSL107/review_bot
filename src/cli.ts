#!/usr/bin/env node
import './tool-path.js';
import { confirm, input, select } from '@inquirer/prompts';
import { parseArgs, styleText } from 'node:util';

import { formatReview } from './format.js';
import { listCandidatePullRequests } from './github.js';
import { ModelProvider } from './model.js';
import { formatIssueComment } from './issue-review.js';
import { isIssueTarget, publishIssueReview, runIssueReview } from './issue-runner.js';
import { parsePrReference, parseTargetReference } from './pr-reference.js';
import { DEFAULT_INLINE_MAX, planPublication } from './publish.js';
import { publishReview, runReview } from './review-runner.js';
import { PullRequestReview, ReviewError } from './review.type.js';
import { Store } from './store.js';

const HELP = `pr-review — codex / claude CLI 로 GitHub PR 을 리뷰한다

사용법
  pr-review [PR] [옵션]

  PR      https://github.com/owner/repo/pull/123 또는 owner/repo#123
          issue 주소(.../issues/45)나 issue 번호를 주면 issue 를 정리한다(빠진 정보·물을 것·비슷한 issue)
          생략하면 리뷰 요청·내 PR 목록에서 고른다(터미널일 때)

옵션
  -m, --model <codex|claude>   리뷰 모델 (생략하면 선택 화면, 비대화형이면 codex)
      --model-name <이름>       세부 모델 (기본: codex 는 ~/.codex/config.toml, claude 는 계정 기본값)
  -c, --comment                 결과를 PR 리뷰 코멘트로 게시 (게시 전 확인)
      --no-comment              터미널에만 출력
  -y, --yes                     게시 확인을 건너뛴다 (비대화형에서 게시하려면 필수)
      --no-fallback             고른 AI 가 실패해도 다른 AI 로 넘기지 않음 (기본: 설정값, 처음엔 켜짐)
      --inline-max <n>          게시할 지적 상한 (기본 ${DEFAULT_INLINE_MAX})
  -i, --instruction <문장>      이번 리뷰에 덧붙일 지시 (예: "보안 위주로")
      --timeout <초>            모델 호출 제한 시간 (기본 600)
      --json                    리뷰 결과를 JSON 으로 stdout 에 출력
  -h, --help
`;

const log = (message: string): void => {
  process.stderr.write(`${styleText('gray', message)}\n`);
};

const parseProvider = (raw: string): ModelProvider => {
  if (raw === 'codex' || raw === 'claude') {
    return raw;
  }
  throw new ReviewError(`--model 은 codex 또는 claude 여야 합니다: "${raw}"`);
};

const parsePositiveInt = (raw: string, name: string): number => {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ReviewError(`${name} 은 0 이상의 정수여야 합니다: "${raw}"`);
  }
  return parsed;
};

const pickPullRequest = async (): Promise<string> => {
  log('리뷰 요청·내 PR 을 불러오는 중…');
  const candidates = await listCandidatePullRequests();
  const MANUAL = '__manual__';
  const picked = await select({
    message: '리뷰할 PR',
    choices: [
      ...candidates.map((candidate) => ({
        name: `[${candidate.role}] ${candidate.repo}#${candidate.number} ${candidate.title}`,
        value: `${candidate.repo}#${candidate.number}`,
      })),
      { name: '직접 입력', value: MANUAL },
    ],
    pageSize: 15,
  });
  if (picked !== MANUAL) {
    return picked;
  }
  return await input({
    message: 'PR URL 또는 owner/repo#번호',
    validate: (value) => {
      try {
        parsePrReference(value);
        return true;
      } catch (error: unknown) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
};

const main = async (): Promise<void> => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    allowNegative: true,
    options: {
      model: { type: 'string', short: 'm' },
      'model-name': { type: 'string' },
      fallback: { type: 'boolean' },
      comment: { type: 'boolean', short: 'c' },
      yes: { type: 'boolean', short: 'y' },
      'inline-max': { type: 'string' },
      instruction: { type: 'string', short: 'i' },
      timeout: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help === true) {
    process.stdout.write(HELP);
    return;
  }

  // 선택 화면은 stdout 에 그려진다 — `--json > file` 처럼 출력을 돌리면 비대화형으로 본다.
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;

  const rawRef = positionals[0] ?? (interactive ? await pickPullRequest() : undefined);
  if (rawRef === undefined) {
    throw new ReviewError('PR 을 지정하세요. 예: pr-review owner/repo#123 (도움말: --help)');
  }
  const target = parseTargetReference(rawRef);
  const ref = { repo: target.repo, number: target.number };

  const provider: ModelProvider =
    values.model !== undefined
      ? parseProvider(values.model)
      : interactive
        ? await select<ModelProvider>({
            message: '리뷰 모델',
            choices: [
              { name: 'codex (ChatGPT 구독)', value: 'codex' },
              { name: 'claude (Claude 구독)', value: 'claude' },
            ],
          })
        : 'codex';

  const publish: boolean =
    values.comment ??
    (interactive
      ? await select<boolean>({
          message: '결과를 어디로 낼까요',
          choices: [
            { name: '터미널에만 출력', value: false },
            { name: 'GitHub 에 코멘트로 게시 (게시 전 한 번 더 확인)', value: true },
          ],
        })
      : false);

  const inlineMax =
    values['inline-max'] === undefined
      ? DEFAULT_INLINE_MAX
      : parsePositiveInt(values['inline-max'], '--inline-max');
  const timeoutMs =
    (values.timeout === undefined ? 600 : parsePositiveInt(values.timeout, '--timeout')) * 1000;

  const store = new Store();
  if (await isIssueTarget(target)) {
    const issueRecord = await runIssueReview({
      store,
      ref,
      trigger: 'cli',
      provider,
      modelName: values['model-name'],
      timeoutMs,
      fallback: values.fallback,
      onProgress: log,
    });
    const issueReview = issueRecord.review;
    if (issueReview === undefined) {
      return;
    }
    process.stdout.write(
      values.json === true
        ? `${JSON.stringify({ issue: `${ref.repo}#${ref.number}`, modelUsed: issueRecord.modelUsed, review: issueReview }, null, 2)}\n`
        : `${ref.repo}#${ref.number} ${issueRecord.title}\n${issueReview.summary}\n\n${formatIssueComment(issueReview)}\n`,
    );
    if (!publish) {
      return;
    }
    if (values.yes !== true && !(interactive && (await confirm({ message: `${ref.repo}#${ref.number} issue 에 올릴까요?`, default: false })))) {
      log('올리지 않았습니다. 비대화형에서 올리려면 --yes 를 붙이세요.');
      return;
    }
    const posted = await publishIssueReview({ store, record: issueRecord });
    log(posted === 'posted' ? `올림: ${issueRecord.published?.url ?? ''}` : '물어볼 것이 없어서 올리지 않았어요.');
    return;
  }
  const { record, snapshot } = await runReview({
    store,
    ref,
    trigger: 'cli',
    provider,
    modelName: values['model-name'],
    timeoutMs,
    instruction: values.instruction,
    fallback: values.fallback,
    onProgress: log,
  });
  const { detail, diff } = snapshot;
  const review = record.review as PullRequestReview;
  const modelUsed = record.modelUsed ?? provider;

  if (values.json === true) {
    process.stdout.write(`${JSON.stringify({ pr: `${ref.repo}#${ref.number}`, headSha: detail.headSha, modelUsed, rulesUsed: record.rulesUsed, testsAttached: record.testsAttached, learnedCategories: record.learnedCategories, review }, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReview({ detail, review, modelUsed, truncated: diff.truncated })}\n`);
  }

  if (!publish) {
    return;
  }

  const plan = planPublication({ detail, diff, review, inlineMax });
  log(`게시 예정: 인라인 ${plan.inlineCount}건 · 본문 목록 ${plan.bodyCount}건${plan.droppedCount > 0 ? ` · 상한 밖 ${plan.droppedCount}건 제외` : ''}`);
  if (values.yes !== true) {
    if (!interactive) {
      log('비대화형 실행이라 게시하지 않았습니다. 게시하려면 --yes 를 붙이세요.');
      return;
    }
    const ok = await confirm({
      message: `${ref.repo}#${ref.number} 에 게시할까요?`,
      default: false,
    });
    if (!ok) {
      log('게시하지 않았습니다. 나중에 대시보드(pnpm dev)에서 게시할 수 있습니다.');
      return;
    }
  }
  const result = await publishReview({ store, record, snapshot, inlineMax, onProgress: log });
  log(result === 'posted' ? `게시 완료: ${record.published?.url ?? ''}` : '새 의견이 없어서 올리지 않았어요. 이 PR 에 이미 올린 의견과 같아요.');
};

main().catch((error: unknown) => {
  // 선택 화면에서 Ctrl+C.
  if (error instanceof Error && error.name === 'ExitPromptError') {
    process.exitCode = 130;
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${styleText('red', '오류')}: ${message}\n`);
  process.exitCode = 1;
});
