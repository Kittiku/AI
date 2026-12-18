import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactPlanForEdit, sanitizePlanScope } from '../server/pipeline.js';
import { updateLiveProgress } from '../server/monitor.js';
import { buildPipeline } from '../src/pipelineHelpers.js';

test('sanitizePlanScope strips out-of-scope files from role lists and subtasks', () => {
  const plan = {
    backend: 'Update server store',
    frontend: 'Update settings page',
    contract: 'Keep API shape',
    acceptance: 'Tests pass',
    backendFiles: ['relay/server/store.js', 'relay/src/overviewHelpers.js'],
    frontendFiles: ['relay/src/SettingsPage.jsx', 'relay/server/secret.js'],
    backendTasks: [
      { title: 'Task 1', goal: 'Edit store', files: ['relay/server/store.js', 'relay/src/overviewHelpers.js'], acceptance: 'ok' }
    ],
    frontendTasks: [
      { title: 'Task 2', goal: 'Edit UI', files: ['relay/src/SettingsPage.jsx'], acceptance: 'ok' }
    ]
  };
  const scope = {
    include: ['relay/server/store.js', 'relay/src/SettingsPage.jsx'],
    exclude: ['relay/server/secret.js']
  };

  const { plan: sanitized, removed } = sanitizePlanScope(plan, scope);
  assert.deepEqual(sanitized.backendFiles, ['relay/server/store.js']);
  assert.deepEqual(sanitized.frontendFiles, ['relay/src/SettingsPage.jsx']);
  assert.deepEqual(sanitized.backendTasks[0].files, ['relay/server/store.js']);
  assert.deepEqual(sanitized.frontendTasks[0].files, ['relay/src/SettingsPage.jsx']);
  assert.deepEqual(removed.sort(), ['relay/server/secret.js', 'relay/src/overviewHelpers.js']);
});

test('sanitizePlanScope is a no-op when scope is absent', () => {
  const plan = { backendFiles: ['a.js'], frontendFiles: ['b.js'] };
  const result = sanitizePlanScope(plan, null);
  assert.equal(result.plan, plan);
  assert.deepEqual(result.removed, []);
});

test('compactPlanForEdit drops bulky task lists and unrelated role prose for subtask and fix_review', () => {
  const plan = {
    backend: 'Long backend plan description...',
    frontend: 'Long frontend plan description...',
    contract: 'Shared contract',
    acceptance: 'All tests pass',
    backendFiles: ['relay/server/a.js'],
    frontendFiles: ['relay/src/b.jsx'],
    backendTasks: [{ title: 'Sub 1', goal: 'Huge goal text' }],
    frontendTasks: [{ title: 'Sub 2', goal: 'Huge UI text' }]
  };

  const forSubtask = compactPlanForEdit(plan, 'backend', 'subtask');
  assert.deepEqual(forSubtask, {
    contract: 'Shared contract',
    acceptance: 'All tests pass',
    backendFiles: ['relay/server/a.js']
  });

  const forFix = compactPlanForEdit(plan, 'frontend', 'fix_review');
  assert.deepEqual(forFix, {
    contract: 'Shared contract',
    acceptance: 'All tests pass',
    frontendFiles: ['relay/src/b.jsx']
  });

  const forImplement = compactPlanForEdit(plan, 'backend', 'implement');
  assert.deepEqual(forImplement, {
    backend: 'Long backend plan description...',
    contract: 'Shared contract',
    acceptance: 'All tests pass',
    backendFiles: ['relay/server/a.js']
  });
});

test('updateLiveProgress updates running stage liveDetail and changedFiles and ignores finished stages', () => {
  const job = {
    monitor: {
      stages: {
        backend: { status: 'running', provider: 'codex', changedFiles: null },
        plan: { status: 'done', provider: 'gemini' }
      }
    }
  };
  assert.equal(updateLiveProgress(job, 'backend', { liveDetail: 'กำลังแก้ไฟล์ app.js', liveAt: 1000 }), true);
  assert.equal(job.monitor.stages.backend.liveDetail, 'กำลังแก้ไฟล์ app.js');
  assert.equal(job.monitor.stages.backend.liveAt, 1000);
  // Same value is a no-op
  assert.equal(updateLiveProgress(job, 'backend', { liveDetail: 'กำลังแก้ไฟล์ app.js', liveAt: 2000 }), false);
  // Live changedFiles update triggers change
  assert.equal(updateLiveProgress(job, 'backend', { changedFiles: ['src/app.js'] }), true);
  assert.deepEqual(job.monitor.stages.backend.changedFiles, ['src/app.js']);
  // Finished stage is ignored
  assert.equal(updateLiveProgress(job, 'plan', { liveDetail: 'should ignore' }), false);
  assert.equal(job.monitor.stages.plan.liveDetail, undefined);
});

test('buildPipeline exposes providerId, model, timing, and liveDetail on nodes', () => {
  const pipeline = buildPipeline({
    monitorJob: {
      status: 'running',
      single: true,
      stages: [
        { key: 'plan', status: 'done', provider: 'gemini', model: 'gemini-3.8-flash', startedAt: 1000, endedAt: 51000 },
        { key: 'backend', status: 'running', provider: 'codex', model: 'gpt-5.3-codex', startedAt: 52000, liveDetail: 'กำลังแก้ไฟล์ app.py' }
      ]
    }
  });
  const planNode = pipeline.nodes.find(n => n.key === 'plan');
  const workNode = pipeline.nodes.find(n => n.key === 'backend');
  assert.equal(planNode.providerId, 'gemini');
  assert.equal(planNode.model, 'gemini-3.8-flash');
  assert.equal(planNode.endedAt - planNode.startedAt, 50000);
  assert.equal(workNode.providerId, 'codex');
  assert.equal(workNode.liveDetail, 'กำลังแก้ไฟล์ app.py');
});
