import { PROVIDER_LABEL, withFallback } from './fallback.js';
import { createIssueComment, getIssue, isPullRequestNumber, listIssues } from './github.js';
import {
  buildIssuePrompt,
  formatIssueComment,
  hasSomethingToSay,
  ISSUE_REVIEWER_SYSTEM_PROMPT,
  parseIssueReview,
} from './issue-review.js';
import { complete, ModelProvider } from './model.js';
import { ParsedPrReference, ParsedTargetReference } from './pr-reference.js';
import { ReviewError } from './review.type.js';
import { playSound } from './sound.js';
import { IssueReviewRecord, ReviewTrigger, Store } from './store.js';

// issue 정리의 단일 경로 — 단발 CLI · 상주 스윕 · 페이지의 수동 요청이 모두 지난다.

// 중복 후보로 보여 줄 기존 issue 수. 제목만 싣는다.
const DUPLICATE_CANDIDATES = 100;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// owner/repo#123 은 PR 인지 issue 인지 주소만으로 모른다. 주소에 드러나면 그대로, 아니면 GitHub 에 묻는다.
export const isIssueTarget = async (target: ParsedTargetReference): Promise<boolean> =>
  target.kind === undefined ? !(await isPullRequestNumber(target)) : target.kind === 'issue';

export interface RunIssueReviewInput {
  store: Store;
  ref: ParsedPrReference;
  trigger: ReviewTrigger;
  provider: ModelProvider;
  modelName?: string;
  timeoutMs: number;
  publish?: boolean;
  fallback?: boolean;
  onProgress?: (message: string) => void;
}

export const runIssueReview = async ({
  store,
  ref,
  trigger,
  provider,
  modelName,
  timeoutMs,
  publish,
  fallback,
  onProgress,
}: RunIssueReviewInput): Promise<IssueReviewRecord> => {
  const progress = onProgress ?? ((): void => {});
  const label = `${ref.repo}#${ref.number}`;
  const record = store.addIssueReview({ repo: ref.repo, number: ref.number, trigger });
  store.save();
  try {
    progress('issue 내용을 가져오는 중이에요.');
    const [issue, all] = await Promise.all([getIssue(ref), listIssues(ref.repo, 'all', DUPLICATE_CANDIDATES + 1)]);
    record.title = issue.title;
    const others = all.filter((other) => other.number !== ref.number).slice(0, DUPLICATE_CANDIDATES);
    const candidateNumbers = new Set(others.map((other) => other.number));

    progress('AI 가 issue 를 읽고 있어요.');
    const prompt = buildIssuePrompt(issue, others);
    const outcome = await withFallback({
      primary: provider,
      enabled: fallback ?? store.state.config.fallback,
      attempt: async (current) => {
        const completion = await complete({
          prompt,
          systemPrompt: ISSUE_REVIEWER_SYSTEM_PROMPT,
          options: { provider: current, model: current === provider ? modelName || undefined : undefined, timeoutMs },
        });
        return { completion, review: parseIssueReview(completion.text, candidateNumbers) };
      },
      onSwitch: (next, error) => {
        store.log('warn', `${label} ${PROVIDER_LABEL[provider]} issue 정리에 실패해서 ${PROVIDER_LABEL[next]} 로 다시 해요: ${errorMessage(error).split('\n')[0]}`);
        progress(`${PROVIDER_LABEL[provider]} 가 실패해서 ${PROVIDER_LABEL[next]} 로 다시 읽고 있어요.`);
      },
    });
    record.review = outcome.result.review;
    record.modelUsed = outcome.result.completion.modelUsed;
    if (outcome.fellBack) {
      record.fallbackFrom = provider;
    }
    record.status = 'done';
    record.finishedAt = new Date().toISOString();
    store.log(
      'info',
      hasSomethingToSay(record.review)
        ? `${label} issue 를 정리했어요. 물어볼 것 ${record.review.questions.length}개, 비슷한 issue ${record.review.duplicates.length}개.`
        : `${label} issue 를 정리했어요. 더 물어볼 것이 없어요.`,
    );
    store.save();
    playSound('clean', store.state.config.sound);

    if (publish === true) {
      try {
        await publishIssueReview({ store, record });
      } catch (error: unknown) {
        // 정리는 끝났고 올리기만 실패했다. 기록을 남기고, 화면의 "issue 에 올리기" 로 다시 올릴 수 있다.
        store.log('error', `${label} issue 에 올리지 못했어요: ${errorMessage(error).split('\n')[0]}`);
        store.save();
        throw error;
      }
    }
    return record;
  } catch (error: unknown) {
    if (record.status === 'running') {
      record.status = 'failed';
      record.error = errorMessage(error);
      record.finishedAt = new Date().toISOString();
      store.log('error', `${label} issue 정리에 실패했어요: ${errorMessage(error).split('\n')[0]}`);
      store.save();
      playSound('failed', store.state.config.sound);
    }
    throw error;
  }
};

// 물을 것도 중복도 없으면 올리지 않는다 — "확인했습니다" 만 남는 코멘트는 issue 를 시끄럽게 할 뿐이다.
export const publishIssueReview = async ({
  store,
  record,
}: {
  store: Store;
  record: IssueReviewRecord;
}): Promise<'posted' | 'nothing-to-say'> => {
  if (record.review === undefined) {
    throw new ReviewError('완료되지 않은 issue 정리는 올릴 수 없습니다.');
  }
  if (record.published !== undefined) {
    throw new ReviewError(`이미 올렸습니다: ${record.published.url}`);
  }
  const label = `${record.repo}#${record.number}`;
  // 다시 정리한 결과를 또 올리면 같은 issue 에 봇 코멘트가 쌓인다.
  const earlier = store.state.issueReviews.find(
    (other) =>
      other.id !== record.id &&
      other.repo.toLowerCase() === record.repo.toLowerCase() &&
      other.number === record.number &&
      other.published !== undefined,
  );
  if (earlier?.published !== undefined) {
    throw new ReviewError(`이 issue 에는 이미 정리를 올렸습니다: ${earlier.published.url}`);
  }
  if (!hasSomethingToSay(record.review)) {
    record.nothingToSay = true;
    store.log('info', `${label} 물어볼 것이 없어서 issue 에 올리지 않았어요.`);
    store.save();
    return 'nothing-to-say';
  }
  const url = await createIssueComment({ repo: record.repo, number: record.number }, formatIssueComment(record.review));
  record.published = { at: new Date().toISOString(), url };
  store.log('info', `${label} issue 에 정리를 올렸어요.`);
  store.save();
  return 'posted';
};
