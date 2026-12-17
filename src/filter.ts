import type { DriftMapConfig, FileDiff, FilterResult, TriggeredTarget } from './types';

export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * Converts a POSIX glob pattern (`**`, `*`, `?`, `{a,b}`) into a safe RegExp.
 */
export function globToRegExp(glob: string): RegExp {
  const norm = normalizePath(glob);
  let regex = '^';
  let i = 0;

  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i++;
      continue;
    }
    if (ch === '{') {
      const close = norm.indexOf('}', i);
      if (close !== -1) {
        const options = norm
          .slice(i + 1, close)
          .split(',')
          .map((o) => o.replace(/[.+^$|()[\]\\]/g, '\\$&'));
        regex += `(?:${options.join('|')})`;
        i = close + 1;
        continue;
      }
    }
    if ('+^$.|()[]\\'.includes(ch)) {
      regex += '\\' + ch;
    } else {
      regex += ch;
    }
    i++;
  }

  regex += '$';
  return new RegExp(regex);
}

export function matchesAnyGlob(filePath: string, patterns: string[]): boolean {
  const norm = normalizePath(filePath);
  return patterns.some((pattern) => globToRegExp(pattern).test(norm));
}

/**
 * Parses a unified git diff (`git diff` or GitHub PR `.diff`) into structured `FileDiff` entries.
 */
export function parseUnifiedDiff(rawDiff: string): FileDiff[] {
  const normalized = rawDiff.replace(/\r\n/g, '\n');
  if (!normalized.trim()) return [];

  const files: FileDiff[] = [];
  const chunks = normalized.split(/^diff --git /m).filter((c) => c.trim().length > 0);

  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const header = lines[0] || '';
    let filePath = '';
    let status: FileDiff['status'] = 'modified';

    for (const line of lines.slice(0, 8)) {
      if (line.startsWith('new file mode')) status = 'added';
      else if (line.startsWith('deleted file mode')) status = 'deleted';
      else if (line.startsWith('rename from ')) status = 'renamed';
      else if (line.startsWith('+++ b/')) {
        filePath = line.slice('+++ b/'.length).trim();
      }
    }

    if (!filePath) {
      const match = header.match(/a\/(.+?)\s+b\/(.+)$/);
      if (match) filePath = match[2].trim();
    }
    if (!filePath || filePath === '/dev/null') continue;

    const addedLines: string[] = [];
    const removedLines: string[] = [];
    const patchLines: string[] = [];
    let inHunk = false;

    for (const line of lines) {
      if (line.startsWith('@@')) {
        inHunk = true;
      }
      if (!inHunk) continue;
      patchLines.push(line);
      if (line.startsWith('+') && !line.startsWith('+++')) {
        addedLines.push(line.slice(1));
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        removedLines.push(line.slice(1));
      }
    }

    files.push({
      path: normalizePath(filePath),
      status,
      patch: patchLines.join('\n'),
      addedLines,
      removedLines,
    });
  }

  return files;
}

/**
 * Deterministic 0-token filter:
 * Checks which `.driftmap.yml` rules match the PR diff without making any LLM call.
 */
export function evaluateDeterministicFilter(
  config: DriftMapConfig,
  diffs: FileDiff[],
  options: { skipIfDocTouched?: boolean } = {}
): FilterResult {
  const ignorePatterns = config.ignore || [];
  const relevantDiffs = diffs.filter((d) => !matchesAnyGlob(d.path, ignorePatterns));
  const changedPathsSet = new Set( diffs.map((d) => normalizePath(d.path)) );

  const triggeredTargets: TriggeredTarget[] = [];
  const skippedDocsAlreadyUpdated: string[] = [];

  for (const rule of config.rules) {
    const matchedCodeFiles = relevantDiffs.filter(
      (d) =>
        matchesAnyGlob(d.path, rule.watch) &&
        !rule.docs.some((doc) => normalizePath(doc) === normalizePath(d.path))
    );

    if (matchedCodeFiles.length === 0) continue;

    for (const rawDoc of rule.docs) {
      const docPath = normalizePath(rawDoc);
      const docUpdatedInPr = changedPathsSet.has(docPath);

      if (options.skipIfDocTouched && docUpdatedInPr) {
        skippedDocsAlreadyUpdated.push(docPath);
        continue;
      }

      triggeredTargets.push({
        rule,
        matchedCodeFiles,
        docPath,
        docUpdatedInPr,
      });
    }
  }

  return {
    impacted: triggeredTargets.length > 0,
    changedFilesCount: relevantDiffs.length,
    triggeredTargets,
    skippedDocsAlreadyUpdated,
  };
}
