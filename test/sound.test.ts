import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { soundFor } from '../src/sound.js';
import { ReviewRecord } from '../src/store.js';

const record = (status: ReviewRecord['status'], severities: string[] = []): ReviewRecord =>
  ({
    status,
    review: status === 'done' ? { findings: severities.map((severity) => ({ severity })) } : undefined,
  }) as unknown as ReviewRecord;

describe('soundFor', () => {
  it('실패한 리뷰는 실패 소리', () => {
    assert.equal(soundFor(record('failed')), 'failed');
  });

  it('꼭 고칠 것이 하나라도 있으면 그 소리', () => {
    assert.equal(soundFor(record('done', ['NICE_TO_HAVE', 'MUST_FIX'])), 'mustFix');
  });

  it('꼭 고칠 것이 없으면 완료 소리', () => {
    assert.equal(soundFor(record('done', ['NICE_TO_HAVE'])), 'clean');
    assert.equal(soundFor(record('done')), 'clean');
  });
});
