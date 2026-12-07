import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  dirSize,
  emptyDirContentsDetailed,
  inUseNote,
  removePathDetailed,
} from '../cleaners/measure.mjs';

let root;

function write(rel, bytes) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.alloc(bytes));
  return full;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'turbospace-test-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('dirSize sums files recursively', async () => {
  write('a.bin', 100);
  write('nested/b.bin', 250);
  write('nested/deeper/c.bin', 50);
  assert.equal(await dirSize(root), 400);
});

test('dirSize returns 0 for missing or empty paths', async () => {
  assert.equal(await dirSize(path.join(root, 'missing')), 0);
  assert.equal(await dirSize(''), 0);
  assert.equal(await dirSize(root), 0);
});

test('dirSize stops counting at maxFiles', async () => {
  for (let i = 0; i < 5; i += 1) write(`f${i}.bin`, 10);
  assert.equal(await dirSize(root, { maxFiles: 2 }), 20);
});

test('emptyDirContentsDetailed empties the folder but keeps it', async () => {
  write('cache/x.bin', 300);
  write('cache/sub/y.bin', 200);
  const target = path.join(root, 'cache');
  const logs = [];

  const result = await emptyDirContentsDetailed(target, (m) => logs.push(m));

  assert.equal(result.freed, 500);
  assert.equal(result.inUse, 0);
  assert.ok(fs.existsSync(target), 'folder itself must be kept');
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(logs.length, 1);
});

test('removePathDetailed removes a folder and reports freed bytes', async () => {
  write('old/a.bin', 128);
  const target = path.join(root, 'old');

  const result = await removePathDetailed(target);

  assert.equal(result.freed, 128);
  assert.equal(fs.existsSync(target), false);
});

test('removePathDetailed skips paths that do not exist', async () => {
  const logs = [];
  const result = await removePathDetailed(path.join(root, 'nope'), (m) => logs.push(m));
  assert.deepEqual(result, { freed: 0, inUse: 0 });
  assert.match(logs[0], /nope/);
});

test('inUseNote pluralizes and stays empty when nothing is locked', () => {
  assert.equal(inUseNote(0), '');
  assert.match(inUseNote(1), /1 arquivo em uso/);
  assert.match(inUseNote(3), /3 arquivos em uso/);
});
