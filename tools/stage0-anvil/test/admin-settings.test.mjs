import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAdminStore, estimateCostUsd, maskSecret } from '../lib/admin-settings.mjs';
import { createLineupHandler } from '../lib/story-lineup-data.mjs';

test('admin-settings: defaults to local_only, masks secrets, and enforces guardrails', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-admin-'));
  const store = createAdminStore({ libraryDir: tmp, repoRoot: process.cwd() });
  try {
    // 1. Default mode blocks external agent work with 0 token spend
    const init = store.getSanitizedPayload();
    assert.equal(init.settings.execution_mode, 'local_only');
    assert.equal(init.usage.today.total_tokens, 0);

    const blocked = await store.runAgentTask({ task: 'scene_scan', panelKey: 'ch115:P01', prompt: 'Describe panel' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.guardrail.status_code, 'blocked_local_only');

    // 2. Secret storage masks keys & never leaks in payload or sanitized export
    const secretVal = 'sk-test-super-secret-value-9999';
    const upd = store.updateSettings({
      execution_mode: 'hybrid_guarded',
      active_provider: 'openai',
      tasks: { scene_scan: true },
      guardrails: { daily_token_cap: 5000, monthly_usd_cap: 1.0, max_panels_per_run: 3 },
      secrets: { openai: secretVal },
    });
    const openaiProv = upd.providers.find((p) => p.id === 'openai');
    assert.equal(openaiProv.has_secret, true);
    assert.equal(openaiProv.secret_source, 'saved');
    assert.equal(openaiProv.secret_masked, maskSecret(secretVal));
    assert.ok(!JSON.stringify(upd).includes(secretVal), 'Plaintext key must never appear in sanitized payload');

    const exp = store.getSanitizedExport();
    assert.ok(!JSON.stringify(exp).includes(secretVal), 'Plaintext key must never appear in sanitized export');

    // 3. Batch size guardrail blocks > max_panels_per_run
    const batchGuard = store.evaluateGuardrails({ task: 'scene_scan', panelCount: 5 });
    assert.equal(batchGuard.allowed, false);
    assert.equal(batchGuard.status_code, 'blocked_budget');

    // 4. Daily token cap blocks when existing usage + estimate exceeds cap
    store.recordTrace({
      task: 'scene_scan',
      provider_id: 'openai',
      model: 'gpt-4.1-mini',
      status: 'ok',
      input_tokens: 3500,
      output_tokens: 1000,
    });
    const capGuard = store.evaluateGuardrails({ task: 'scene_scan', panelCount: 1 });
    assert.equal(capGuard.allowed, false);
    assert.equal(capGuard.status_code, 'blocked_budget');

    // 5. Kill switch blocks everything immediately
    store.updateSettings({ kill_switch: true });
    const killGuard = store.evaluateGuardrails({ task: 'scene_scan', panelCount: 1 });
    assert.equal(killGuard.allowed, false);
    assert.equal(killGuard.status_code, 'blocked_kill_switch');

    // 6. Local-models-only blocks cloud providers
    store.updateSettings({ kill_switch: false, execution_mode: 'local_models_only', active_provider: 'openai' });
    const localOnlyGuard = store.evaluateGuardrails({ task: 'scene_scan', panelCount: 1 });
    assert.equal(localOnlyGuard.allowed, false);
    assert.equal(localOnlyGuard.status_code, 'blocked_local_only');

    // 7. Clear saved secret removes it
    const cleared = store.updateSettings({ secrets: { openai: '__CLEAR__' } });
    const clearedProv = cleared.providers.find((p) => p.id === 'openai');
    assert.equal(clearedProv.secret_source === 'saved', false);

    // 8. Cost estimator returns $0 for local Ollama and >$0 for paid OpenAI
    assert.equal(estimateCostUsd('ollama', 'qwen2.5vl:7b', 10000, 2000), 0);
    assert.ok(estimateCostUsd('openai', 'gpt-4.1-mini', 10000, 2000) > 0);
  } finally {
    store.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('admin HTTP routes: settings, mock OpenAI test-connection, dry-run, traces & export', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-admin-http-'));
  const seriesDir = path.join(tmp, 'Demo_Series');
  await fs.mkdir(seriesDir, { recursive: true });

  // Start tiny mock OpenAI-compatible server on localhost
  const mockLlm = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-vision-1' }, { id: 'mock-fast-2' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
  const mockPort = mockLlm.address().port;

  const handler = createLineupHandler({ seriesDir, libraryDir: tmp });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const getRes = await (await fetch(base + '/api/admin/settings')).json();
    assert.equal(getRes.ok, true);
    assert.equal(getRes.settings.execution_mode, 'local_only');

    // Save local LM Studio provider pointing at mock localhost server
    const postRes = await (await fetch(base + '/api/admin/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        execution_mode: 'local_models_only',
        active_provider: 'lmstudio',
        tasks: { scene_scan: true },
        providers: {
          lmstudio: { base_url: `http://127.0.0.1:${mockPort}/v1`, model: 'mock-vision-1' },
        },
      }),
    })).json();
    assert.equal(postRes.ok, true);
    assert.equal(postRes.settings.execution_mode, 'local_models_only');

    // Test connection discovers mock models & records trace
    const testConn = await (await fetch(base + '/api/admin/test-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider_id: 'lmstudio' }),
    })).json();
    assert.equal(testConn.ok, true);
    assert.deepEqual(testConn.models, ['mock-vision-1', 'mock-fast-2']);

    // Dry-run estimate succeeds at $0 for local model and logs dry_run trace
    const dryRes = await (await fetch(base + '/api/admin/dry-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'scene_scan', panel_count: 3, record_trace: true }),
    })).json();
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.guardrail.allowed, true);
    assert.equal(dryRes.guardrail.estimated_cost_usd, 0);

    // Traces endpoint & JSONL export
    const trRes = await (await fetch(base + '/api/admin/traces?limit=20')).json();
    assert.equal(trRes.ok, true);
    assert.ok(trRes.traces.length >= 2);

    const jsonl = await (await fetch(base + '/api/admin/traces/export')).text();
    const lines = jsonl.trim().split(/\r?\n/);
    assert.ok(lines.length >= 2);
    assert.ok(JSON.parse(lines[0]).trace_id);

    // Sanitized config export
    const cfgExport = await (await fetch(base + '/api/admin/config/export')).json();
    assert.equal(cfgExport.execution_mode, 'local_models_only');
    assert.equal(cfgExport.active_provider, 'lmstudio');

    // Clear traces
    const clrRes = await (await fetch(base + '/api/admin/traces/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(clrRes.ok, true);
    assert.ok(clrRes.deleted >= 2);
  } finally {
    handler.close?.();
    await new Promise((r) => server.close(r));
    await new Promise((r) => mockLlm.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
