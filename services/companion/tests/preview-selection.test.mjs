import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {previewSettings, readSelection, rememberSelection} from '../dist/objects/preview-selection.js';
import {tempDir} from './support/temp.mjs';

const HASH = 'a'.repeat(64);

test('previewSettings always emits pauseBeforeLayers (including []) and round-trips through selection storage', async () => {
  const root = await tempDir('preview-selection-');

  const empty = previewSettings({quality: 'standard', strength: 'standard', copies: 1});
  assert.deepEqual(empty.pauseBeforeLayers, []);

  const cleared = previewSettings({quality: 'fine', strength: 'strong', copies: 2, pauseBeforeLayers: []});
  assert.deepEqual(cleared.pauseBeforeLayers, []);

  const sorted = previewSettings({quality: 'draft', strength: 'max', copies: 1, pauseBeforeLayers: [12, 5, 12]});
  assert.deepEqual(sorted.pauseBeforeLayers, [5, 12]);

  await rememberSelection(root, {
    scope: HASH,
    recipe: HASH,
    slice: HASH,
    controls: cleared,
    selected: [],
    profiles: {},
  });
  const loaded = await readSelection(root, HASH);
  assert.ok(loaded);
  assert.deepEqual(loaded.controls.pauseBeforeLayers, []);

  // Legacy saved selection without pauseBeforeLayers still parses cleanly.
  const legacyScope = 'b'.repeat(64);
  await mkdir(join(root, 'print-sheet'), {recursive: true});
  await writeFile(join(root, 'print-sheet', `${legacyScope}.json`), JSON.stringify({
    scope: legacyScope,
    recipe: HASH,
    slice: HASH,
    controls: {quality: 'standard', strength: 'standard', copies: 1},
    selected: [],
    profiles: {},
  }));
  const legacy = await readSelection(root, legacyScope);
  assert.ok(legacy);
  assert.equal(legacy.controls.pauseBeforeLayers, undefined);
});
