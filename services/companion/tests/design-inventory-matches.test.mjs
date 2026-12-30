import assert from 'node:assert/strict';
import test from 'node:test';
import {compactStock, designInventory, matchLoadedSpares} from '../dist/touchup/touchup.js';

test('matchLoadedSpares validates MCP feed_classes matches and fails open on legacy MCPs', async () => {
  const loaded = [
    {slot: 28, material: 'PETG', filamentId: 'GFG99', colour: '#FFFFFF80', opacity: 'translucent', nameSource: 'manual'},
    {slot: 33, material: 'TPU', name: 'Gray TPU for AMS', filamentId: 'GFU02', colour: '#939393', nameSource: 'rfid', profileSource: 'rfid'},
  ];
  const spares = [
    {material: 'PETG', name: 'Inland PETG Translucent Clear', vendor: 'Inland', filamentId: 'GFG99', colour: '#FFFFFF80', opacity: 'translucent'},
    {material: 'TPU-AMS', name: 'Bambu Lab TPU for AMS Gray (53102)', vendor: 'Bambu Lab', filamentId: 'GFU02', colour: '#939393'},
  ];

  let seenArgs;
  const client = {
    hasTool: name => name === 'cad_materials',
    async callTool(_name, args) {
      seenArgs = args;
      return {structuredContent: {status: 'feed_classes', indices: [[0], [1]], matches: [0, 1]}};
    },
  };
  const matches = await matchLoadedSpares(client, loaded, spares);
  assert.deepEqual(matches, [0, 1]);
  assert.equal(seenArgs.compatibility.loaded[0].colour, '#FFFFFF80');
  assert.equal(seenArgs.compatibility.sparesOnHand[1].filamentId, 'GFU02');

  // Duplicate target in MCP response is rejected to null
  const dupClient = {
    hasTool: () => true,
    async callTool() {
      return {structuredContent: {status: 'feed_classes', indices: [[0], [0]], matches: [0, 0]}};
    },
  };
  assert.deepEqual(await matchLoadedSpares(dupClient, loaded, spares), [null, null]);

  // Legacy MCP without matches field fails open to undefined
  const legacyClient = {
    hasTool: () => true,
    async callTool() {
      return {structuredContent: {status: 'feed_classes', indices: [[0], [1]]}};
    },
  };
  assert.equal(await matchLoadedSpares(legacyClient, loaded, spares), undefined);
});

test('designInventory removes display-matched loaded rolls from sparesOnHand without granting lab calibration identity', () => {
  const observation = {
    test: 'creep', source: 'balance', conditions: '23 C', recordedAt: '2026-12-28T00:00:00Z',
    count: 3, summary: 'Hold 3 N', limits: 'Bench only', recordId: 'rec-1',
  };
  const printer = {
    inventory: 'reported',
    loaded: [
      {slot: 28, material: 'PETG', filamentId: 'GFG99', colour: '#FFFFFF80', opacity: 'translucent', nameSource: 'manual'},
      {slot: 33, material: 'TPU', name: 'Gray TPU for AMS', filamentId: 'GFU02', colour: '#939393', nameSource: 'rfid', profileSource: 'rfid'},
      {slot: 249, material: 'TPU', filamentId: 'GFU03', colour: '#56B7E6', profileSource: 'rfid'},
    ],
  };
  const spares = [
    {material: 'PETG', name: 'Inland PETG Translucent Clear', vendor: 'Inland', filamentId: 'GFG99', colour: '#FFFFFF80', opacity: 'translucent', observations: [observation]},
    {material: 'TPU-AMS', name: 'Bambu Lab TPU for AMS Gray (53102)', vendor: 'Bambu Lab', filamentId: 'GFU02', colour: '#939393', observations: [observation]},
    {material: 'TPU 90A', name: 'Bambu TPU 90A Sky Blue', vendor: 'Bambu Lab', filamentId: 'GFU03', colour: '#66C7FF'},
    {material: 'PLA', name: 'Unloaded Spare PLA', vendor: 'Inland', filamentId: 'GFL99', colour: '#224466'},
  ];

  // Slots 28 -> spare 0, 33 -> spare 1, 249 -> null (different colour #56B7E6 vs #66C7FF)
  const result = designInventory(printer, spares, [0, 1, null]);

  // Only truly unloaded spares remain in sparesOnHand (spares 2 and 3)
  assert.equal(result.sparesOnHand.length, 2);
  assert.deepEqual(result.sparesOnHand.map(s => s.name), ['Bambu TPU 90A Sky Blue', 'Unloaded Spare PLA']);

  // Unnamed slot 28 gets display name/vendor only — NEVER observations or linked:true
  assert.equal(result.printer.loaded[0].name, 'Inland PETG Translucent Clear');
  assert.equal(result.printer.loaded[0].vendor, 'Inland');
  assert.equal(result.printer.loaded[0].observations, undefined);
  assert.equal(result.printer.loaded[0].linked, undefined);

  // Named RFID slot 33 keeps its RFID name — NEVER observations or linked:true
  assert.equal(result.printer.loaded[1].name, 'Gray TPU for AMS');
  assert.equal(result.printer.loaded[1].observations, undefined);
  assert.equal(result.printer.loaded[1].linked, undefined);

  // Compact stock also excludes matched loaded rolls from sparesOnHand
  const compact = compactStock(result);
  assert.deepEqual(compact.sparesOnHand.map(s => s.name), ['Bambu TPU 90A Sky Blue', 'Unloaded Spare PLA']);
});

test('designInventory preserves distinct physical duplicates when displayMatches is null', () => {
  const printer = {
    inventory: 'reported',
    loaded: [{slot: 36, material: 'PLA', name: 'Inland Silk Pink', filamentId: 'GFL96', colour: '#F26C95'}],
  };
  const spares = [
    {material: 'PLA', name: 'Inland Silk Pink', vendor: 'Inland', filamentId: 'GFL96', colour: '#F26C95'},
    {material: 'PLA', name: 'Inland Silk Pink', vendor: 'Inland', filamentId: 'GFL96', colour: '#F26C95'},
  ];
  const result = designInventory(printer, spares, [null]);
  assert.equal(result.sparesOnHand.length, 1);
  assert.equal(result.sparesOnHand[0].name, 'Inland Silk Pink');
});
