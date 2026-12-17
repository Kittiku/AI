import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactPlanForEdit, sanitizePlanScope } from '../server/pipeline.js';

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
