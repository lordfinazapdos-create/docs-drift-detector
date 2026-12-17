import type { DriftMapConfig, DriftRule, DriftSeverity } from './types';

function stripQuotes(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line.trimEnd();
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(',')
    .map((item) => stripQuotes(item))
    .filter(Boolean);
}

/**
 * Lightweight deterministic parser for `.driftmap.yml` (and JSON fallback)
 * requiring zero external npm dependencies.
 */
export function parseDriftMap(content: string): DriftMapConfig {
  const trimmedAll = content.trim();
  if (!trimmedAll) {
    throw new Error('.driftmap.yml is empty.');
  }

  if (trimmedAll.startsWith('{')) {
    const parsed = JSON.parse(trimmedAll) as DriftMapConfig;
    return validateDriftMap(parsed);
  }

  const config: DriftMapConfig = {
    version: 1,
    ignore: [],
    silent_when_clean: true,
    fail_on_drift: false,
    rules: [],
  };

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let section: 'root' | 'ignore' | 'rules' = 'root';
  let currentRule: Partial<DriftRule> | null = null;
  let currentRuleListKey: 'watch' | 'docs' | null = null;

  const flushRule = () => {
    if (currentRule && (currentRule.id || currentRule.watch?.length || currentRule.docs?.length)) {
      config.rules.push({
        id: currentRule.id || `rule-${config.rules.length + 1}`,
        watch: currentRule.watch || [],
        docs: currentRule.docs || [],
        focus: currentRule.focus,
        severity: (currentRule.severity as DriftSeverity) || 'medium',
      });
    }
    currentRule = null;
    currentRuleListKey = null;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = stripInlineComment(lines[idx]);
    if (!rawLine.trim()) continue;

    const indent = rawLine.match(/^\s*/)?.[0].length ?? 0;
    const line = rawLine.trim();

    if (indent === 0) {
      if (section === 'rules') flushRule();
      currentRuleListKey = null;

      if (line.startsWith('version:')) {
        config.version = Number(stripQuotes(line.slice('version:'.length))) || 1;
        section = 'root';
      } else if (line.startsWith('silent_when_clean:')) {
        config.silent_when_clean = stripQuotes(line.slice('silent_when_clean:'.length)) !== 'false';
        section = 'root';
      } else if (line.startsWith('fail_on_drift:')) {
        config.fail_on_drift = stripQuotes(line.slice('fail_on_drift:'.length)) === 'true';
        section = 'root';
      } else if (line.startsWith('ignore:')) {
        const rest = line.slice('ignore:'.length).trim();
        if (rest.startsWith('[')) {
          config.ignore = parseInlineArray(rest);
          section = 'root';
        } else {
          section = 'ignore';
        }
      } else if (line.startsWith('rules:')) {
        section = 'rules';
      }
      continue;
    }

    if (section === 'ignore') {
      if (line.startsWith('- ')) {
        config.ignore!.push(stripQuotes(line.slice(2)));
      }
      continue;
    }

    if (section === 'rules') {
      // Only treat `- ` as a new rule item when at rule-list indentation (<= 2 spaces),
      // NOT when inside an indented `watch:` or `docs:` sub-list (>= 4 spaces or active list key).
      const isNestedListItem = currentRuleListKey !== null && indent >= 4;
      if (line.startsWith('- ') && !isNestedListItem) {
        flushRule();
        currentRule = { watch: [], docs: [], severity: 'medium' };
        const afterDash = line.slice(2).trim();
        if (afterDash) {
          applyRuleProperty(currentRule, afterDash, (listKey) => {
            currentRuleListKey = listKey;
          });
        }
        continue;
      }

      if (!currentRule) {
        currentRule = { watch: [], docs: [], severity: 'medium' };
      }

      if (line.startsWith('- ') && currentRuleListKey) {
        currentRule[currentRuleListKey]!.push(stripQuotes(line.slice(2)));
      } else {
        currentRuleListKey = null;
        applyRuleProperty(currentRule, line, (listKey) => {
          currentRuleListKey = listKey;
        });
      }
    }
  }

  flushRule();
  return validateDriftMap(config);
}

function applyRuleProperty(
  rule: Partial<DriftRule>,
  propLine: string,
  setListKey: (key: 'watch' | 'docs' | null) => void
): void {
  const colonIdx = propLine.indexOf(':');
  if (colonIdx === -1) return;
  const key = propLine.slice(0, colonIdx).trim();
  const val = propLine.slice(colonIdx + 1).trim();

  if (key === 'id') {
    rule.id = stripQuotes(val);
    setListKey(null);
  } else if (key === 'focus') {
    rule.focus = stripQuotes(val);
    setListKey(null);
  } else if (key === 'severity') {
    const sev = stripQuotes(val).toLowerCase();
    if (sev === 'high' || sev === 'medium' || sev === 'low') {
      rule.severity = sev;
    }
    setListKey(null);
  } else if (key === 'watch' || key === 'docs') {
    if (!rule[key]) rule[key] = [];
    if (val.startsWith('[') && val.endsWith(']')) {
      rule[key]!.push(...parseInlineArray(val));
      setListKey(null);
    } else if (val) {
      rule[key]!.push(stripQuotes(val));
      setListKey(null);
    } else {
      setListKey(key);
    }
  }
}

export function validateDriftMap(config: DriftMapConfig): DriftMapConfig {
  if (!Array.isArray(config.rules) || config.rules.length === 0) {
    throw new Error('.driftmap.yml must define at least one rule under `rules:`.');
  }
  for (const rule of config.rules) {
    if (!rule.watch || rule.watch.length === 0) {
      throw new Error(`Rule "${rule.id}" must define at least one glob pattern in \`watch\`.`);
    }
    if (!rule.docs || rule.docs.length === 0) {
      throw new Error(`Rule "${rule.id}" must define at least one Markdown target in \`docs\`.`);
    }
  }
  return config;
}
