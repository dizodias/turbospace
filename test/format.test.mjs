import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBytes } from '../cleaners/format.mjs';

test('formatBytes keeps small values in bytes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
});

test('formatBytes scales to KB, MB and GB', () => {
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 ** 2 * 12.34), '12.3 MB');
  assert.equal(formatBytes(1024 ** 3 * 2.5), '2.50 GB');
});

test('formatBytes treats invalid input as zero', () => {
  assert.equal(formatBytes(undefined), '0 B');
  assert.equal(formatBytes('not a number'), '0 B');
  assert.equal(formatBytes('2048'), '2.0 KB');
});
