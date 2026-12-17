#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDriftMap } from './driftmap';
import { evaluateDeterministicFilter, normalizePath, parseUnifiedDiff } from './filter';
import { analyzeTargets } from './analyzer';
import { buildGitHubReviewPayload, formatMarkdownReport, postGitHubPrFeedback } from './reporter';

interface CliOptions {
  configPath: string;
  diffFile?: string;
  gitRange?: string;
  workspaceDir: string;
  provider: 'openai' | 'gemini' | 'anthropic' | 'heuristic';
  model?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  githubToken?: string;
  postMode: 'review' | 'comment' | 'stdout';
  failOnDrift: boolean;
  jsonOut: boolean;
}

function getActionInput(name: string, fallback = ''): string {
  const envKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  return process.env[envKey]?.trim() || fallback;
}

function writeActionOutput(key: string, value: string): void {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const delimiter = `EOF_${Math.random().toString(36).slice(2, 10)}`;
  appendFileSync(outPath, `${key}<<${delimiter}\n${value}\n${delimiter}\n`, 'utf8');
}

export function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    configPath: getActionInput('config_path', '.driftmap.yml'),
    workspaceDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    provider: (getActionInput('provider', process.env.DRIFT_PROVIDER || 'openai') as any) || 'openai',
    model: getActionInput('model', process.env.DRIFT_MODEL || '') || undefined,
    apiKey:
      getActionInput('api_key') ||
      process.env.OPENAI_API_KEY ||
      process.env.GEMINI_API_KEY ||
      process.env.ANTHROPIC_API_KEY ||
      undefined,
    apiBaseUrl: getActionInput('api_base_url', process.env.DRIFT_API_BASE_URL || '') || undefined,
    githubToken: getActionInput('github_token', process.env.GITHUB_TOKEN || '') || undefined,
    postMode: (getActionInput('post_mode', 'stdout') as any) || 'stdout',
    failOnDrift: getActionInput('fail_on_drift', 'false') === 'true',
    jsonOut: false,
  };

  // Default to GitHub review mode when running inside a GitHub Actions PR event
  if (process.env.GITHUB_ACTIONS === 'true' && !process.env.INPUT_POST_MODE) {
    opts.postMode = 'review';
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' && argv[i + 1]) opts.configPath = argv[++i];
    else if (arg === '--diff' && argv[i + 1]) opts.diffFile = argv[++i];
    else if (arg === '--git-range' && argv[i + 1]) opts.gitRange = argv[++i];
    else if (arg === '--workspace' && argv[i + 1]) opts.workspaceDir = argv[++i];
    else if (arg === '--provider' && argv[i + 1]) opts.provider = argv[++i] as any;
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (arg === '--post-mode' && argv[i + 1]) opts.postMode = argv[++i] as any;
    else if (arg === '--fail-on-drift') opts.failOnDrift = true;
    else if (arg === '--json') opts.jsonOut = true;
  }

  return opts;
}

async function loadRawDiff(opts: CliOptions): Promise<{ rawDiff: string; prNumber?: number; repoFullName?: string }> {
  if (opts.diffFile) {
    const full = resolve(opts.workspaceDir, opts.diffFile);
    return { rawDiff: readFileSync(full, 'utf8') };
  }

  if (process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const prNumber = event.pull_request?.number || event.issue?.number;
    const repoFullName = process.env.GITHUB_REPOSITORY || event.repository?.full_name;

    if (prNumber && repoFullName && opts.githubToken) {
      const resp = await fetch(`https://api.github.com/repos/${repoFullName}/pulls/${prNumber}`, {
        headers: {
          Accept: 'application/vnd.github.v3.diff',
          Authorization: `Bearer ${opts.githubToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      if (resp.ok) {
        return { rawDiff: await resp.text(), prNumber, repoFullName };
      }
    }

    const baseSha = event.pull_request?.base?.sha;
    const headSha = event.pull_request?.head?.sha;
    if (baseSha && headSha) {
      const diff = execSync(`git diff ${baseSha}...${headSha}`, {
        cwd: opts.workspaceDir,
        encoding: 'utf8',
      });
      return { rawDiff: diff, prNumber, repoFullName };
    }
  }

  const range = opts.gitRange || 'HEAD~1...HEAD';
  const diff = execSync(`git diff ${range}`, {
    cwd: opts.workspaceDir,
    encoding: 'utf8',
  });
  return { rawDiff: diff };
}

export async function runCli(argv = process.argv.slice(2)): Promise<number> {
  const opts = parseCliArgs(argv);
  const configFull = resolve(opts.workspaceDir, opts.configPath);
  if (!existsSync(configFull)) {
    throw new Error(`Config file not found: ${configFull}`);
  }

  const config = parseDriftMap(readFileSync(configFull, 'utf8'));
  const { rawDiff, prNumber, repoFullName } = await loadRawDiff(opts);
  const fileDiffs = parseUnifiedDiff(rawDiff);
  const filterResult = evaluateDeterministicFilter(config, fileDiffs);

  // Fast exit: 0 tokens when deterministic filter finds zero impacted SOPs/docs
  if (!filterResult.impacted) {
    const cleanAnalysis = {
      provider: 'deterministic-filter',
      model: '0-token-gate',
      tokensUsed: 0,
      suggestions: [],
    };
    const markdown = formatMarkdownReport(filterResult, cleanAnalysis);
    writeActionOutput('impacted_rules', '0');
    writeActionOutput('drift_count', '0');
    writeActionOutput('tokens_used', '0');
    writeActionOutput('report_markdown', markdown);

    if (opts.jsonOut) {
      console.log(JSON.stringify({ filter: filterResult, analysis: cleanAnalysis }, null, 2));
    } else {
      console.log(markdown);
    }
    return 0;
  }

  // Deduplicate doc reads per triggered rule+doc target
  const targetPayloads: Array<{ target: (typeof filterResult.triggeredTargets)[number]; docContent: string }> = [];
  for (const target of filterResult.triggeredTargets) {
    const fullDocPath = resolve(opts.workspaceDir, target.docPath);
    if (!existsSync(fullDocPath)) continue;
    targetPayloads.push({
      target,
      docContent: readFileSync(fullDocPath, 'utf8'),
    });
  }

  const analysis = await analyzeTargets(targetPayloads, {
    provider: opts.provider,
    model: opts.model,
    apiKey: opts.apiKey,
    apiBaseUrl: opts.apiBaseUrl,
  });

  const markdown = formatMarkdownReport(filterResult, analysis);
  writeActionOutput('impacted_rules', String(filterResult.triggeredTargets.length));
  writeActionOutput('drift_count', String(analysis.suggestions.length));
  writeActionOutput('tokens_used', String(analysis.tokensUsed));
  writeActionOutput('report_markdown', markdown);

  if (
    opts.postMode !== 'stdout' &&
    prNumber &&
    repoFullName &&
    opts.githubToken &&
    (!config.silent_when_clean || analysis.suggestions.length > 0)
  ) {
    const changedSet = new Set(fileDiffs.map((f) => normalizePath(f.path)));
    const reviewPayload = buildGitHubReviewPayload(filterResult, analysis, changedSet);
    await postGitHubPrFeedback({
      repoFullName,
      prNumber,
      githubToken: opts.githubToken,
      mode: opts.postMode,
      reviewPayload,
    });
  }

  if (opts.jsonOut) {
    console.log(JSON.stringify({ filter: filterResult, analysis, markdown }, null, 2));
  } else {
    console.log(markdown);
  }

  const shouldFail = opts.failOnDrift || Boolean(config.fail_on_drift);
  if (shouldFail && analysis.suggestions.length > 0) {
    return 1;
  }
  return 0;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runCli().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`[docs-drift-detector] Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  );
}
