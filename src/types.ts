export type DriftSeverity = 'high' | 'medium' | 'low';

export interface DriftRule {
  id: string;
  watch: string[];
  docs: string[];
  focus?: string;
  severity?: DriftSeverity;
}

export interface DriftMapConfig {
  version: number;
  ignore?: string[];
  silent_when_clean?: boolean;
  fail_on_drift?: boolean;
  rules: DriftRule[];
}

export interface FileDiff {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  patch: string;
  addedLines: string[];
  removedLines: string[];
}

export interface TriggeredTarget {
  rule: DriftRule;
  matchedCodeFiles: FileDiff[];
  docPath: string;
  docUpdatedInPr: boolean;
}

export interface FilterResult {
  impacted: boolean;
  changedFilesCount: number;
  triggeredTargets: TriggeredTarget[];
  skippedDocsAlreadyUpdated: string[];
}

export interface DriftSuggestion {
  docPath: string;
  ruleId: string;
  severity: DriftSeverity;
  summary: string;
  reason: string;
  startLine: number;
  endLine: number;
  originalBlock: string;
  suggestedBlock: string;
  confidence: number;
}

export interface AnalysisOutput {
  provider: string;
  model: string;
  tokensUsed: number;
  suggestions: DriftSuggestion[];
}
