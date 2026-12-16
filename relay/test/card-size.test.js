import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CARD_SIZE_THRESHOLDS, assessCardSize, matchScopePaths } from '../server/cards.js';

const KB = 1024;
const subtask = { role: 'backend', title: 'a', goal: 'b', files: [], acceptance: 'c' };

test('CARD_SIZE_THRESHOLDS exposes readable limits', () => {
  assert.equal(CARD_SIZE_THRESHOLDS.largeFileBytes, 100 * 1024);
  assert.ok(CARD_SIZE_THRESHOLDS.maxTotalScopeBytes > CARD_SIZE_THRESHOLDS.largeFileBytes);
});

test('matchScopePaths honours include and exclude, and returns [] without include', () => {
  const paths = ['relay/server/a.js', 'relay/src/b.jsx', 'relay/test/c.test.js', 'docs/x.md'];
  assert.deepEqual(matchScopePaths({ include: ['relay/server', 'relay/src/**'], exclude: ['relay/src/b.jsx'] }, paths), ['relay/server/a.js']);
  assert.deepEqual(matchScopePaths({ include: ['relay/**'] }, paths), paths.slice(0, 3));
  assert.deepEqual(matchScopePaths(undefined, paths), []);
  assert.deepEqual(matchScopePaths({ exclude: ['docs'] }, paths), []);
});

test('large file spanning backend and frontend warns with split advice', () => {
  const card = { scope: { include: ['relay/server/**', 'relay/src/**'] } };
  const { warnings, metrics } = assessCardSize(card, [
    { path: 'relay/server/index.js', size: 186 * KB },
    { path: 'relay/src/main.jsx', size: 184 * KB }
  ]);
  assert.equal(metrics.hasBackend, true);
  assert.equal(metrics.hasFrontend, true);
  assert.equal(metrics.hasSubtasks, false);
  assert.equal(metrics.largeFiles.length, 2);
  assert.equal(metrics.totalBytes, 370 * KB);
  assert.ok(warnings.length >= 3);
  assert.ok(warnings.some(text => text.includes('relay/server/index.js')));
  assert.ok(warnings.some(text => text.includes('backend') && text.includes('frontend') && text.includes('แยก')));
  assert.ok(warnings.some(text => text.includes('subtasks')));
});

test('card with subtasks does not get the "define subtasks" advice', () => {
  const card = { scope: { include: ['relay/**'] }, subtasks: [subtask] };
  const { warnings, metrics } = assessCardSize(card, [
    { path: 'relay/server/index.js', size: 186 * KB },
    { path: 'relay/src/main.jsx', size: 10 * KB }
  ]);
  assert.equal(metrics.hasSubtasks, true);
  assert.ok(warnings.length > 0);
  assert.ok(warnings.every(text => !text.includes('กำหนด subtasks')));
});

test('small card has no warnings; test files count for neither side', () => {
  const small = assessCardSize({ scope: { include: ['relay/server/cards.js'] } }, [{ path: 'relay/server/cards.js', size: 10 * KB }]);
  assert.deepEqual(small.warnings, []);
  const withTest = assessCardSize({ scope: { include: ['relay/**'] } }, [
    { path: 'relay/server/cards.js', size: KB },
    { path: 'relay/test/ui.test.jsx', size: KB }
  ]);
  assert.deepEqual(withTest.warnings, []);
  assert.equal(withTest.metrics.hasFrontend, false);
});

test('card without scope does not throw and has no warnings', () => {
  for (const card of [{}, { scope: {} }, { scope: { include: [] } }, undefined]) {
    const { warnings, metrics } = assessCardSize(card, []);
    assert.deepEqual(warnings, []);
    assert.equal(metrics.fileCount, 0);
  }
  assert.deepEqual(assessCardSize({}, undefined).warnings, []);
});

test('a file counts for one side only, so nested paths do not look cross-side', () => {
  const card = { scope: { include: ['**'] } };
  for (const file of ['backend/src/app.js', 'server/src/index.ts', 'api/src/routes.js']) {
    const { metrics, warnings } = assessCardSize(card, [{ path: file, size: 1024 }]);
    assert.equal(metrics.hasBackend, true, file);
    assert.equal(metrics.hasFrontend, false, file);
    assert.deepEqual(warnings, [], file);
  }
});
