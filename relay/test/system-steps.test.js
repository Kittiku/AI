import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupSystemSteps } from '../src/systemSteps.js';

test('groupSystemSteps separates system steps and keeps main steps in order', () => {
  const events = [
    { title: 'วางแผน' }, { title: 'Git worktree' }, { title: 'ทดสอบ' }, { title: 'รีวิว' },
    { title: 'ส่งมอบ' }, { title: 'Merge' }, { title: 'อัปเดต Relay' }
  ];
  const { main, system } = groupSystemSteps(events);
  assert.deepEqual(main.map(item => item.event.title), ['วางแผน', 'ทดสอบ', 'รีวิว', 'ส่งมอบ']);
  assert.deepEqual(system.map(item => item.index), [1, 5, 6]);
});

test('groupSystemSteps handles empty or invalid input', () => {
  assert.deepEqual(groupSystemSteps(undefined), { main: [], system: [] });
  assert.deepEqual(groupSystemSteps([]).system, []);
  assert.equal(groupSystemSteps([{ title: 'ทดสอบ' }]).system.length, 0);
});
