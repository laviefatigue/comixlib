/**
 * admin-settings.mjs
 *
 * Local-first, zero-dependency Admin Settings, Provider Vault, Budget Guardrails,
 * and Trace/Token Ledger for ComixLibrary Studio.
 *
 * Open-Source Safety Guarantees:
 *  - All settings, local secrets, and traces live in <libraryDir>/comix_admin.db
 *    (SQLite WAL, gitignored via *.db).
 *  - API keys are NEVER returned in plaintext over HTTP and NEVER written to
 *    sanitized config exports or trace logs.
 *  - Default execution mode is `local_only` (zero outbound network calls, $0 spend).
 *  - Environment variables (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY,
 *    OPENROUTER_API_KEY, OLLAMA_BASE_URL, etc.) work out-of-the-box without
 *    persisting secrets on disk.
 */

import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const EXECUTION_MODES = ['local_only', 'local_models_only', 'hybrid_guarded'];

export const PROVIDER_CATALOG = [
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    group: 'local',
    auth_mode: 'none',
    local_only: true,
    default_base_url: 'http://127.0.0.1:11434',
    default_model: 'qwen2.5vl:7b',
    suggested_models: ['qwen2.5vl:7b', 'llama3.2-vision:11b', 'gemma3:12b', 'minicpm-v:8b'],
    env_url_key: 'OLLAMA_BASE_URL',
    env_secret_key: null,
    supports_vision: true,
    description: 'Run vision & text models 100% locally on your own GPU/CPU with zero API spend.',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio / Local OpenAI',
    group: 'local',
    auth_mode: 'optional_api_key',
    local_only: true,
    default_base_url: 'http://127.0.0.1:1234/v1',
    default_model: 'qwen2.5-vl-7b-instruct',
    suggested_models: ['qwen2.5-vl-7b-instruct', 'llama-3.2-11b-vision-instruct', 'gemma-3-12b-it'],
    env_url_key: 'LMSTUDIO_BASE_URL',
    env_secret_key: 'LMSTUDIO_API_KEY',
    supports_vision: true,
    description: 'Connect to LM Studio, llama.cpp server, or vLLM running locally on OpenAI-compatible HTTP.',
  },
  {
    id: 'openai',
    name: 'OpenAI API',
    group: 'api',
    auth_mode: 'api_key',
    local_only: false,
    default_base_url: 'https://api.openai.com/v1',
    default_model: 'gpt-4.1-mini',
    suggested_models: ['gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o-mini', 'gpt-4.1'],
    env_url_key: 'OPENAI_BASE_URL',
    env_secret_key: 'OPENAI_API_KEY',
    supports_vision: true,
    description: 'Pay-as-you-go OpenAI vision & reasoning models protected by hard token/USD caps.',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude API',
    group: 'api',
    auth_mode: 'api_key',
    local_only: false,
    default_base_url: 'https://api.anthropic.com/v1',
    default_model: 'claude-sonnet-4-20250514',
    suggested_models: ['claude-sonnet-4-20250514', 'claude-3-5-haiku-latest', 'claude-opus-4-20250514'],
    env_url_key: 'ANTHROPIC_BASE_URL',
    env_secret_key: 'ANTHROPIC_API_KEY',
    supports_vision: true,
    description: 'Anthropic Messages API for high-accuracy comic scene analysis & dialogue cleanup.',
  },
  {
    id: 'gemini',
    name: 'Google Gemini API',
    group: 'api',
    auth_mode: 'api_key',
    local_only: false,
    default_base_url: 'https://generativelanguage.googleapis.com/v1beta',
    default_model: 'gemini-2.5-flash',
    suggested_models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'],
    env_url_key: 'GEMINI_BASE_URL',
    env_secret_key: 'GEMINI_API_KEY',
    supports_vision: true,
    description: 'Fast, low-cost multimodal vision models via Google AI Studio API key.',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter API',
    group: 'api',
    auth_mode: 'api_key',
    local_only: false,
    default_base_url: 'https://openrouter.ai/api/v1',
    default_model: 'google/gemini-2.5-flash',
    suggested_models: ['google/gemini-2.5-flash', 'openai/gpt-4.1-mini', 'anthropic/claude-sonnet-4'],
    env_url_key: 'OPENROUTER_BASE_URL',
    env_secret_key: 'OPENROUTER_API_KEY',
    supports_vision: true,
    description: 'Single API key routing across hundreds of open-weight and frontier models.',
  },
  {
    id: 'custom_openai',
    name: 'Custom OpenAI-Compatible',
    group: 'api',
    auth_mode: 'optional_api_key',
    local_only: false,
    default_base_url: 'http://127.0.0.1:8000/v1',
    default_model: 'default',
    suggested_models: [],
    env_url_key: 'CUSTOM_LLM_BASE_URL',
    env_secret_key: 'CUSTOM_LLM_API_KEY',
    supports_vision: true,
    description: 'Bring any self-hosted proxy, LiteLLM gateway, or OpenAI-compatible provider.',
  },
  {
    id: 'cli_subscription',
    name: 'Subscription CLI Bridge',
    group: 'subscription',
    auth_mode: 'subscription_cli',
    local_only: false,
    default_base_url: '',
    default_model: 'claude',
    suggested_models: ['claude', 'codex', 'gemini'],
    env_url_key: null,
    env_secret_key: null,
    supports_vision: false,
    description: 'Route opt-in agent tasks through your logged-in Claude / Codex / Gemini subscription CLI instead of separate API billing.',
  },
];

export const PROVIDER_BY_ID = Object.fromEntries(PROVIDER_CATALOG.map((p) => [p.id, p]));

export const AGENT_TASKS = [
  {
    id: 'scene_scan',
    label: 'Scene & Object Scan (Vision)',
    default_enabled: false,
    est_input_tokens: 1400,
    est_output_tokens: 380,
    description: 'Generates structured objective scene cards & visible prop inventories for flagged or split panels.',
  },
  {
    id: 'ocr_assist',
    label: 'Dialogue OCR Cleanup & Speaker Assist',
    default_enabled: false,
    est_input_tokens: 900,
    est_output_tokens: 240,
    description: 'Cleans noisy speech-bubble OCR text and suggests speaker attributions on suspect panels.',
  },
  {
    id: 'wiki_enrich',
    label: 'Wiki & Narrative Summary Assist',
    default_enabled: false,
    est_input_tokens: 2200,
    est_output_tokens: 600,
    description: 'Drafts cross-chapter character & event synopses when you explicitly request narrative enrichment.',
  },
];

export const ALWAYS_LOCAL_ENGINES = [
  { id: 'slicing', label: 'Ribbon Slicing & Manual Split', engine: 'Local Python CV (slice_ops.py)', cost: '$0 Local' },
  { id: 'wm_scrub', label: 'Watermark Detection & Scrub', engine: 'Local OpenCV/PIL Inpaint', cost: '$0 Local' },
  { id: 'gutter_qa', label: 'Geometry & Gutter Checks', engine: 'Local Node + Python Gate', cost: '$0 Local' },
  { id: 'sqlite_ledger', label: 'SQLite Event & Save Ledger', engine: 'Built-in node:sqlite (WAL)', cost: '$0 Local' },
  { id: 'wiki_compile', label: 'Dialogue Wiki & Scene Atlas Build', engine: 'Local Deterministic Compilers', cost: '$0 Local' },
];

// Approximate USD per 1M tokens [input, output] for transparent cost guardrails
export const MODEL_PRICING_PER_1M = {
  'gpt-4.1-mini': [0.40, 1.60],
  'gpt-4.1-nano': [0.10, 0.40],
  'gpt-4.1': [2.00, 8.00],
  'gpt-4o-mini': [0.15, 0.60],
  'gpt-4o': [2.50, 10.00],
  'claude-sonnet-4-20250514': [3.00, 15.00],
  'claude-sonnet-4': [3.00, 15.00],
  'claude-3-5-haiku-latest': [0.80, 4.00],
  'claude-opus-4-20250514': [15.00, 75.00],
  'gemini-2.5-flash': [0.15, 0.60],
  'gemini-2.5-flash-lite': [0.075, 0.30],
  'gemini-2.5-pro': [1.25, 10.00],
};

export function estimateCostUsd(providerId, model, inputTokens = 0, outputTokens = 0) {
  const meta = PROVIDER_BY_ID[providerId];
  if (!meta || meta.local_only || meta.auth_mode === 'subscription_cli') return 0;
  const cleanModel = String(model || '').trim().toLowerCase().replace(/^[^/]+\//, '');
  let rates = null;
  for (const [k, v] of Object.entries(MODEL_PRICING_PER_1M)) {
    if (cleanModel === k || cleanModel.startsWith(k)) {
      rates = v;
      break;
    }
  }
  if (!rates) rates = [1.0, 3.0];
  const cost = (Number(inputTokens || 0) / 1_000_000) * rates[0] + (Number(outputTokens || 0) / 1_000_000) * rates[1];
  return Number(cost.toFixed(6));
}

export function maskSecret(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return s.slice(0, 4) + '…' + s.slice(-4);
}

export function isLocalhostUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function defaultSettings() {
  const providers = {};
  for (const p of PROVIDER_CATALOG) {
    providers[p.id] = {
      base_url: (p.env_url_key && process.env[p.env_url_key]) || p.default_base_url,
      model: p.default_model,
      cli_command: p.id === 'cli_subscription' ? 'claude' : '',
      cli_args: p.id === 'cli_subscription' ? '-p' : '',
      extra_headers_json: '',
    };
  }
  const tasks = {};
  for (const t of AGENT_TASKS) tasks[t.id] = Boolean(t.default_enabled);

  return {
    schema_version: 1,
    execution_mode: 'local_only',
    active_provider: 'ollama',
    kill_switch: false,
    tasks,
    guardrails: {
      daily_token_cap: 100000,
      monthly_usd_cap: 5.0,
      max_panels_per_run: 10,
      max_tokens_per_call: 1500,
      confirm_before_spend: true,
      log_prompt_snippets: false,
      redact_paths_in_traces: true,
    },
    providers,
  };
}

function deepMergeSettings(base, patch) {
  const out = structuredClone(base);
  if (!patch || typeof patch !== 'object') return out;
  if (EXECUTION_MODES.includes(patch.execution_mode)) out.execution_mode = patch.execution_mode;
  if (typeof patch.active_provider === 'string' && PROVIDER_BY_ID[patch.active_provider]) {
    out.active_provider = patch.active_provider;
  }
  if (typeof patch.kill_switch === 'boolean') out.kill_switch = patch.kill_switch;

  if (patch.tasks && typeof patch.tasks === 'object') {
    for (const t of AGENT_TASKS) {
      if (typeof patch.tasks[t.id] === 'boolean') out.tasks[t.id] = patch.tasks[t.id];
    }
  }
  if (patch.guardrails && typeof patch.guardrails === 'object') {
    const g = patch.guardrails;
    const clampNum = (v, min, max, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    if (g.daily_token_cap !== undefined) out.guardrails.daily_token_cap = Math.round(clampNum(g.daily_token_cap, 0, 50_000_000, out.guardrails.daily_token_cap));
    if (g.monthly_usd_cap !== undefined) out.guardrails.monthly_usd_cap = Number(clampNum(g.monthly_usd_cap, 0, 10000, out.guardrails.monthly_usd_cap).toFixed(2));
    if (g.max_panels_per_run !== undefined) out.guardrails.max_panels_per_run = Math.round(clampNum(g.max_panels_per_run, 1, 200, out.guardrails.max_panels_per_run));
    if (g.max_tokens_per_call !== undefined) out.guardrails.max_tokens_per_call = Math.round(clampNum(g.max_tokens_per_call, 128, 32000, out.guardrails.max_tokens_per_call));
    if (typeof g.confirm_before_spend === 'boolean') out.guardrails.confirm_before_spend = g.confirm_before_spend;
    if (typeof g.log_prompt_snippets === 'boolean') out.guardrails.log_prompt_snippets = g.log_prompt_snippets;
    if (typeof g.redact_paths_in_traces === 'boolean') out.guardrails.redact_paths_in_traces = g.redact_paths_in_traces;
  }
  if (patch.providers && typeof patch.providers === 'object') {
    for (const p of PROVIDER_CATALOG) {
      const inc = patch.providers[p.id];
      if (!inc || typeof inc !== 'object') continue;
      if (typeof inc.base_url === 'string') out.providers[p.id].base_url = inc.base_url.trim();
      if (typeof inc.model === 'string') out.providers[p.id].model = inc.model.trim();
      if (typeof inc.cli_command === 'string') out.providers[p.id].cli_command = inc.cli_command.trim();
      if (typeof inc.cli_args === 'string') out.providers[p.id].cli_args = inc.cli_args.trim();
      if (typeof inc.extra_headers_json === 'string') out.providers[p.id].extra_headers_json = inc.extra_headers_json.trim();
    }
  }
  return out;
}

export function createAdminStore({ libraryDir, repoRoot = null }) {
  const absLib = path.resolve(libraryDir);
  fs.mkdirSync(absLib, { recursive: true });
  const dbPath = path.join(absLib, 'comix_admin.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_settings (
      key        TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_secrets (
      provider_id  TEXT PRIMARY KEY,
      secret_value TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_traces (
      trace_id           TEXT PRIMARY KEY,
      created_at         TEXT NOT NULL,
      series             TEXT NOT NULL DEFAULT '',
      chapter            TEXT NOT NULL DEFAULT '',
      panel_key          TEXT NOT NULL DEFAULT '',
      task               TEXT NOT NULL,
      provider_id        TEXT NOT NULL,
      model              TEXT NOT NULL DEFAULT '',
      auth_mode          TEXT NOT NULL DEFAULT 'none',
      status             TEXT NOT NULL,
      input_tokens       INTEGER NOT NULL DEFAULT 0,
      output_tokens      INTEGER NOT NULL DEFAULT 0,
      total_tokens       INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      duration_ms        INTEGER NOT NULL DEFAULT 0,
      prompt_summary     TEXT NOT NULL DEFAULT '',
      response_summary   TEXT NOT NULL DEFAULT '',
      error_msg          TEXT NOT NULL DEFAULT '',
      meta_json          TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_traces_created ON agent_traces(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_traces_status ON agent_traces(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_traces_task ON agent_traces(task, created_at DESC);
  `);

  function loadRawSettings() {
    const row = db.prepare('SELECT value_json FROM admin_settings WHERE key = ?').get('config');
    if (!row) return defaultSettings();
    try {
      const parsed = JSON.parse(row.value_json);
      return deepMergeSettings(defaultSettings(), parsed);
    } catch {
      return defaultSettings();
    }
  }

  function saveRawSettings(nextSettings) {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO admin_settings(key, value_json, updated_at)
      VALUES ('config', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(nextSettings), now);
    return nextSettings;
  }

  function resolveSecret(providerId) {
    const meta = PROVIDER_BY_ID[providerId];
    if (!meta) return { value: '', source: 'none', masked: '' };
    const row = db.prepare('SELECT secret_value, updated_at FROM admin_secrets WHERE provider_id = ?').get(providerId);
    if (row && String(row.secret_value || '').trim()) {
      const v = String(row.secret_value).trim();
      return { value: v, source: 'saved', masked: maskSecret(v), updated_at: row.updated_at };
    }
    if (meta.env_secret_key && process.env[meta.env_secret_key]) {
      const v = String(process.env[meta.env_secret_key]).trim();
      if (v) return { value: v, source: 'env', env_key: meta.env_secret_key, masked: maskSecret(v) };
    }
    return { value: '', source: 'none', env_key: meta.env_secret_key || null, masked: '' };
  }

  function setSecret(providerId, rawSecret) {
    if (!PROVIDER_BY_ID[providerId]) throw new Error('Unknown provider: ' + providerId);
    const cleaned = String(rawSecret || '').trim();
    if (!cleaned) {
      db.prepare('DELETE FROM admin_secrets WHERE provider_id = ?').run(providerId);
      return { cleared: true };
    }
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO admin_secrets(provider_id, secret_value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET secret_value = excluded.secret_value, updated_at = excluded.updated_at
    `).run(providerId, cleaned, now);
    return { saved: true, masked: maskSecret(cleaned) };
  }

  function recordTrace(entry) {
    const traceId = entry.trace_id || ('tr_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'));
    const createdAt = entry.created_at || new Date().toISOString();
    const inputTokens = Math.max(0, Math.round(Number(entry.input_tokens || 0)));
    const outputTokens = Math.max(0, Math.round(Number(entry.output_tokens || 0)));
    const totalTokens = Math.max(0, Math.round(Number(entry.total_tokens ?? (inputTokens + outputTokens))));
    const cost = entry.estimated_cost_usd !== undefined
      ? Number(Number(entry.estimated_cost_usd).toFixed(6))
      : estimateCostUsd(entry.provider_id, entry.model, inputTokens, outputTokens);
    const durationMs = Math.max(0, Math.round(Number(entry.duration_ms || 0)));
    const metaJson = JSON.stringify(entry.meta || {});

    db.prepare(`
      INSERT INTO agent_traces (
        trace_id, created_at, series, chapter, panel_key, task,
        provider_id, model, auth_mode, status,
        input_tokens, output_tokens, total_tokens, estimated_cost_usd, duration_ms,
        prompt_summary, response_summary, error_msg, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      traceId,
      createdAt,
      String(entry.series || ''),
      String(entry.chapter || ''),
      String(entry.panel_key || ''),
      String(entry.task || 'unknown'),
      String(entry.provider_id || 'none'),
      String(entry.model || ''),
      String(entry.auth_mode || 'none'),
      String(entry.status || 'ok'),
      inputTokens,
      outputTokens,
      totalTokens,
      cost,
      durationMs,
      String(entry.prompt_summary || '').slice(0, 500),
      String(entry.response_summary || '').slice(0, 800),
      String(entry.error_msg || '').slice(0, 500),
      metaJson,
    );

    return {
      trace_id: traceId,
      created_at: createdAt,
      task: String(entry.task || 'unknown'),
      provider_id: String(entry.provider_id || 'none'),
      model: String(entry.model || ''),
      status: String(entry.status || 'ok'),
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      estimated_cost_usd: cost,
      duration_ms: durationMs,
    };
  }

  function getUsageSummary() {
    const now = new Date();
    const dayPrefix = now.toISOString().slice(0, 10);
    const monthPrefix = now.toISOString().slice(0, 7);

    const todayRow = db.prepare(`
      SELECT
        COUNT(*) AS calls,
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_calls,
        SUM(CASE WHEN status LIKE 'blocked_%' THEN 1 ELSE 0 END) AS blocked_calls,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_calls,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
        COALESCE(AVG(NULLIF(duration_ms, 0)), 0) AS avg_duration_ms
      FROM agent_traces
      WHERE substr(created_at, 1, 10) = ?
    `).get(dayPrefix);

    const monthRow = db.prepare(`
      SELECT
        COUNT(*) AS calls,
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_calls,
        SUM(CASE WHEN status LIKE 'blocked_%' THEN 1 ELSE 0 END) AS blocked_calls,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_calls,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM agent_traces
      WHERE substr(created_at, 1, 7) = ?
    `).get(monthPrefix);

    const allRow = db.prepare(`
      SELECT
        COUNT(*) AS calls,
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_calls,
        SUM(CASE WHEN status LIKE 'blocked_%' THEN 1 ELSE 0 END) AS blocked_calls,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_calls,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM agent_traces
    `).get();

    const byTask = db.prepare(`
      SELECT
        task,
        COUNT(*) AS calls,
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_calls,
        SUM(CASE WHEN status LIKE 'blocked_%' THEN 1 ELSE 0 END) AS blocked_calls,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM agent_traces
      GROUP BY task
      ORDER BY total_tokens DESC, calls DESC
    `).all();

    const byProvider = db.prepare(`
      SELECT
        provider_id,
        model,
        COUNT(*) AS calls,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
      FROM agent_traces
      GROUP BY provider_id, model
      ORDER BY total_tokens DESC, calls DESC
    `).all();

    return {
      day_key: dayPrefix,
      month_key: monthPrefix,
      today: {
        calls: Number(todayRow?.calls || 0),
        ok_calls: Number(todayRow?.ok_calls || 0),
        blocked_calls: Number(todayRow?.blocked_calls || 0),
        error_calls: Number(todayRow?.error_calls || 0),
        input_tokens: Number(todayRow?.input_tokens || 0),
        output_tokens: Number(todayRow?.output_tokens || 0),
        total_tokens: Number(todayRow?.total_tokens || 0),
        estimated_cost_usd: Number(Number(todayRow?.estimated_cost_usd || 0).toFixed(6)),
        avg_duration_ms: Math.round(Number(todayRow?.avg_duration_ms || 0)),
      },
      month: {
        calls: Number(monthRow?.calls || 0),
        ok_calls: Number(monthRow?.ok_calls || 0),
        blocked_calls: Number(monthRow?.blocked_calls || 0),
        error_calls: Number(monthRow?.error_calls || 0),
        total_tokens: Number(monthRow?.total_tokens || 0),
        estimated_cost_usd: Number(Number(monthRow?.estimated_cost_usd || 0).toFixed(6)),
      },
      all_time: {
        calls: Number(allRow?.calls || 0),
        ok_calls: Number(allRow?.ok_calls || 0),
        blocked_calls: Number(allRow?.blocked_calls || 0),
        error_calls: Number(allRow?.error_calls || 0),
        total_tokens: Number(allRow?.total_tokens || 0),
        estimated_cost_usd: Number(Number(allRow?.estimated_cost_usd || 0).toFixed(6)),
      },
      by_task: byTask.map((r) => ({
        task: r.task,
        calls: Number(r.calls || 0),
        ok_calls: Number(r.ok_calls || 0),
        blocked_calls: Number(r.blocked_calls || 0),
        total_tokens: Number(r.total_tokens || 0),
        estimated_cost_usd: Number(Number(r.estimated_cost_usd || 0).toFixed(6)),
      })),
      by_provider: byProvider.map((r) => ({
        provider_id: r.provider_id,
        model: r.model,
        calls: Number(r.calls || 0),
        total_tokens: Number(r.total_tokens || 0),
        estimated_cost_usd: Number(Number(r.estimated_cost_usd || 0).toFixed(6)),
      })),
    };
  }

  function listTraces({ limit = 100, task = null, status = null, provider_id = null, search = null } = {}) {
    const where = [];
    const params = [];
    if (task && task !== 'all') { where.push('task = ?'); params.push(task); }
    if (status && status !== 'all') {
      if (status === 'blocked') where.push("status LIKE 'blocked_%'");
      else { where.push('status = ?'); params.push(status); }
    }
    if (provider_id && provider_id !== 'all') { where.push('provider_id = ?'); params.push(provider_id); }
    if (search && String(search).trim()) {
      const q = '%' + String(search).trim() + '%';
      where.push('(panel_key LIKE ? OR model LIKE ? OR prompt_summary LIKE ? OR response_summary LIKE ? OR error_msg LIKE ?)');
      params.push(q, q, q, q, q);
    }
    const clampedLimit = Math.min(500, Math.max(1, Number(limit) || 100));
    const sql = 'SELECT * FROM agent_traces ' + (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT ?';
    params.push(clampedLimit);
    const rows = db.prepare(sql).all(...params);
    return rows.map((r) => {
      let meta = {};
      try { meta = JSON.parse(r.meta_json || '{}'); } catch {}
      return {
        trace_id: r.trace_id,
        created_at: r.created_at,
        series: r.series,
        chapter: r.chapter,
        panel_key: r.panel_key,
        task: r.task,
        provider_id: r.provider_id,
        model: r.model,
        auth_mode: r.auth_mode,
        status: r.status,
        input_tokens: Number(r.input_tokens || 0),
        output_tokens: Number(r.output_tokens || 0),
        total_tokens: Number(r.total_tokens || 0),
        estimated_cost_usd: Number(r.estimated_cost_usd || 0),
        duration_ms: Number(r.duration_ms || 0),
        prompt_summary: r.prompt_summary || '',
        response_summary: r.response_summary || '',
        error_msg: r.error_msg || '',
        meta,
      };
    });
  }

  function clearTraces({ keepDays = 0 } = {}) {
    if (keepDays > 0) {
      const cutoff = new Date(Date.now() - keepDays * 86400_000).toISOString();
      const info = db.prepare('DELETE FROM agent_traces WHERE created_at < ?').run(cutoff);
      return { deleted: Number(info.changes || 0), cutoff };
    }
    const info = db.prepare('DELETE FROM agent_traces').run();
    return { deleted: Number(info.changes || 0) };
  }

  function evaluateGuardrails({ task = 'scene_scan', panelCount = 1, estInputTokens = null, estOutputTokens = null, providerId = null } = {}) {
    const cfg = loadRawSettings();
    const pid = providerId && PROVIDER_BY_ID[providerId] ? providerId : cfg.active_provider;
    const pMeta = PROVIDER_BY_ID[pid];
    const pCfg = cfg.providers[pid] || {};
    const taskMeta = AGENT_TASKS.find((t) => t.id === task);
    const usage = getUsageSummary();

    const perPanelIn = estInputTokens ?? taskMeta?.est_input_tokens ?? 1200;
    const perPanelOut = Math.min(
      estOutputTokens ?? taskMeta?.est_output_tokens ?? 350,
      cfg.guardrails.max_tokens_per_call,
    );
    const count = Math.max(1, Number(panelCount || 1));
    const estTotalTokens = (perPanelIn + perPanelOut) * count;
    const estCostUsd = estimateCostUsd(pid, pCfg.model || pMeta?.default_model, perPanelIn * count, perPanelOut * count);

    const base = {
      allowed: false,
      status_code: 'ok',
      reason: '',
      execution_mode: cfg.execution_mode,
      provider_id: pid,
      model: pCfg.model || pMeta?.default_model || '',
      is_local_provider: Boolean(pMeta?.local_only || (pCfg.base_url && isLocalhostUrl(pCfg.base_url))),
      panel_count: count,
      estimated_tokens: estTotalTokens,
      estimated_cost_usd: estCostUsd,
      usage_today_tokens: usage.today.total_tokens,
      daily_token_cap: cfg.guardrails.daily_token_cap,
      usage_month_usd: usage.month.estimated_cost_usd,
      monthly_usd_cap: cfg.guardrails.monthly_usd_cap,
      max_panels_per_run: cfg.guardrails.max_panels_per_run,
    };

    if (cfg.kill_switch) {
      return { ...base, status_code: 'blocked_kill_switch', reason: 'Emergency Kill-Switch is ON in Settings — all agent calls are paused.' };
    }
    if (cfg.execution_mode === 'local_only') {
      return { ...base, status_code: 'blocked_local_only', reason: 'Execution Mode is 100% Local Only — switch to Local Models or Hybrid Guarded in Settings to run agent tasks.' };
    }
    if (!pMeta) {
      return { ...base, status_code: 'blocked_config', reason: 'Unknown provider: ' + pid };
    }
    if (cfg.execution_mode === 'local_models_only' && !base.is_local_provider) {
      return { ...base, status_code: 'blocked_local_only', reason: 'Mode is Local Models Only, which blocks cloud provider "' + pMeta.name + '".' };
    }
    if (taskMeta && !cfg.tasks[task]) {
      return { ...base, status_code: 'blocked_task_disabled', reason: 'Task "' + taskMeta.label + '" is turned OFF in Settings -> Routing & Guardrails.' };
    }
    if (pMeta.auth_mode === 'api_key') {
      const sec = resolveSecret(pid);
      if (!sec.value) {
        return { ...base, status_code: 'blocked_missing_key', reason: 'No API key configured for ' + pMeta.name + ' (set in Settings or ' + pMeta.env_secret_key + ').' };
      }
    }
    if (count > cfg.guardrails.max_panels_per_run) {
      return {
        ...base,
        status_code: 'blocked_budget',
        reason: 'Batch of ' + count + ' panels exceeds max_panels_per_run (' + cfg.guardrails.max_panels_per_run + '). Reduce batch or raise guardrail in Settings.',
      };
    }
    if (cfg.guardrails.daily_token_cap > 0 && (usage.today.total_tokens + estTotalTokens) > cfg.guardrails.daily_token_cap) {
      return {
        ...base,
        status_code: 'blocked_budget',
        reason: 'Daily token cap reached (' + usage.today.total_tokens.toLocaleString() + ' + est. ' + estTotalTokens.toLocaleString() + ' > ' + cfg.guardrails.daily_token_cap.toLocaleString() + ').',
      };
    }
    if (!base.is_local_provider && pMeta.auth_mode !== 'subscription_cli' && cfg.guardrails.monthly_usd_cap > 0) {
      if ((usage.month.estimated_cost_usd + estCostUsd) > cfg.guardrails.monthly_usd_cap) {
        return {
          ...base,
          status_code: 'blocked_budget',
          reason: 'Monthly USD cap reached ($' + usage.month.estimated_cost_usd.toFixed(4) + ' + est. $' + estCostUsd.toFixed(4) + ' > $' + cfg.guardrails.monthly_usd_cap.toFixed(2) + ').',
        };
      }
    }

    return { ...base, allowed: true, status_code: 'ok', reason: 'Within guardrails' };
  }

  function getSystemStatus() {
    const detectedRoot = repoRoot ? path.resolve(repoRoot) : path.resolve(absLib, '..');
    const gitignorePath = path.join(detectedRoot, '.gitignore');
    let gitignoreContent = '';
    try { gitignoreContent = fs.readFileSync(gitignorePath, 'utf8'); } catch {}
    const ignoresDb = /\*\.db/.test(gitignoreContent);
    const ignoresEnv = /(^|\r?\n)\.env\b/.test(gitignoreContent);
    const ignoresLibrary = /(^|\r?\n)library\/?/.test(gitignoreContent);
    const ignoresSettingsJson = /comix_settings\.json/.test(gitignoreContent);

    const envKeysPresent = PROVIDER_CATALOG
      .filter((p) => p.env_secret_key && Boolean(process.env[p.env_secret_key]))
      .map((p) => p.env_secret_key);

    return {
      node_version: process.version,
      platform: process.platform,
      library_dir: absLib,
      admin_db_path: dbPath,
      gitignore_checks: {
        has_gitignore: Boolean(gitignoreContent),
        ignores_db: ignoresDb,
        ignores_env: ignoresEnv,
        ignores_library: ignoresLibrary,
        ignores_settings_json: ignoresSettingsJson,
        safe_for_open_source: ignoresDb && ignoresEnv && ignoresLibrary,
      },
      env_keys_detected: envKeysPresent,
      always_local_engines: ALWAYS_LOCAL_ENGINES,
    };
  }

  function getSanitizedPayload() {
    const cfg = loadRawSettings();
    const providersView = PROVIDER_CATALOG.map((meta) => {
      const saved = cfg.providers[meta.id] || {};
      const sec = resolveSecret(meta.id);
      return {
        ...meta,
        base_url: saved.base_url || meta.default_base_url,
        model: saved.model || meta.default_model,
        cli_command: saved.cli_command || (meta.id === 'cli_subscription' ? 'claude' : ''),
        cli_args: saved.cli_args || (meta.id === 'cli_subscription' ? '-p' : ''),
        has_secret: Boolean(sec.value),
        secret_source: sec.source,
        secret_masked: sec.masked,
      };
    });

    return {
      settings: cfg,
      providers: providersView,
      tasks_catalog: AGENT_TASKS,
      usage: getUsageSummary(),
      system: getSystemStatus(),
    };
  }

  function getSanitizedExport() {
    const cfg = loadRawSettings();
    return {
      _comment: 'ComixLibrary Studio sanitized config template (safe to commit/share — zero API keys included).',
      exported_at: new Date().toISOString(),
      schema_version: cfg.schema_version,
      execution_mode: cfg.execution_mode,
      active_provider: cfg.active_provider,
      tasks: cfg.tasks,
      guardrails: cfg.guardrails,
      providers: Object.fromEntries(
        PROVIDER_CATALOG.map((p) => [
          p.id,
          {
            base_url: cfg.providers[p.id]?.base_url || p.default_base_url,
            model: cfg.providers[p.id]?.model || p.default_model,
            ...(p.id === 'cli_subscription'
              ? { cli_command: cfg.providers[p.id]?.cli_command || 'claude', cli_args: cfg.providers[p.id]?.cli_args || '-p' }
              : {}),
            ...(p.env_secret_key ? { api_key_env: p.env_secret_key } : {}),
          },
        ]),
      ),
    };
  }

  function updateSettings(payload) {
    const current = loadRawSettings();
    const merged = deepMergeSettings(current, payload);
    saveRawSettings(merged);

    if (payload && payload.secrets && typeof payload.secrets === 'object') {
      for (const [pid, val] of Object.entries(payload.secrets)) {
        if (!PROVIDER_BY_ID[pid]) continue;
        if (val === null || val === '__CLEAR__') {
          setSecret(pid, '');
        } else if (typeof val === 'string' && val.trim()) {
          setSecret(pid, val);
        }
      }
    }
    return getSanitizedPayload();
  }

  async function testProviderConnection(providerId = null) {
    const cfg = loadRawSettings();
    const pid = providerId && PROVIDER_BY_ID[providerId] ? providerId : cfg.active_provider;
    const meta = PROVIDER_BY_ID[pid];
    if (!meta) throw new Error('Unknown provider: ' + pid);
    const pCfg = cfg.providers[pid] || {};
    const baseUrl = (pCfg.base_url || meta.default_base_url || '').replace(/\/+$/, '');
    const model = pCfg.model || meta.default_model;
    const sec = resolveSecret(pid);
    const t0 = Date.now();

    if (cfg.kill_switch) {
      const tr = recordTrace({
        task: 'test_connection',
        provider_id: pid,
        model,
        auth_mode: meta.auth_mode,
        status: 'blocked_kill_switch',
        error_msg: 'Emergency Kill-Switch is active',
      });
      return { ok: false, provider_id: pid, error: 'Emergency Kill-Switch is ON — turn it off to test connections.', trace: tr };
    }

    try {
      if (meta.auth_mode === 'subscription_cli') {
        const cmd = (pCfg.cli_command || 'claude').split(/\s+/)[0];
        const allowedCmds = new Set(['claude', 'codex', 'gemini', 'ollama', 'llm']);
        if (!allowedCmds.has(cmd.toLowerCase().replace(/\.exe$/i, ''))) {
          throw new Error('CLI command "' + cmd + '" is not in the safe allowlist (claude, codex, gemini, ollama, llm).');
        }
        const { stdout, stderr } = await execFileAsync(cmd, ['--version'], { timeout: 6000, windowsHide: true });
        const dur = Date.now() - t0;
        const ver = (stdout || stderr || 'CLI responded').trim().split(/\r?\n/)[0];
        const tr = recordTrace({
          task: 'test_connection',
          provider_id: pid,
          model: cmd,
          auth_mode: meta.auth_mode,
          status: 'ok',
          duration_ms: dur,
          response_summary: ver,
        });
        return { ok: true, provider_id: pid, latency_ms: dur, message: 'CLI ready: ' + ver, models: [cmd], trace: tr };
      }

      if (meta.auth_mode === 'api_key' && !sec.value) {
        throw new Error('Missing API key for ' + meta.name + ' (enter key or set ' + meta.env_secret_key + ')');
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      let resp;
      let discovered = [];
      let detail = '';
      try {
        if (pid === 'ollama') {
          resp = await fetch(baseUrl + '/api/tags', { signal: controller.signal });
          if (!resp.ok) throw new Error('HTTP ' + resp.status + ' from Ollama');
          const data = await resp.json();
          discovered = (data.models || []).map((m) => m.name).slice(0, 20);
          detail = 'Ollama online · ' + discovered.length + ' local model(s) installed';
        } else if (pid === 'anthropic') {
          resp = await fetch(baseUrl + '/models', {
            headers: { 'x-api-key': sec.value, 'anthropic-version': '2023-06-01' },
            signal: controller.signal,
          });
          if (!resp.ok) throw new Error('HTTP ' + resp.status + ' from Anthropic');
          const data = await resp.json();
          discovered = (data.data || []).map((m) => m.id).slice(0, 20);
          detail = 'Anthropic connected · ' + discovered.length + ' model(s) accessible';
        } else if (pid === 'gemini') {
          resp = await fetch(baseUrl + '/models?key=' + encodeURIComponent(sec.value), { signal: controller.signal });
          if (!resp.ok) throw new Error('HTTP ' + resp.status + ' from Gemini');
          const data = await resp.json();
          discovered = (data.models || []).map((m) => String(m.name || '').replace(/^models\//, '')).slice(0, 20);
          detail = 'Gemini connected · ' + discovered.length + ' model(s) accessible';
        } else {
          const headers = {};
          if (sec.value) headers.Authorization = 'Bearer ' + sec.value;
          resp = await fetch(baseUrl + '/models', { headers, signal: controller.signal });
          if (!resp.ok) throw new Error('HTTP ' + resp.status + ' from ' + meta.name);
          const data = await resp.json();
          discovered = (data.data || []).map((m) => m.id).slice(0, 20);
          detail = meta.name + ' connected · ' + discovered.length + ' model(s) listed';
        }
      } finally {
        clearTimeout(timer);
      }

      const dur = Date.now() - t0;
      const tr = recordTrace({
        task: 'test_connection',
        provider_id: pid,
        model,
        auth_mode: meta.auth_mode,
        status: 'ok',
        duration_ms: dur,
        response_summary: detail,
        meta: { models_count: discovered.length },
      });
      return { ok: true, provider_id: pid, latency_ms: dur, message: detail, models: discovered, trace: tr };
    } catch (err) {
      const dur = Date.now() - t0;
      const msg = err?.name === 'AbortError' ? 'Connection timed out (8s)' : String(err?.message || err);
      const tr = recordTrace({
        task: 'test_connection',
        provider_id: pid,
        model,
        auth_mode: meta.auth_mode,
        status: 'error',
        duration_ms: dur,
        error_msg: msg,
      });
      return { ok: false, provider_id: pid, latency_ms: dur, error: msg, trace: tr };
    }
  }

  async function runAgentTask({
    task = 'scene_scan',
    series = '',
    chapter = '',
    panelKey = '',
    prompt = '',
    imagePath = null,
    panelCount = 1,
    dryRun = false,
  }) {
    const cfg = loadRawSettings();
    const guard = evaluateGuardrails({ task, panelCount });
    const pid = guard.provider_id;
    const meta = PROVIDER_BY_ID[pid];
    const pCfg = cfg.providers[pid] || {};
    const model = pCfg.model || meta?.default_model || '';

    const safePromptSummary = cfg.guardrails.log_prompt_snippets
      ? String(prompt || '').slice(0, 320)
      : '[' + task + '] ' + (panelKey || chapter || 'batch') + ' (' + panelCount + ' panel' + (panelCount === 1 ? '' : 's') + ')';

    if (dryRun) {
      const tr = recordTrace({
        series,
        chapter,
        panel_key: panelKey,
        task,
        provider_id: pid,
        model,
        auth_mode: meta?.auth_mode || 'none',
        status: 'dry_run',
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        estimated_cost_usd: 0,
        prompt_summary: safePromptSummary,
        response_summary: 'Dry-run: ' + (guard.allowed ? 'ALLOWED' : guard.status_code) + ' · est ' + guard.estimated_tokens + ' tok · $' + guard.estimated_cost_usd.toFixed(5),
        error_msg: guard.allowed ? '' : guard.reason,
        meta: { guardrail: guard },
      });
      return { ok: guard.allowed, dry_run: true, guardrail: guard, trace: tr };
    }

    if (!guard.allowed) {
      const tr = recordTrace({
        series,
        chapter,
        panel_key: panelKey,
        task,
        provider_id: pid,
        model,
        auth_mode: meta?.auth_mode || 'none',
        status: guard.status_code,
        prompt_summary: safePromptSummary,
        error_msg: guard.reason,
        meta: { guardrail: guard },
      });
      return { ok: false, blocked: true, guardrail: guard, error: guard.reason, trace: tr };
    }

    const t0 = Date.now();
    const baseUrl = (pCfg.base_url || meta.default_base_url || '').replace(/\/+$/, '');
    const sec = resolveSecret(pid);
    let imageB64 = null;
    let imageMime = 'image/png';
    if (imagePath) {
      try {
        const buf = await fsp.readFile(imagePath);
        imageB64 = buf.toString('base64');
        const ext = path.extname(imagePath).toLowerCase();
        if (ext === '.jpg' || ext === '.jpeg') imageMime = 'image/jpeg';
        else if (ext === '.webp') imageMime = 'image/webp';
      } catch {}
    }

    try {
      let textOut = '';
      let inTok = 0;
      let outTok = 0;

      if (meta.auth_mode === 'subscription_cli') {
        const cmd = (pCfg.cli_command || 'claude').split(/\s+/)[0];
        const allowedCmds = new Set(['claude', 'codex', 'gemini', 'ollama', 'llm']);
        if (!allowedCmds.has(cmd.toLowerCase().replace(/\.exe$/i, ''))) {
          throw new Error('CLI command "' + cmd + '" not in safe allowlist.');
        }
        const extraArgs = (pCfg.cli_args || '-p').split(/\s+/).filter(Boolean);
        const { stdout } = await execFileAsync(cmd, [...extraArgs, prompt], { timeout: 45000, windowsHide: true });
        textOut = String(stdout || '').trim();
        inTok = Math.ceil(prompt.length / 4);
        outTok = Math.ceil(textOut.length / 4);
      } else if (pid === 'ollama') {
        const body = {
          model,
          prompt,
          stream: false,
          options: { num_predict: cfg.guardrails.max_tokens_per_call },
          ...(imageB64 ? { images: [imageB64] } : {}),
        };
        const resp = await fetch(baseUrl + '/api/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!resp.ok) throw new Error('Ollama HTTP ' + resp.status);
        const data = await resp.json();
        textOut = String(data.response || '').trim();
        inTok = Number(data.prompt_eval_count || Math.ceil(prompt.length / 4));
        outTok = Number(data.eval_count || Math.ceil(textOut.length / 4));
      } else if (pid === 'anthropic') {
        const userContent = [];
        if (imageB64) {
          userContent.push({ type: 'image', source: { type: 'base64', media_type: imageMime, data: imageB64 } });
        }
        userContent.push({ type: 'text', text: prompt });
        const resp = await fetch(baseUrl + '/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': sec.value,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: cfg.guardrails.max_tokens_per_call,
            messages: [{ role: 'user', content: userContent }],
          }),
        });
        if (!resp.ok) throw new Error('Anthropic HTTP ' + resp.status);
        const data = await resp.json();
        textOut = (data.content || []).map((c) => c.text || '').join('\n').trim();
        inTok = Number(data.usage?.input_tokens || 0);
        outTok = Number(data.usage?.output_tokens || 0);
      } else if (pid === 'gemini') {
        const parts = [];
        if (imageB64) parts.push({ inline_data: { mime_type: imageMime, data: imageB64 } });
        parts.push({ text: prompt });
        const resp = await fetch(baseUrl + '/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(sec.value), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { maxOutputTokens: cfg.guardrails.max_tokens_per_call },
          }),
        });
        if (!resp.ok) throw new Error('Gemini HTTP ' + resp.status);
        const data = await resp.json();
        textOut = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n').trim();
        inTok = Number(data.usageMetadata?.promptTokenCount || 0);
        outTok = Number(data.usageMetadata?.candidatesTokenCount || 0);
      } else {
        const content = imageB64
          ? [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: 'data:' + imageMime + ';base64,' + imageB64 } },
            ]
          : prompt;
        const headers = { 'Content-Type': 'application/json' };
        if (sec.value) headers.Authorization = 'Bearer ' + sec.value;
        const resp = await fetch(baseUrl + '/chat/completions', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            max_tokens: cfg.guardrails.max_tokens_per_call,
            messages: [{ role: 'user', content }],
          }),
        });
        if (!resp.ok) throw new Error(meta.name + ' HTTP ' + resp.status);
        const data = await resp.json();
        textOut = String(data.choices?.[0]?.message?.content || '').trim();
        inTok = Number(data.usage?.prompt_tokens || 0);
        outTok = Number(data.usage?.completion_tokens || 0);
      }

      const dur = Date.now() - t0;
      const tr = recordTrace({
        series,
        chapter,
        panel_key: panelKey,
        task,
        provider_id: pid,
        model,
        auth_mode: meta.auth_mode,
        status: 'ok',
        input_tokens: inTok,
        output_tokens: outTok,
        total_tokens: inTok + outTok,
        duration_ms: dur,
        prompt_summary: safePromptSummary,
        response_summary: textOut.slice(0, 400),
      });
      return { ok: true, text: textOut, usage: { input_tokens: inTok, output_tokens: outTok, total_tokens: inTok + outTok }, trace: tr };
    } catch (err) {
      const dur = Date.now() - t0;
      const msg = String(err?.message || err);
      const tr = recordTrace({
        series,
        chapter,
        panel_key: panelKey,
        task,
        provider_id: pid,
        model,
        auth_mode: meta?.auth_mode || 'none',
        status: 'error',
        duration_ms: dur,
        prompt_summary: safePromptSummary,
        error_msg: msg,
      });
      return { ok: false, error: msg, trace: tr };
    }
  }

  function close() {
    try { db.close(); } catch {}
  }

  return {
    dbPath,
    getSettings: loadRawSettings,
    getSanitizedPayload,
    getSanitizedExport,
    updateSettings,
    setSecret,
    resolveSecret,
    evaluateGuardrails,
    testProviderConnection,
    runAgentTask,
    recordTrace,
    getUsageSummary,
    listTraces,
    clearTraces,
    getSystemStatus,
    close,
  };
}
