import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  analyzeTargets,
  buildGitHubReviewPayload,
  COMMENT_MARKER,
  evaluateDeterministicFilter,
  formatMarkdownReport,
  parseDriftMap,
  parseUnifiedDiff,
  postGitHubPrFeedback,
} from '../src/index';

const ROOT_DIR = resolve(import.meta.dir, '..');

const SAMPLE_DRIFTMAP = `
version: 1
silent_when_clean: true
fail_on_drift: false

ignore:
  - "**/*.test.ts"
  - "dist/**"

rules:
  - id: env-contract
    watch:
      - ".env.example"
      - "src/config/**"
    docs:
      - "README.md"
      - "docs/sops/01-production-deploy.md"
    focus: "Environment variables and ports"
    severity: high

  - id: api-routes
    watch:
      - "src/api/**"
    docs:
      - "docs/sops/06-api-changelog-deprecation.md"
    focus: "HTTP routes and methods"
    severity: high
`;

describe('Docs & SOP Drift Detector — Blueprint Acceptance Suite', () => {
  test('1. Parses .driftmap.yml and validates all 5 Pack €29 stack driftmaps + 16 SOPs', () => {
    const cfg = parseDriftMap(SAMPLE_DRIFTMAP);
    expect(cfg.version).toBe(1);
    expect(cfg.ignore).toEqual(['**/*.test.ts', 'dist/**']);
    expect(cfg.rules.length).toBe(2);
    expect(cfg.rules[0].watch).toEqual(['.env.example', 'src/config/**']);
    expect(cfg.rules[0].docs).toEqual(['README.md', 'docs/sops/01-production-deploy.md']);

    const driftmapsDir = join(ROOT_DIR, 'pack-29', 'driftmaps');
    if (existsSync(driftmapsDir)) {
      const driftmapFiles = readdirSync(driftmapsDir).filter((f) => f.endsWith('.yml'));
      expect(driftmapFiles.length).toBe(5);
      for (const file of driftmapFiles) {
        const parsed = parseDriftMap(readFileSync(join(driftmapsDir, file), 'utf8'));
        expect(parsed.rules.length).toBeGreaterThanOrEqual(2);
      }

      const sopsDir = join(ROOT_DIR, 'pack-29', 'sops');
      const sopFiles = readdirSync(sopsDir).filter((f) => f.endsWith('.md'));
      expect(sopFiles.length).toBe(16);
    }
  });

  test('2. Scenario A (PR without drift / unmapped CSS & test files) exits with 0 tokens and 0 LLM calls', async () => {
    const cfg = parseDriftMap(SAMPLE_DRIFTMAP);
    const cleanPrDiff = [
      'diff --git a/src/ui/Button.css b/src/ui/Button.css',
      'index 1111111..2222222 100644',
      '--- a/src/ui/Button.css',
      '+++ b/src/ui/Button.css',
      '@@ -1,3 +1,3 @@',
      '-.btn { padding: 8px; }',
      '+.btn { padding: 12px; }',
      'diff --git a/src/api/orders.test.ts b/src/api/orders.test.ts',
      'index 3333333..4444444 100644',
      '--- a/src/api/orders.test.ts',
      '+++ b/src/api/orders.test.ts',
      '@@ -1,2 +1,3 @@',
      ' // ignored test file inside watched folder',
      '+expect(true).toBe(true);',
    ].join('\n');

    const diffs = parseUnifiedDiff(cleanPrDiff);
    const filter = evaluateDeterministicFilter(cfg, diffs);

    expect(filter.impacted).toBe(false);
    expect(filter.triggeredTargets.length).toBe(0);

    let llmCalled = false;
    const analysis = await analyzeTargets([], {
      provider: 'openai',
      apiKey: 'sk-test-never-called',
      fetchImpl: async () => {
        llmCalled = true;
        throw new Error('LLM must NEVER be called when deterministic filter passes cleanly');
      },
    });

    expect(llmCalled).toBe(false);
    expect(analysis.tokensUsed).toBe(0);

    const report = formatMarkdownReport(filter, analysis);
    expect(report).toContain('Clean (0 tokens)');
  });

  test('3. Scenario B (PR adds/renames ENV variable) generates exact 1-click GitHub suggestion block', async () => {
    const cfg = parseDriftMap(SAMPLE_DRIFTMAP);
    const envDiff = [
      'diff --git a/.env.example b/.env.example',
      'index aaaaaaa..bbbbbbb 100644',
      '--- a/.env.example',
      '+++ b/.env.example',
      '@@ -1,3 +1,4 @@',
      ' NODE_ENV=production',
      '-API_SECRET_KEY=changeme',
      '+INTERNAL_SIGNING_KEY=changeme',
      '+RESEND_WEBHOOK_SECRET=whsec_xxx',
    ].join('\n');

    const sopDoc = [
      '# SOP-01: Production Deploy',
      '',
      '## Required Production Environment Variables',
      '| Variable | Purpose | Default / Example |',
      '| :--- | :--- | :--- |',
      '| `NODE_ENV` | Runtime mode | `production` |',
      '| `API_SECRET_KEY` | Internal signing secret | `set-in-secret` |',
    ].join('\n');

    const diffs = parseUnifiedDiff(envDiff);
    const filter = evaluateDeterministicFilter(cfg, diffs);
    expect(filter.impacted).toBe(true);

    const sopTarget = filter.triggeredTargets.find(
      (t) => t.docPath === 'docs/sops/01-production-deploy.md'
    )!;
    expect(sopTarget).toBeDefined();

    const analysis = await analyzeTargets(
      [{ target: sopTarget, docContent: sopDoc }],
      { provider: 'heuristic' }
    );

    expect(analysis.tokensUsed).toBe(0);
    expect(analysis.suggestions.length).toBe(2);

    // 1) Renamed API_SECRET_KEY -> INTERNAL_SIGNING_KEY on line 7
    const renameFix = analysis.suggestions.find((s) =>
      s.suggestedBlock.includes('INTERNAL_SIGNING_KEY')
    )!;
    expect(renameFix).toBeDefined();
    expect(renameFix.startLine).toBe(7);
    expect(renameFix.suggestedBlock).toContain('| `INTERNAL_SIGNING_KEY` | Internal signing secret | `set-in-secret` |');

    // 2) Newly added RESEND_WEBHOOK_SECRET appended to table
    const addedFix = analysis.suggestions.find((s) =>
      s.suggestedBlock.includes('RESEND_WEBHOOK_SECRET')
    )!;
    expect(addedFix).toBeDefined();
    expect(addedFix.suggestedBlock).toContain('`RESEND_WEBHOOK_SECRET`');

    const report = formatMarkdownReport(filter, analysis);
    expect(report).toContain('```suggestion');
    expect(report).toContain('INTERNAL_SIGNING_KEY');
    expect(report).toContain('RESEND_WEBHOOK_SECRET');
  });

  test('4. Scenario C (PR changes API endpoint /api/v1/orders -> /api/v2/orders) works in Heuristic + BYOK OpenAI/Gemini mocks + GitHub Review API', async () => {
    const cfg = parseDriftMap(SAMPLE_DRIFTMAP);
    const routeDiff = [
      'diff --git a/src/api/orders.ts b/src/api/orders.ts',
      'index 1234567..89abcde 100644',
      '--- a/src/api/orders.ts',
      '+++ b/src/api/orders.ts',
      '@@ -10,4 +10,4 @@',
      '-app.post("/api/v1/orders", createOrderHandler);',
      '+app.post("/api/v2/orders", createOrderV2Handler);',
      'diff --git a/docs/sops/06-api-changelog-deprecation.md b/docs/sops/06-api-changelog-deprecation.md',
      'index 1112223..4445556 100644',
      '--- a/docs/sops/06-api-changelog-deprecation.md',
      '+++ b/docs/sops/06-api-changelog-deprecation.md',
      '@@ -1,2 +1,2 @@',
      '-# SOP-06: API Contract',
      '+# SOP-06: API Contract (Draft edit in PR)',
    ].join('\n');

    const apiSopDoc = [
      '# SOP-06: API Contract (Draft edit in PR)',
      '',
      '| Method | Route | Auth |',
      '| :--- | :--- | :--- |',
      '| `POST` | `/api/v1/orders` | `Bearer <token>` |',
    ].join('\n');

    const diffs = parseUnifiedDiff(routeDiff);
    const filter = evaluateDeterministicFilter(cfg, diffs);
    expect(filter.impacted).toBe(true);
    expect(filter.triggeredTargets.length).toBe(1);

    // 4a. Heuristic check
    const heuristicOut = await analyzeTargets(
      [{ target: filter.triggeredTargets[0], docContent: apiSopDoc }],
      { provider: 'heuristic' }
    );
    expect(heuristicOut.suggestions.length).toBe(1);
    expect(heuristicOut.suggestions[0].startLine).toBe(5);
    expect(heuristicOut.suggestions[0].suggestedBlock).toBe(
      '| `POST` | `/api/v2/orders` | `Bearer <token>` |'
    );

    // 4b. BYOK OpenAI LLM JSON contract mock
    const openaiOut = await analyzeTargets(
      [{ target: filter.triggeredTargets[0], docContent: apiSopDoc }],
      {
        provider: 'openai',
        apiKey: 'sk-mock-byok',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              usage: { total_tokens: 412 },
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      drifts: [
                        {
                          severity: 'high',
                          summary: 'Orders endpoint upgraded from /api/v1/orders to /api/v2/orders',
                          reason: 'src/api/orders.ts replaces POST /api/v1/orders with /api/v2/orders.',
                          startLine: 5,
                          endLine: 5,
                          suggestedBlock: '| `POST` | `/api/v2/orders` | `Bearer <token>` |',
                          confidence: 0.98,
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200 }
          )) as any,
      }
    );

    expect(openaiOut.tokensUsed).toBe(412);
    expect(openaiOut.suggestions.length).toBe(1);

    // 4c. Inline GitHub PR Review payload + upsert comment verification
    const changedSet = new Set(diffs.map((d) => d.path));
    const reviewPayload = buildGitHubReviewPayload(filter, openaiOut, changedSet);
    expect(reviewPayload.comments.length).toBe(1);
    expect(reviewPayload.comments[0].path).toBe('docs/sops/06-api-changelog-deprecation.md');
    expect(reviewPayload.comments[0].line).toBe(5);
    expect(reviewPayload.comments[0].body).toContain('```suggestion\n| `POST` | `/api/v2/orders` | `Bearer <token>` |\n```');

    let calledEndpoint = '';
    const postRes = await postGitHubPrFeedback({
      repoFullName: 'acme/api',
      prNumber: 42,
      githubToken: 'ghs_mock',
      mode: 'review',
      reviewPayload,
      fetchImpl: (async (url: string | URL) => {
        calledEndpoint = String(url);
        return new Response(
          JSON.stringify({ html_url: 'https://github.com/acme/api/pull/42#pullrequestreview-1' }),
          { status: 200 }
        );
      }) as any,
    });

    expect(postRes.posted).toBe(true);
    expect(calledEndpoint).toBe('https://api.github.com/repos/acme/api/pulls/42/reviews');
    expect(reviewPayload.body).toContain(COMMENT_MARKER);
  });

  test('5. Full E2E CLI execution on compiled dist/index.mjs in an isolated simulated PR workspace', () => {
    const tempRepo = mkdtempSync(join(tmpdir(), 'drift-e2e-'));
    try {
      mkdirSync(join(tempRepo, 'docs', 'sops'), { recursive: true });
      writeFileSync(join(tempRepo, '.driftmap.yml'), SAMPLE_DRIFTMAP, 'utf8');
      writeFileSync(
        join(tempRepo, 'README.md'),
        '# Demo Service\n\nDefault port: `3000`\n',
        'utf8'
      );
      writeFileSync(
        join(tempRepo, 'docs', 'sops', '01-production-deploy.md'),
        [
          '# SOP-01: Deploy',
          '| Variable | Purpose | Default |',
          '| :--- | :--- | :--- |',
          '| `PORT` | HTTP Port | `3000` |',
        ].join('\n'),
        'utf8'
      );
      writeFileSync(
        join(tempRepo, 'docs', 'sops', '06-api-changelog-deprecation.md'),
        [
          '# SOP-06: API',
          '| Method | Route |',
          '| :--- | :--- |',
          '| `POST` | `/api/v1/checkout` |',
        ].join('\n'),
        'utf8'
      );

      const simulatedPrDiff = [
        'diff --git a/src/config/server.ts b/src/config/server.ts',
        'index 1111111..2222222 100644',
        '--- a/src/config/server.ts',
        '+++ b/src/config/server.ts',
        '@@ -1,2 +1,3 @@',
        '-export const PORT = 3000;',
        '+export const PORT = 8080;',
        '+export const STRIPE_SIGNING_SECRET = process.env.STRIPE_SIGNING_SECRET;',
        'diff --git a/src/api/checkout.ts b/src/api/checkout.ts',
        'index 3333333..4444444 100644',
        '--- a/src/api/checkout.ts',
        '+++ b/src/api/checkout.ts',
        '@@ -4,1 +4,1 @@',
        '-router.post("/api/v1/checkout", handler);',
        '+router.post("/api/v2/checkout", handler);',
      ].join('\n');

      writeFileSync(join(tempRepo, 'pr.diff'), simulatedPrDiff, 'utf8');
      const ghOutputPath = join(tempRepo, 'gh_output.txt');
      writeFileSync(ghOutputPath, '', 'utf8');

      const bundlePath = join(ROOT_DIR, 'dist', 'index.mjs');
      const stdout = execFileSync(
        process.execPath,
        [
          bundlePath,
          '--workspace',
          tempRepo,
          '--config',
          '.driftmap.yml',
          '--diff',
          'pr.diff',
          '--provider',
          'heuristic',
          '--json',
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, GITHUB_OUTPUT: ghOutputPath },
        }
      );

      const parsed = JSON.parse(stdout);
      expect(parsed.filter.impacted).toBe(true);
      expect(parsed.analysis.suggestions.length).toBeGreaterThanOrEqual(3);
      expect(parsed.markdown).toContain('/api/v2/checkout');
      expect(parsed.markdown).toContain('STRIPE_SIGNING_SECRET');
      expect(parsed.markdown).toContain('8080');

      const ghOut = readFileSync(ghOutputPath, 'utf8');
      expect(ghOut).toContain('impacted_rules<<');
      expect(ghOut).toContain('drift_count<<');
      expect(ghOut).toContain('tokens_used<<');
    } finally {
      rmSync(tempRepo, { recursive: true, force: true });
    }
  });
});
