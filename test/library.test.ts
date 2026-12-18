import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distinguish, projectTitle } from '../src/library';

test('same-title projects have stable, readable choices after sorting without altering their source paths', () => {
  const item = (path: string, revision: number) => ({
    path,
    kind: 'rig' as const,
    name: '素描',
    revision,
    detail: '原画',
    updated: '',
  });
  const left = item('opaque-b', 3),
    right = item('opaque-a', 3);
  distinguish([left, right]);
  assert.notEqual(left.name, right.name);
  const reverse = [item('opaque-a', 3), item('opaque-b', 3)];
  distinguish(reverse);
  assert.equal(reverse[1].name, left.name);
  assert.equal(left.path, 'opaque-b');
  assert.doesNotMatch(left.name, /opaque/);
  const original = item('original', 1),
    edit = item('edit', 4);
  distinguish([edit, original]);
  assert.equal(original.name, edit.name);
  assert.notEqual(original.detail, edit.detail);
  assert.equal(projectTitle('AI-faed421b.svg'), '分层原画');
  assert.equal(projectTitle('A3.改稿.psd'), 'A3.改稿');
});
