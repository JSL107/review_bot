import { isSecretFilePath } from './diff.js';
import { fetchBaseSnapshot } from './repo-cache.js';
import { PullRequestDetail, PullRequestDiff } from './review.type.js';
import { wrapUntrustedInput } from './untrusted-input.js';

// 모델은 파일을 못 읽어 diff 만 본다. 바뀐 함수를 diff 밖에서 부르는 곳을 base 브랜치 사본에서 찾아 앞뒤 몇 줄을 싣는다 —
// 시그니처를 바꾸고 다른 파일의 호출부를 안 고친 버그를 잡으려는 것이다.

const TEST_PATH = /(^|\/)(test|tests|__tests__)\/|\.(spec|test)\.[jt]sx?$/;
// 호출부로 인정하는 파일 — 문서·설정 속 같은 이름은 호출이 아니다.
const CODE_PATH = /\.(?:[cm]?[jt]sx?|py|go|java|kt|kts|rb|php|cs|swift|rs|scala|dart|vue|svelte)$/;

const MAX_SYMBOLS = 4;
const MAX_FILES_PER_SYMBOL = 3;
// 이름만 같은 파일을 걸러 내느라 읽어 보는 상한.
const MAX_FILES_READ_PER_SYMBOL = 15;
const MAX_SITES_PER_FILE = 2;
const CONTEXT_LINES = 6;
const MAX_BLOCK_BYTES = 12_000;
const MIN_SYMBOL_LENGTH = 4;

const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'constructor', 'async', 'await',
  'else', 'new', 'typeof', 'super', 'this', 'import', 'export', 'default', 'static', 'public',
  'private', 'protected', 'get', 'set', 'then', 'main', 'init', 'render', 'test', 'describe', '__init__',
]);

const DEFINITION_PATTERNS = [
  /\b(?:function|def|func|fn)\s+([A-Za-z_$][\w$]*)/,
  // 화살표 함수. 인자가 다음 줄로 이어지는 `= ({` 도 잡는다.
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/,
  // 클래스 메서드: 들여쓴 줄에서 이름(인자) { 또는 이름(인자): 타입 {
  /^\s+(?:(?:public|private|protected|static|async|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{\s*$/,
  // 인자가 다음 줄로 이어지는 메서드: 이름( 로 끝나는 줄
  /^\s+(?:(?:public|private|protected|static|async|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\(\s*$/,
];

const definedName = (line: string): string | undefined => {
  for (const pattern of DEFINITION_PATTERNS) {
    const name = line.match(pattern)?.[1];
    if (name !== undefined && name.length >= MIN_SYMBOL_LENGTH && !KEYWORDS.has(name)) {
      return name;
    }
  }
  return undefined;
};

export interface ChangedSymbol {
  name: string;
  // 정의가 있던 파일(base 경로).
  path: string;
}

// base 에 있던 정의가 바뀌거나 지워진(- 줄) 함수. 새로 만든 함수는 base 에 호출부가 있을 수 없어 뺀다.
// 테스트 파일의 정의는 호출부를 찾을 이유가 없어 뺀다.
export const extractChangedSymbols = (diff: string): ChangedSymbol[] => {
  const symbols = new Map<string, ChangedSymbol>();
  let path = '';
  for (const line of diff.split('\n')) {
    const header = line.match(/^diff --git a\/(\S+) b\//);
    if (header !== null) {
      path = header[1];
      continue;
    }
    if (!line.startsWith('-') || line.startsWith('--- ') || TEST_PATH.test(path)) {
      continue;
    }
    const name = definedName(line.slice(1));
    if (name !== undefined && !symbols.has(name)) {
      symbols.set(name, { name, path });
    }
  }
  return [...symbols.values()].slice(0, MAX_SYMBOLS);
};

// import 경로에 나올 모듈 이름. index 파일이면 폴더 이름이다.
const moduleStem = (path: string): string => {
  const parts = path.split('/');
  const stem = (parts.at(-1) ?? '').replace(/\.[^.]+$/, '');
  return stem === 'index' && parts.length > 1 ? parts[parts.length - 2] : stem;
};

// 이름만 같은 다른 함수를 호출부로 싣지 않도록, 정의 파일의 모듈 이름이 들어 있는(import 하는) 파일만 인정한다.
// shortcut: 묶음 파일(index) 로 다시 내보내 쓰는 호출부는 놓친다. 놓침이 보이면 import 경로를 실제로 풀어 본다.
export const referencesModule = (content: string, definitionPath: string): boolean => {
  const stem = moduleStem(definitionPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // './foo' · '../foo.js' · from a.foo import · import foo
  return new RegExp(`(?:['"/.]|from |import )${stem}(?:\\.[cm]?[jt]sx?)?(?:['"\\s]|$)`, 'm').test(content);
};

export interface CallerSite {
  symbol: string;
  path: string;
  startLine: number;
  text: string;
}

// 이름이 단어로 나오고 정의 줄이 아닌 곳. 앞뒤 CONTEXT_LINES 줄을 줄 번호와 함께 자른다.
export const findCallSites = (content: string, symbol: string): { startLine: number; text: string }[] => {
  const lines = content.split('\n');
  const word = new RegExp(`(?<![\\w$])${symbol.replace(/\$/g, '\\$')}(?![\\w$])`);
  const sites: { startLine: number; text: string }[] = [];
  let coveredUntil = -1;
  for (let index = 0; index < lines.length && sites.length < MAX_SITES_PER_FILE; index += 1) {
    if (index <= coveredUntil || !word.test(lines[index]) || definedName(lines[index]) === symbol) {
      continue;
    }
    const start = Math.max(0, index - CONTEXT_LINES);
    const end = Math.min(lines.length - 1, index + CONTEXT_LINES);
    coveredUntil = end;
    sites.push({
      startLine: start + 1,
      text: lines.slice(start, end + 1).map((text, offset) => `${start + offset + 1}: ${text}`).join('\n'),
    });
  }
  return sites;
};

export const loadCallerSites = async ({
  detail,
  diff,
  warn,
}: {
  detail: PullRequestDetail;
  diff: PullRequestDiff;
  warn: (message: string) => void;
}): Promise<CallerSite[]> => {
  const symbols = extractChangedSymbols(diff.rawDiff);
  if (symbols.length === 0) {
    return [];
  }
  const changed = new Set(detail.changedFiles);
  const sites: CallerSite[] = [];
  let bytes = 0;
  try {
    const snapshot = await fetchBaseSnapshot(detail.repo, detail.baseRef);
    for (const symbol of symbols) {
      // diff 에 이미 보이는 파일은 뺀다. 비밀 파일은 내용을 모델에 보내지 않는다. 테스트보다 동작 코드를 먼저 본다.
      const candidates = (await snapshot.grepFiles(symbol.name))
        .filter((path) => CODE_PATH.test(path) && !changed.has(path) && !isSecretFilePath(path))
        .sort((left, right) => Number(TEST_PATH.test(left)) - Number(TEST_PATH.test(right)))
        .slice(0, MAX_FILES_READ_PER_SYMBOL);
      let files = 0;
      for (const path of candidates) {
        if (files >= MAX_FILES_PER_SYMBOL) {
          break;
        }
        const content = await snapshot.readFile(path);
        if (!referencesModule(content, symbol.path)) {
          continue;
        }
        files += 1;
        for (const site of findCallSites(content, symbol.name)) {
          const size = Buffer.byteLength(site.text, 'utf-8');
          if (bytes + size > MAX_BLOCK_BYTES) {
            return sites;
          }
          bytes += size;
          sites.push({ symbol: symbol.name, path, ...site });
        }
      }
    }
  } catch (error: unknown) {
    // 호출부는 보조 입력이다. 못 받아도 리뷰는 모은 데까지로 계속한다.
    warn(`${detail.repo}#${detail.number} 호출부를 다 찾지 못했어요: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  }
  return sites;
};

export const renderCallerSites = (sites: CallerSite[]): string => {
  if (sites.length === 0) {
    return '';
  }
  const body = sites.map((site) => `### ${site.symbol} — ${site.path}\n${site.text}`).join('\n\n');
  return [
    '',
    '',
    '[호출부] — diff 에서 정의가 바뀐 함수를 diff 밖에서 부르는 곳(기본 브랜치 기준, 줄 번호 포함). 일부만 실었다 — 여기 없다고 다른 호출부가 없는 것은 아니다.',
    wrapUntrustedInput(body),
  ].join('\n');
};
