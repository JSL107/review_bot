import { execFile } from 'node:child_process';

import { ReviewRecord } from './store.js';

// 리뷰가 끝났을 때 결과별로 다른 macOS 기본 효과음을 낸다. 대시보드 창을 닫아도 들리도록 서버에서 낸다.
const SOUND_DIR = '/System/Library/Sounds';

export type ReviewSound = 'clean' | 'mustFix' | 'failed';

const SOUND_FILE: Record<ReviewSound, string> = {
  clean: 'Glass.aiff',
  mustFix: 'Funk.aiff',
  failed: 'Basso.aiff',
};

export const soundFor = (record: ReviewRecord): ReviewSound => {
  if (record.status === 'failed') {
    return 'failed';
  }
  return record.review?.findings.some((finding) => finding.severity === 'MUST_FIX') ? 'mustFix' : 'clean';
};

// 소리는 부가 기능이라 실패해도 리뷰 흐름을 막지 않는다. afplay 가 없는 Linux 에서는 조용히 넘어간다.
export const playSound = (sound: ReviewSound, enabled: boolean): void => {
  if (!enabled || process.platform !== 'darwin') {
    return;
  }
  execFile('afplay', [`${SOUND_DIR}/${SOUND_FILE[sound]}`], () => {});
};

export const playReviewSound = (record: ReviewRecord, enabled: boolean): void => playSound(soundFor(record), enabled);
