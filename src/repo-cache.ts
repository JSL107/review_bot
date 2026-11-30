import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

// 호출부를 찾으려고 레포의 base 브랜치를 커밋 하나 깊이로 받아 둔다. GitHub 코드 검색은 큰 레포를 색인하지 않아
// (2026-11-30 실측: schoolbell-e/sbe-api-v5·v4 0건) 쓸 수 없었다. 인증은 이미 로그인된 gh 를 git 자격 도우미로 쓴다.
// shortcut: 받은 사본은 지우지 않는다(sbe-api-v5 54MB). 레포가 많아져 디스크가 문제 되면 오래 안 쓴 사본을 지운다.

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 120_000;
const FETCH_RETRY_DELAY_MS = 3_000;

const cacheRoot = (): string =>
  join(process.env.REVIEW_BOT_HOME ?? join(homedir(), '.review_bot'), 'repos');

const git = async (cwd: string, args: string[], timeout = 30_000): Promise<string> => {
  const { stdout } = await promisify(execFile)(
    'git',
    ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args],
    // 인증이 안 되면 터미널에 비밀번호를 묻고 멈추지 말고 실패하게 한다.
    { cwd, maxBuffer: GIT_MAX_BUFFER, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
  );
  return stdout;
};

// 리뷰가 볼 파일이 아닌 것 — 생성물·압축본·잠금 파일.
const NOISE_PATHSPECS = [':!*.min.js', ':!*.map', ':!dist/**', ':!build/**', ':!*.lock', ':!*-lock.json', ':!*-lock.yaml'];

export interface RepoSnapshot {
  // 이름이 단어로 들어 있는 파일 경로.
  grepFiles: (word: string) => Promise<string[]>;
  readFile: (path: string) => Promise<string>;
}

// base 브랜치 끝 커밋을 받아 둔다. 이미 받은 사본이 있으면 바뀐 것만 받는다.
export const fetchBaseSnapshot = async (repo: string, ref: string): Promise<RepoSnapshot> => {
  const dir = join(cacheRoot(), repo.replace('/', '__'));
  mkdirSync(dir, { recursive: true });
  await git(dir, ['init', '-q']);
  // 서버와 CLI 가 같은 사본을 동시에 받을 수 있다. 공용 remote·FETCH_HEAD 대신 받을 때마다 다른 ref 에 받아 서로의 커밋을 섞지 않는다.
  const target = `refs/review-bot/${randomUUID()}`;
  const fetch = (): Promise<string> =>
    git(dir, ['fetch', '-q', '--depth', '1', '--no-tags', `https://github.com/${repo}.git`, `+${ref}:${target}`], FETCH_TIMEOUT_MS);
  // 다른 프로세스가 같은 사본을 받는 중이면 잠금 때문에 실패한다. 잠깐 기다려 한 번만 다시 받는다.
  await fetch().catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, FETCH_RETRY_DELAY_MS));
    return await fetch();
  });
  const commit = (await git(dir, ['rev-parse', target])).trim();
  // ref 는 바로 지운다. 커밋 객체는 남아 이번 리뷰가 읽는 동안 쓸 수 있다.
  await git(dir, ['update-ref', '-d', target]);
  return {
    grepFiles: async (word) => {
      try {
        const out = await git(dir, ['grep', '-l', '-I', '-w', '-F', '-e', word, commit, '--', '.', ...NOISE_PATHSPECS]);
        return out.split('\n').filter(Boolean).map((line) => line.slice(commit.length + 1));
      } catch (error: unknown) {
        // git grep 은 못 찾으면 종료 코드 1 이다.
        if ((error as { code?: number }).code === 1) {
          return [];
        }
        throw error;
      }
    },
    readFile: async (path) => await git(dir, ['show', `${commit}:${path}`]),
  };
};
