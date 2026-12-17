# Docs & SOP Drift Detector (BYOK · 0 € Infra)

**Keep `README.md`, `RUNBOOK.md`, and operational `SOPs/` in sync with Pull Requests — automatically, with 1-click GitHub `suggestion` blocks and zero recurring SaaS fees.**

Unlike screen-recording tools (Tango, Scribe), **Docs & SOP Drift Detector** lives directly inside Git Pull Requests:
1. **Deterministic 0-token gate:** reads `.driftmap.yml` to map code paths (`src/api/**`, `.env.example`, `wrangler.toml`) to Markdown SOPs and Runbooks. If a PR touches unrelated files, it finishes in `<50ms` spending **0 LLM tokens**.
2. **BYOK + Offline Heuristic Engine:** supports **OpenAI** (`gpt-4o-mini`), **Google Gemini** (`gemini-2.5-flash`), **Anthropic** (`claude-3-5-haiku-latest`), OpenAI-compatible proxies (Groq / OpenRouter), plus a built-in **`heuristic` mode** (0 API keys, offline deterministic env/route/port drift detection).
3. **1-Click GitHub Suggestions:** outputs exact line-level `suggestion` blocks so engineers can commit the documentation fix directly from the PR tab.

---

## Quick Start (2 Minutes)

### 1. Add `.driftmap.yml` to your repository root

```yaml
version: 1
silent_when_clean: true
fail_on_drift: false

ignore:
  - "**/*.test.ts"
  - "dist/**"

rules:
  - id: env-contract
    watch: [".env.example", "src/config/**"]
    docs: ["README.md", "docs/sops/01-production-deploy.md"]
    focus: "Environment variables, default ports, and required secrets"
    severity: high

  - id: api-endpoints
    watch: ["src/api/**", "src/routes/**"]
    docs: ["docs/sops/06-api-changelog-deprecation.md", "README.md"]
    focus: "HTTP routes, auth headers, and status codes"
    severity: high
```

### 2. Add `.github/workflows/docs-drift.yml`

```yaml
name: Docs & SOP Drift Detector

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  drift-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Detect SOP & Docs Drift
        uses: lordfinazapdos-create/docs-drift-detector@main
        with:
          provider: openai # openai | gemini | anthropic | heuristic
          api_key: ${{ secrets.OPENAI_API_KEY }}
          github_token: ${{ secrets.GITHUB_TOKEN }}
```

> **Zero-Key Offline Mode:** omit `api_key` and set `provider: heuristic` to detect environment variable renames/additions, port changes, and HTTP route drift with **0 external network calls**.

---

## Action Inputs & Outputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `config_path` | `.driftmap.yml` | Path to the `.driftmap.yml` mapping file |
| `provider` | `openai` | `openai`, `gemini`, `anthropic`, or `heuristic` (offline 0-token engine) |
| `model` | *(provider default)* | Optional override (`gpt-4o-mini`, `gemini-2.5-flash`, `claude-3-5-haiku-latest`) |
| `api_key` | `""` | BYOK API key (only invoked when `.driftmap.yml` detects impacted docs) |
| `api_base_url` | `""` | Optional OpenAI-compatible endpoint (OpenRouter, Groq, local gateway) |
| `post_mode` | `review` | `review` (inline 1-click suggestion + summary), `comment`, or `stdout` |
| `fail_on_drift` | `false` | Exit with code `1` when actionable drift is found |

**Outputs:** `impacted_rules`, `drift_count`, `tokens_used`, `report_markdown`.

---

## Local CLI Usage

```bash
# Run against a git diff file in deterministic 0-token heuristic mode
node dist/index.mjs --config .driftmap.yml --diff pr.diff --provider heuristic

# Run against local git branch changes using Gemini Flash BYOK
GEMINI_API_KEY=... node dist/index.mjs --config .driftmap.yml --git-range main...HEAD --provider gemini
```

---

## Architecture

```mermaid
flowchart LR
    PR["GitHub PR (.diff)"] --> FILTER["Deterministic .driftmap.yml Gate"]
    FILTER -->|"No watched paths"| CLEAN["Exit 0 (0 tokens)"]
    FILTER -->|"Impacted SOPs"| ENGINE["BYOK LLM or Heuristic Engine"]
    ENGINE --> REVIEW["PR Comment / 1-Click GitHub Suggestion"]
```

---

## SOP & Runbook Templates

Need ready-to-use Markdown SOPs and stack mappings instead of starting from scratch? This open-core engine pairs with the **Engineering SOP & Drift-Proof Runbook Pack (€29)** — 16 production-ready SOP/Runbook templates and pre-tuned `.driftmap.yml` configs for Next.js/Node, Python/FastAPI, Cloudflare Workers, Supabase, and n8n/Docker.

## License

[MIT](LICENSE)
