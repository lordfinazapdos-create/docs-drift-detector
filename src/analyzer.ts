import type { AnalysisOutput, DriftSeverity, DriftSuggestion, TriggeredTarget } from './types';

export interface AnalyzerOptions {
  provider: 'openai' | 'gemini' | 'anthropic' | 'heuristic';
  model?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function numberDocumentLines(docContent: string): string {
  const lines = docContent.replace(/\r\n/g, '\n').split('\n');
  return lines.map((line, idx) => `${String(idx + 1).padStart(4, ' ')} | ${line}`).join('\n');
}

export function buildSystemPrompt(): string {
  return [
    'You are Docs Drift Detector, a precision DevOps & SOP auditing engine.',
    'Your ONLY job is to detect objective factual drift between a Pull Request git diff and a target Markdown SOP/Runbook/README.',
    '',
    'ANTI-FALSE-POSITIVE RULES:',
    '1. Report ONLY concrete factual discrepancies: changed API routes/methods/ports, added/renamed/removed environment variables, changed CLI flags/commands, changed deploy steps, thresholds, timeouts, or required permissions.',
    '2. NEVER suggest stylistic rewrites, grammar fixes, or generic boilerplate.',
    '3. If the documentation is still accurate or the code change is internal refactoring, return `"drifts": []`.',
    '4. `startLine` and `endLine` (1-indexed, inclusive) MUST match the exact lines in the numbered Markdown document.',
    '5. `suggestedBlock` MUST be a drop-in replacement for lines `startLine..endLine` (without line numbers) ready for a GitHub ```suggestion block.',
    '',
    'Respond strictly with valid JSON matching this schema:',
    '{"drifts":[{"severity":"high|medium|low","summary":"short title","reason":"1-sentence factual proof from diff","startLine":10,"endLine":12,"suggestedBlock":"exact replacement markdown lines","confidence":0.95}]}',
  ].join('\n');
}

export function buildUserPrompt(target: TriggeredTarget, docContent: string): string {
  const diffText = target.matchedCodeFiles
    .map((f) => `### File: ${f.path} (${f.status})\n\`\`\`diff\n${f.patch}\n\`\`\``)
    .join('\n\n');

  return [
    `Rule ID: ${target.rule.id}`,
    `Rule Focus: ${target.rule.focus || 'Endpoints, environment variables, CLI flags, ports, and operational steps'}`,
    `Target Document: ${target.docPath}`,
    '',
    '## Pull Request Code Diffs',
    diffText,
    '',
    `## Current Document (${target.docPath}) [1-indexed lines]`,
    numberDocumentLines(docContent),
  ].join('\n');
}

/**
 * Deterministic 0-token heuristic analyzer:
 * Catches common high-signal drifts without an API key (offline CI / dry-run / fallback):
 * 1. Added or renamed ENV variables (`.env*`, `process.env.X`, `os.environ["X"]`, `env.X`)
 * 2. Changed HTTP endpoints / routes (`/api/...`, `/v1/...`)
 * 3. Changed ports or CLI flags (`--flag`, `PORT=...`)
 */
export function runHeuristicAnalysis(
  target: TriggeredTarget,
  docContent: string
): DriftSuggestion[] {
  const suggestions: DriftSuggestion[] = [];
  const docLines = docContent.replace(/\r\n/g, '\n').split('\n');
  const severity: DriftSeverity = target.rule.severity || 'high';

  const addedText = target.matchedCodeFiles.flatMap((f) => f.addedLines).join('\n');
  const removedText = target.matchedCodeFiles.flatMap((f) => f.removedLines).join('\n');

  // 1. Detect renamed or newly added environment variables
  const extractEnvVars = (text: string): Map<string, string> => {
    const vars = new Map<string, string>();
    const envAssignRegex = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=\s*(.*)$/gm;
    let m: RegExpExecArray | null;
    while ((m = envAssignRegex.exec(text)) !== null) {
      vars.set(m[1], m[2].trim());
    }
    const codeEnvRegex = /(?:process\.env\.|import\.meta\.env\.|os\.getenv\(['"]|os\.environ\[['"]|env\.)([A-Z][A-Z0-9_]{2,})/g;
    while ((m = codeEnvRegex.exec(text)) !== null) {
      if (!vars.has(m[1])) vars.set(m[1], '');
    }
    return vars;
  };

  const addedVars = extractEnvVars(addedText);
  const removedVars = extractEnvVars(removedText);

  // Check for renamed env vars (old var removed in code, present in doc; new var added in code)
  const unusedAddedVars = new Set<string>();
  for (const [addedVar] of addedVars) {
    if (!removedVars.has(addedVar) && !docContent.includes(addedVar)) {
      unusedAddedVars.add(addedVar);
    }
  }

  for (const [removedVar] of removedVars) {
    if (addedVars.has(removedVar)) continue;
    const lineIdx = docLines.findIndex((l) => l.includes(removedVar));
    if (lineIdx !== -1 && unusedAddedVars.size > 0) {
      const replacementVar = Array.from(unusedAddedVars)[0];
      unusedAddedVars.delete(replacementVar);
      const originalLine = docLines[lineIdx];
      const updatedLine = originalLine.split(removedVar).join(replacementVar);
      suggestions.push({
        docPath: target.docPath,
        ruleId: target.rule.id,
        severity,
        summary: `Environment variable \`${removedVar}\` renamed to \`${replacementVar}\``,
        reason: `PR diff removes \`${removedVar}\` and introduces \`${replacementVar}\`, while \`${target.docPath}\` still references \`${removedVar}\`.`,
        startLine: lineIdx + 1,
        endLine: lineIdx + 1,
        originalBlock: originalLine,
        suggestedBlock: updatedLine,
        confidence: 0.94,
      });
    }
  }

  // Check for brand-new env vars missing from an env table or list in the doc
  if (unusedAddedVars.size > 0) {
    // Look for a Markdown table row or bullet containing UPPER_SNAKE_CASE vars
    let lastEnvLineIdx = -1;
    let isTable = false;
    for (let i = 0; i < docLines.length; i++) {
      const line = docLines[i];
      if (/^\|\s*`?[A-Z][A-Z0-9_]{2,}`?\s*\|/.test(line)) {
        lastEnvLineIdx = i;
        isTable = true;
      } else if (!isTable && /^[-*]\s+`[A-Z][A-Z0-9_]{2,}`/.test(line)) {
        lastEnvLineIdx = i;
      }
    }

    if (lastEnvLineIdx !== -1) {
      const anchorLine = docLines[lastEnvLineIdx];
      const newRows: string[] = [anchorLine];
      const addedList = Array.from(unusedAddedVars);

      for (const v of addedList) {
        const sampleVal = addedVars.get(v) || 'required';
        if (isTable) {
          const cols = anchorLine.split('|').filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);
          if (cols.length >= 3) {
            newRows.push(`| \`${v}\` | Required (added in PR) | \`${sampleVal || 'set-in-secret'}\` |`);
          } else {
            newRows.push(`| \`${v}\` | Required (added in PR) |`);
          }
        } else {
          newRows.push(`- \`${v}\`: Required (default/example: \`${sampleVal || 'set-in-secret'}\`)`);
        }
      }

      suggestions.push({
        docPath: target.docPath,
        ruleId: target.rule.id,
        severity,
        summary: `Document new environment variable${addedList.length > 1 ? 's' : ''}: ${addedList.map((v) => `\`${v}\``).join(', ')}`,
        reason: `PR introduces ${addedList.map((v) => `\`${v}\``).join(', ')}, which is undocumented in \`${target.docPath}\`.`,
        startLine: lastEnvLineIdx + 1,
        endLine: lastEnvLineIdx + 1,
        originalBlock: anchorLine,
        suggestedBlock: newRows.join('\n'),
        confidence: 0.91,
      });
    }
  }

  // 2. Detect changed HTTP endpoints / routes (e.g. `/api/v1/orders` -> `/api/v2/orders`)
  const routeRegex = /['"`](\/(?:api|v\d+|webhooks|auth|health|admin)[a-zA-Z0-9/_:-]*)['"`]/g;
  const extractRoutes = (text: string): string[] => {
    const out: string[] = [];
    let m: RegExpExecArray | null;
    const re = new RegExp(routeRegex.source, 'g');
    while ((m = re.exec(text)) !== null) {
      if (!out.includes(m[1])) out.push(m[1]);
    }
    return out;
  };

  const removedRoutes = extractRoutes(removedText);
  const addedRoutes = extractRoutes(addedText).filter((r) => !removedRoutes.includes(r));

  for (const oldRoute of removedRoutes) {
    if (addedText.includes(oldRoute)) continue;
    const lineIdx = docLines.findIndex((l) => l.includes(oldRoute));
    if (lineIdx !== -1 && addedRoutes.length > 0) {
      const newRoute = addedRoutes[0];
      const originalLine = docLines[lineIdx];
      const updatedLine = originalLine.split(oldRoute).join(newRoute);
      suggestions.push({
        docPath: target.docPath,
        ruleId: target.rule.id,
        severity: 'high',
        summary: `Endpoint route changed from \`${oldRoute}\` to \`${newRoute}\``,
        reason: `Code diff replaces route \`${oldRoute}\` with \`${newRoute}\`, leaving \`${target.docPath}\` outdated.`,
        startLine: lineIdx + 1,
        endLine: lineIdx + 1,
        originalBlock: originalLine,
        suggestedBlock: updatedLine,
        confidence: 0.95,
      });
    }
  }

  // 3. Detect changed CLI flags or default ports (e.g., `--port 3000` -> `--port 8080`)
  const portMatchRemoved = removedText.match(/(?:PORT|port)\s*[:=]\s*(\d{2,5})/);
  const portMatchAdded = addedText.match(/(?:PORT|port)\s*[:=]\s*(\d{2,5})/);
  if (
    portMatchRemoved &&
    portMatchAdded &&
    portMatchRemoved[1] !== portMatchAdded[1]
  ) {
    const oldPort = portMatchRemoved[1];
    const newPort = portMatchAdded[1];
    const lineIdx = docLines.findIndex((l) => l.includes(oldPort));
    if (lineIdx !== -1) {
      const originalLine = docLines[lineIdx];
      suggestions.push({
        docPath: target.docPath,
        ruleId: target.rule.id,
        severity: 'medium',
        summary: `Default service port changed from \`${oldPort}\` to \`${newPort}\``,
        reason: `PR changes service port from \`${oldPort}\` to \`${newPort}\`, but \`${target.docPath}\` still specifies \`${oldPort}\`.`,
        startLine: lineIdx + 1,
        endLine: lineIdx + 1,
        originalBlock: originalLine,
        suggestedBlock: originalLine.split(oldPort).join(newPort),
        confidence: 0.89,
      });
    }
  }

  return suggestions;
}

interface RawLlmDrift {
  severity?: DriftSeverity;
  summary?: string;
  reason?: string;
  startLine?: number;
  endLine?: number;
  suggestedBlock?: string;
  confidence?: number;
}

function extractJsonObject(raw: string): { drifts?: RawLlmDrift[] } {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1) {
    return { drifts: [] };
  }
  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
}

export async function analyzeTargets(
  targets: Array<{ target: TriggeredTarget; docContent: string }>,
  options: AnalyzerOptions
): Promise<AnalysisOutput> {
  if (targets.length === 0) {
    return {
      provider: options.provider,
      model: options.model || 'none',
      tokensUsed: 0,
      suggestions: [],
    };
  }

  if (options.provider === 'heuristic' || !options.apiKey) {
    const allSuggestions: DriftSuggestion[] = [];
    for (const item of targets) {
      allSuggestions.push(...runHeuristicAnalysis(item.target, item.docContent));
    }
    return {
      provider: 'heuristic',
      model: 'deterministic-ast-regex-v1',
      tokensUsed: 0,
      suggestions: allSuggestions,
    };
  }

  const fetchFn = options.fetchImpl || fetch;
  let totalTokens = 0;
  const allSuggestions: DriftSuggestion[] = [];
  const systemPrompt = buildSystemPrompt();

  const resolvedModel =
    options.model ||
    (options.provider === 'gemini'
      ? 'gemini-2.5-flash'
      : options.provider === 'anthropic'
      ? 'claude-3-5-haiku-latest'
      : 'gpt-4o-mini');

  for (const { target, docContent } of targets) {
    const userPrompt = buildUserPrompt(target, docContent);
    const docLines = docContent.replace(/\r\n/g, '\n').split('\n');
    let rawResponseText = '{"drifts":[]}';

    if (options.provider === 'openai') {
      const baseUrl = (options.apiBaseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
      const resp = await fetchFn(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({
          model: resolvedModel,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      if (!resp.ok) {
        throw new Error(`OpenAI API error (${resp.status}): ${await resp.text()}`);
      }
      const data = (await resp.json()) as any;
      rawResponseText = data.choices?.[0]?.message?.content || '{"drifts":[]}';
      totalTokens += Number(data.usage?.total_tokens || 0);
    } else if (options.provider === 'gemini') {
      const baseUrl = (
        options.apiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta'
      ).replace(/\/$/, '');
      const resp = await fetchFn(
        `${baseUrl}/models/${resolvedModel}:generateContent?key=${encodeURIComponent(options.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: {
              temperature: 0,
              responseMimeType: 'application/json',
            },
          }),
        }
      );
      if (!resp.ok) {
        throw new Error(`Gemini API error (${resp.status}): ${await resp.text()}`);
      }
      const data = (await resp.json()) as any;
      rawResponseText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{"drifts":[]}';
      totalTokens += Number(data.usageMetadata?.totalTokenCount || 0);
    } else if (options.provider === 'anthropic') {
      const baseUrl = (options.apiBaseUrl || 'https://api.anthropic.com/v1').replace(/\/$/, '');
      const resp = await fetchFn(`${baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': options.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: resolvedModel,
          max_tokens: 2048,
          temperature: 0,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        }),
      });
      if (!resp.ok) {
        throw new Error(`Anthropic API error (${resp.status}): ${await resp.text()}`);
      }
      const data = (await resp.json()) as any;
      rawResponseText = data.content?.[0]?.text || '{"drifts":[]}';
      totalTokens +=
        Number(data.usage?.input_tokens || 0) + Number(data.usage?.output_tokens || 0);
    }

    const parsed = extractJsonObject(rawResponseText);
    for (const d of parsed.drifts || []) {
      if (!d.suggestedBlock || !d.startLine) continue;
      const start = Math.max(1, Math.min(docLines.length, Number(d.startLine)));
      const end = Math.max(start, Math.min(docLines.length, Number(d.endLine || d.startLine)));
      const originalBlock = docLines.slice(start - 1, end).join('\n');
      if (originalBlock.trim() === d.suggestedBlock.trim()) continue;

      allSuggestions.push({
        docPath: target.docPath,
        ruleId: target.rule.id,
        severity: d.severity || target.rule.severity || 'medium',
        summary: d.summary || `Documentation drift in ${target.docPath}`,
        reason: d.reason || 'Code diff alters documented behavior.',
        startLine: start,
        endLine: end,
        originalBlock,
        suggestedBlock: d.suggestedBlock,
        confidence: typeof d.confidence === 'number' ? d.confidence : 0.9,
      });
    }
  }

  return {
    provider: options.provider,
    model: resolvedModel,
    tokensUsed: totalTokens,
    suggestions: allSuggestions,
  };
}
