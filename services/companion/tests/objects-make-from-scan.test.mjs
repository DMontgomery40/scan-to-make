import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir, readFile, readdir, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {createObjectRoutes, publicObject} from '../dist/objects/http.js';
import {fitBrief} from '../dist/objects/fit.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {tempDir} from './support/temp.mjs';

// "Make something else from this scan" (things-and-versions design §3.3, slice 3): David scanned a Leatherman, the app
// made a copy project, and what he wants is a case for it. A new project is seeded with a copy of the scan; no rescan.

const STL = 'solid m\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid m\n';

/** `replies`: what each pass's worker answers, in order (a question, say); a model ("Made.") once they run out. */
async function fixture(t, {denied = [], replies = []} = {}) {
  const root = await tempDir('objects-make-from-scan-');
  const store = new ObjectStore(join(root, 'objects'));
  const inputs = [];
  const runTouchup = async input => {
    inputs.push(input);
    const out = join(root, 'pass', String(inputs.length)); await mkdir(out, {recursive: true});
    await writeFile(join(out, 'touched.stl'), STL); await writeFile(join(out, 'front.png'), 'png');
    // Each step of a real conversation happens at its own time.
    await new Promise(r => setTimeout(r, 3));
    const reply = replies.shift() ?? {status: 'done', summary: 'Made.'};
    return {...(reply.status === 'done' ? {model: join(out, 'touched.stl')} : {}), renders: [join(out, 'front.png')], checkpoints: [],
      stats: {seconds: 1, toolCalls: 1}, passDir: join(root, 'pass', String(inputs.length)), ...reply};
  };
  const events = [];
  const service = new ObjectService({store, runTouchup, stlInfo: async () => [60, 40, 20], claudePath: '/c',
    handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, events: {emit: async draft => { events.push(draft); }}});
  const routes = createObjectRoutes(service);
  const scopes = [];
  const server = createServer(async (request, response) => {
    const authorize = async scope => { scopes.push(scope); if (denied.includes(scope)) { const e = new Error('forbidden'); e.name = 'RemoteAuthFailure'; throw e; } };
    try { await routes.handle(request, response, authorize, name => request.headers[name]); }
    catch (error) { response.statusCode = error.name === 'RemoteAuthFailure' ? 403 : 500; response.end(JSON.stringify({error: {code: String(error.message)}})); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const response = await fetch(base + path, {method, headers: {'content-type': 'application/json'}, ...(body !== undefined ? {body: JSON.stringify(body)} : {})});
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch {}
    return {status: response.status, json};
  };
  return {call, scopes, service, store, events, inputs, base};
}

/** A finished copy project with a Mac-rebuilt scan, its phone preview, photos, capture frames and checked sizes: the Leatherman. */
async function leatherman(service, store) {
  const project = await service.create('Copy this. Level the bottom.', 'copy');
  const dir = store.dir(project.id);
  await mkdir(join(dir, 'scan'), {recursive: true}); await mkdir(join(dir, 'photos'), {recursive: true}); await mkdir(join(dir, 'capture'), {recursive: true});
  await writeFile(join(dir, 'scan', 'scan.usdz'), 'the leatherman, rebuilt on the Mac');
  await writeFile(join(dir, 'scan', 'phone-preview.usdz'), 'the phone preview');
  await writeFile(join(dir, 'photos', 'side.jpg'), 'a side photo');
  await writeFile(join(dir, 'capture', '0001.heic'), 'frame 1'); await writeFile(join(dir, 'capture', '0002.heic'), 'frame 2');
  await store.update(project.id, o => ({...o, scan: 'scan.usdz', scanSource: 'mac', photos: ['side.jpg'], capture: ['0001.heic', '0002.heic'],
    checkedSizes: [{label: 'Closed length', mm: 115, certainty: 'confirmed'}]}));
  await service.start(project.id); await service.settled(project.id);
  return service.setProjectSettings(project.id, {title: 'Leatherman Wave+ replica'});
}

async function until(read, done, what) {
  for (let tries = 0; tries < 200; tries++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('a copy project\'s scan makes a new fit project with its own copy of the scan, photos, capture and checked sizes', async t => {
  const {call, scopes, service, store, events, inputs} = await fixture(t);
  const source = await leatherman(service, store);
  const sourceBefore = await store.get(source.id);
  scopes.length = 0;
  const made = await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'fit', instructions: 'A belt case for it', fit: {sizeSource: 'scan'}});
  assert.equal(made.status, 201);
  assert.deepEqual(scopes, ['captures:import'], 'the scope New already uses to create projects');
  const created = made.json.object;
  assert.notEqual(created.id, source.id);
  assert.equal(created.kind, 'fit');
  assert.equal(created.instructions, 'A belt case for it');
  assert.deepEqual(created.fit, {sizeSource: 'scan'});
  assert.deepEqual(created.scanFrom, {id: source.id, title: 'Leatherman Wave+ replica'}, 'the new page can say where its scan came from');
  // It appears at once and says what it is waiting for, never as an empty draft.
  assert.equal(created.state, 'touching-up');
  assert.equal(created.progress, 'Bringing over the scan from “Leatherman Wave+ replica”.');
  assert.match(created.status.text, /Bringing over the scan from “Leatherman Wave\+ replica”/);
  assert.ok(events.some(e => e.type === 'project.updated' && e.projectId === created.id && e.data.keys.includes('created')));

  const ready = await until(() => store.get(created.id), o => o.state === 'ready', 'the new project\'s pass');
  assert.equal(ready.scan, 'scan.usdz');
  assert.equal(ready.scanSource, 'mac', 'the Mac\'s rebuild is reused, never rebuilt again');
  assert.deepEqual(ready.photos, ['side.jpg']);
  assert.deepEqual(ready.capture, ['0001.heic', '0002.heic']);
  assert.deepEqual(ready.checkedSizes, [{label: 'Closed length', mm: 115, certainty: 'confirmed'}]);
  assert.equal(ready.progress, undefined);
  const dir = store.dir(created.id);
  assert.equal(await readFile(join(dir, 'scan', 'scan.usdz'), 'utf8'), 'the leatherman, rebuilt on the Mac');
  assert.equal(await readFile(join(dir, 'scan', 'phone-preview.usdz'), 'utf8'), 'the phone preview');
  assert.deepEqual((await readdir(join(dir, 'capture'))).sort(), ['0001.heic', '0002.heic']);
  // The fit pass designs from the scan as the thing to fit, with the person's words.
  const pass = inputs.at(-1);
  assert.equal(pass.kind ?? 'fit', 'fit');
  assert.match(JSON.stringify(pass), /A belt case for it/);

  // The source is unchanged and still there.
  assert.deepEqual(await store.get(source.id), sourceBefore);

  // Nothing is shared: deleting the source leaves the new project whole, and it still runs a full pass.
  await service.delete(source.id);
  assert.equal(await readFile(join(dir, 'scan', 'scan.usdz'), 'utf8'), 'the leatherman, rebuilt on the Mac');
  const changed = await service.correct(created.id, 'Make the belt loop wider.');
  assert.ok(changed);
  const again = await until(() => store.get(created.id), o => o.state === 'ready' && o.passes.length === 2, 'a second pass after the source is gone');
  assert.equal(again.scan, 'scan.usdz');
});

test('deleting the new project leaves the source and its scan whole', async t => {
  const {call, service, store} = await fixture(t);
  const source = await leatherman(service, store);
  const created = (await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'copy', instructions: 'Copy it again, thinner.'})).json.object;
  await until(() => store.get(created.id), o => o.state === 'ready', 'the copy');
  await service.delete(created.id);
  assert.equal(await readFile(join(store.dir(source.id), 'scan', 'scan.usdz'), 'utf8'), 'the leatherman, rebuilt on the Mac');
  assert.equal((await store.get(source.id)).scan, 'scan.usdz');
});

test('a project with no scan is refused plainly, and so is a fit with no words', async t => {
  const {call, service, store} = await fixture(t);
  const words = await service.create('A hook for a 25 mm handle.', 'fit');
  const refused = await call('POST', `/v1/objects/${words.id}/make-from-scan`, {kind: 'fit', instructions: 'A case'});
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error.message, 'This project has no scan to make something from.');
  const source = await leatherman(service, store);
  const wordless = await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'fit'});
  assert.equal(wordless.status, 409);
  assert.equal(wordless.json.error.message, 'Say what it should hold, mount or adapt to.');
  assert.equal((await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'published'})).status, 400);
  assert.equal((await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'copy', id: source.id})).status, 400);
  assert.equal((await service.list()).length, 2, 'no project is made by a refusal');
});

test('without the create scope nothing is made', async t => {
  const {call, service, store} = await fixture(t, {denied: ['captures:import']});
  const source = await leatherman(service, store);
  assert.equal((await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'copy'})).status, 403);
  assert.equal((await service.list()).length, 1);
});

test('the Mac app makes one through the control socket, and a source deleted before its files came says so and Try Again explains', async t => {
  const {service, store} = await fixture(t);
  const source = await leatherman(service, store);
  const dispatch = createControlDispatcher({objects: service});
  const made = await dispatch('objects.makeFromScan', {id: source.id, kind: 'fit', instructions: 'A belt case for it'});
  assert.equal(made.object.scanFrom.id, source.id);
  assert.ok(made.object.directory, 'the Mac app gets the folder, as for every project');
  await until(() => store.get(made.object.id), o => o.state === 'ready', 'the fit');

  // A project whose files never came (a restart halfway): Try Again brings them, or says plainly why it can't.
  const orphan = await store.create('Another case', 'fit');
  await store.update(orphan.id, o => ({...o, state: 'failed', failure: 'interrupted when your Mac restarted the app', scanFrom: {id: source.id, title: 'Leatherman Wave+ replica'}}));
  const retried = await service.start(orphan.id);
  assert.equal(retried.progress, 'Bringing over the scan from “Leatherman Wave+ replica”.');
  await until(() => store.get(orphan.id), o => o.state === 'ready', 'the retried copy');
  assert.equal((await store.get(orphan.id)).scan, 'scan.usdz');

  const gone = await store.create('A third case', 'fit');
  await store.update(gone.id, o => ({...o, state: 'failed', failure: 'interrupted when your Mac restarted the app', scanFrom: {id: '00000000-0000-4000-8000-000000000000', title: 'Old Leatherman'}}));
  await service.start(gone.id);
  const failed = await until(() => store.get(gone.id), o => o.state === 'failed' && !o.progress, 'the refusal');
  assert.equal(failed.failure, '“Old Leatherman” has been deleted, so its scan can’t be brought over. Scan the object again.');
});

test('the Mac and Linux make a fit through the control socket with how its size is settled, as the iPhone does', async t => {
  const {service, store, inputs} = await fixture(t);
  const source = await leatherman(service, store);
  const dispatch = createControlDispatcher({objects: service});
  // The Mac's and Linux's seeded New Project send "Use scan" unless the person chooses otherwise.
  const byScan = await dispatch('objects.makeFromScan', {id: source.id, kind: 'fit', instructions: 'A belt case for it', fit: {sizeSource: 'scan'}});
  assert.deepEqual(byScan.object.fit, {sizeSource: 'scan'});
  await until(() => store.get(byScan.object.id), o => o.state === 'ready', 'the fit by the scan');
  assert.deepEqual((await store.get(byScan.object.id)).fit, {sizeSource: 'scan'});
  const measured = {sizeSource: 'measured', measured: [{id: 'longest', label: 'longest side', mm: 115.5}]};
  const byHand = await dispatch('objects.makeFromScan', {id: source.id, kind: 'fit', instructions: 'A sheath', fit: measured});
  assert.deepEqual(byHand.object.fit, measured);
  await until(() => store.get(byHand.object.id), o => o.state === 'ready', 'the measured fit');
  assert.match(JSON.stringify(inputs.at(-1)), /115\.5/, 'the pass is told the measured size');
  await assert.rejects(dispatch('objects.makeFromScan', {id: source.id, kind: 'fit', instructions: 'A sheath', fit: {sizeSource: 'measured'}}));
});

test('a message\'s unsent photos stay with the source: the new project gets only its evidence', async t => {
  const {call, service, store} = await fixture(t);
  const source = await leatherman(service, store);
  // Uploaded for a change not yet asked: the source's next pass would not use it, and neither may the new project.
  await service.addPhoto(source.id, 'for-a-message.jpg', Buffer.from('unrelated'), true);
  assert.deepEqual((await store.get(source.id)).pendingPhotos, ['for-a-message.jpg']);
  const created = (await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'fit', instructions: 'A belt case for it', fit: {sizeSource: 'scan'}})).json.object;
  const ready = await until(() => store.get(created.id), o => o.state === 'ready', 'the new project');
  assert.deepEqual(ready.photos, ['side.jpg']);
  assert.deepEqual(await readdir(join(store.dir(created.id), 'photos')), ['side.jpg']);
  assert.deepEqual((await store.get(source.id)).pendingPhotos, ['for-a-message.jpg'], 'the source keeps it for its message');
});

test('a scan whose phone sent its preview but not yet every photo is refused until it has all arrived', async t => {
  const {call, service, store} = await fixture(t);
  const project = await service.create();
  const dir = store.dir(project.id);
  await mkdir(join(dir, 'scan'), {recursive: true}); await mkdir(join(dir, 'capture'), {recursive: true});
  await writeFile(join(dir, 'scan', 'scan.usdz'), 'the phone preview');
  await writeFile(join(dir, 'capture', '0001.heic'), 'frame 1');
  // The phone declared its walk-around and uploaded its preview, then went away before /start.
  await store.update(project.id, o => ({...o, scan: 'scan.usdz', scanSource: 'phone-preview', capture: ['0001.heic'],
    captureDeclared: {source: 'object-capture', images: ['0001.heic', '0002.heic']}}));
  const refused = await call('POST', `/v1/objects/${project.id}/make-from-scan`, {kind: 'copy'});
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error.message, 'This scan is still arriving from the phone that recorded it. Finish sending it from that phone, then make something from it.');
  assert.equal((await service.list()).length, 1, 'no project is made by a refusal');

  // Try Again on a project already made from it (before this check) refuses the same way rather than designing from the preview.
  const orphan = await store.create(undefined, 'copy');
  await store.update(orphan.id, o => ({...o, state: 'failed', scanFrom: {id: project.id, title: 'Scan'}}));
  await service.start(orphan.id);
  const failed = await until(() => store.get(orphan.id), o => o.state === 'failed' && !o.progress, 'the refusal on Try Again');
  assert.match(failed.failure, /still arriving from the phone/);
  assert.equal(failed.scan, undefined);
});

test('Copy this object with no words keeps an imported scan with no photos as the model', async t => {
  const {call, service, store, inputs} = await fixture(t);
  // A project made from an imported STL and a description: no photos and no capture frames.
  const source = await service.create('Print this bracket as it is.', 'copy');
  await mkdir(join(store.dir(source.id), 'scan'), {recursive: true});
  await writeFile(join(store.dir(source.id), 'scan', 'scan.stl'), STL);
  await store.update(source.id, o => ({...o, scan: 'scan.stl'}));
  await service.start(source.id); await service.settled(source.id);
  const passesBefore = inputs.length;
  const made = await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'copy'});
  assert.equal(made.status, 201);
  const ready = await until(() => store.get(made.json.object.id), o => o.state === 'ready' || o.state === 'failed', 'the copy');
  assert.equal(ready.state, 'ready', ready.failure);
  assert.equal(ready.instructions, undefined, 'the source\'s words are not carried over');
  assert.ok(ready.current?.model, 'the scan is the model');
  assert.equal(inputs.length, passesBefore, 'kept as it is, never touched up');
});

// Every source below is made through the routes the person uses (New, the Mac's questions answered in words, Ask for
// changes), so its object.json has the shape production writes: a question lives on the pass that asked it and the
// project's `ask`, its answer is the person's bare message, and the two meet only in the answering pass's note
// (`Answer to "…": …`).

const tick = () => new Promise(r => setTimeout(r, 3));
const MEASURED = {sizeSource: 'measured', measured: [{id: 'width', label: 'Width', mm: 75.1}, {id: 'height', label: 'Height', mm: 158}]};

/** A project with a scan, made from the person's words (and a fit's sizes), and its first pass run. */
async function scanned(service, store, words, kind = 'fit', fit) {
  const project = await service.create(words, kind, undefined, fit);
  const dir = store.dir(project.id);
  await mkdir(join(dir, 'scan'), {recursive: true});
  await writeFile(join(dir, 'scan', 'scan.usdz'), 'the phone, scanned');
  await store.update(project.id, o => ({...o, scan: 'scan.usdz'}));
  await tick();
  await service.start(project.id); await service.settled(project.id);
  return service.setProjectSettings(project.id, {title: 'Phone mount'});
}

/** Two questions answered in words (the second asked by the pass that read the first answer), then a change. */
const QUESTIONS = [
  {status: 'needs_closeup', summary: 'I need one detail before I can finish.', ask: {question: 'Is there a case on the phone?'}},
  {status: 'needs_closeup', summary: 'One more thing.', ask: {question: 'Should the cable pass under the mount?'}},
  {status: 'done', summary: 'Made the mount.'},
];
async function talkedThrough(service, store, fit = MEASURED) {
  const source = await scanned(service, store, 'A mount for my phone.', 'fit', fit);
  await tick(); await service.answerCloseup(source.id, {text: 'Yes'}); await service.settled(source.id);
  await tick(); await service.answerCloseup(source.id, {text: 'Yes'}); await service.settled(source.id);
  await tick(); await service.correct(source.id, 'Make it thinner.'); await service.settled(source.id);
  return store.get(source.id);
}
const CONVERSATION = [
  ['you', 'A mount for my phone.'],
  ['app', 'I need one detail before I can finish.'],
  ['app', 'Is there a case on the phone?'],
  ['you', 'Yes'],
  ['app', 'One more thing.'],
  ['app', 'Should the cable pass under the mount?'],
  ['you', 'Yes'],
  ['app', 'Made the mount.'],
  ['you', 'Make it thinner.'],
  ['app', 'Made it thinner.'],
];
const said = history => history.items.map(item => [item.who, item.text]);
/** The conversation lines of a worker's brief, as [who, text]. */
const briefLines = brief => brief.split('\n').map(line => /^\S+ · (Person|Counterpart): (.*)$/.exec(line)).filter(Boolean)
  .map(match => [match[1] === 'Person' ? 'you' : 'app', match[2]]);

test('a new project carries each question the source asked with its answer, the request as typed and its sizes as measured', async t => {
  const {service, store, inputs} = await fixture(t, {replies: [...QUESTIONS, {status: 'done', summary: 'Made it thinner.'}]});
  const source = await talkedThrough(service, store);
  assert.deepEqual(source.passes.slice(0, 2).map(pass => pass.question), ['Is there a case on the phone?', 'Should the cable pass under the mount?'],
    'the passes that asked keep their questions');
  const before = await store.get(source.id);
  const made = await service.makeFromScan(source.id, {kind: 'copy', instructions: 'Add a swivel.'});
  const ready = await until(() => store.get(made.id), o => o.state === 'ready', 'the inherited project');
  assert.deepEqual(said(ready.inherited), CONVERSATION);
  assert.deepEqual(ready.inherited.from, {id: source.id, title: 'Phone mount'});
  const times = ready.inherited.items.map(item => item.at);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'in the order it was said');
  assert.deepEqual(ready.inherited.fit, MEASURED, 'the sizes the person measured travel, as measured');
  // The worker reads the same conversation, then the new request.
  const brief = inputs.at(-1).instructions;
  assert.deepEqual(briefLines(brief), CONVERSATION);
  assert.match(brief, /Sizes the person measured on the real object for “Phone mount”: Width 75\.1 mm, Height 158 mm\. Treat these as measured\./);
  assert.ok(brief.indexOf('Treat these as measured.') < brief.indexOf('Add a swivel.'), brief);
  assert.doesNotMatch(brief, /Fit brief:|Do not print a copy/, 'the source\'s directions are not the new request\'s');
  // A snapshot: the source is untouched, and deleting it changes nothing here. Every client reads it as stored.
  assert.deepEqual(await store.get(source.id), before);
  await service.delete(source.id);
  assert.deepEqual((await store.get(made.id)).inherited, ready.inherited);
  assert.deepEqual(publicObject(await store.get(made.id)).inherited, ready.inherited);
});

test('a question saved before passes kept it is recovered from its answer\'s note, and the open one from the project\'s ask', async t => {
  const {service, store} = await fixture(t, {replies: [...QUESTIONS,
    {status: 'needs_closeup', summary: 'Before I make it thinner:', ask: {question: 'How thin can the back be?'}}]});
  const asked = await talkedThrough(service, store);
  assert.equal(asked.state, 'needs-closeup');
  // As every project saved before Nov 11 is: no pass names its question.
  await store.update(asked.id, o => ({...o, passes: o.passes.map(({question: _question, ...pass}) => pass)}));
  const source = await store.get(asked.id);
  assert.ok(source.passes.every(pass => pass.question === undefined));
  // The second answer's note repeats the first answer's line, and both answers are "Yes".
  assert.match(source.passes[2].note, /^Answer to "Is there a case on the phone\?": Yes\nAnswer to "Should the cable pass under the mount\?": Yes$/);
  const made = await service.makeFromScan(source.id, {kind: 'copy', instructions: 'Add a swivel.'});
  const ready = await until(() => store.get(made.id), o => o.state === 'ready', 'the inherited project');
  assert.deepEqual(said(ready.inherited), [...CONVERSATION.slice(0, 9), ['app', 'Before I make it thinner:'], ['app', 'How thin can the back be?']]);
});

test('a request saved with the brief a client once appended is carried as the person\'s words, and its sizes as measured', async t => {
  const {service, store, inputs} = await fixture(t);
  const made0 = await scanned(service, store, 'A mount for my phone.', 'fit');
  // The phone and Android appended this block to the request until Nov 10; older projects still hold it.
  await store.update(made0.id, o => ({...o, instructions: `A mount for my phone.\n\n${fitBrief(MEASURED)}`, fit: undefined}));
  const source = await store.get(made0.id);
  assert.equal(source.fit, undefined);
  const made = await service.makeFromScan(source.id, {kind: 'copy', instructions: 'Copy it, thinner.'});
  const ready = await until(() => store.get(made.id), o => o.state === 'ready', 'the inherited project');
  assert.deepEqual(ready.inherited.items[0], {at: source.createdAtMs, who: 'you', text: 'A mount for my phone.'});
  assert.ok(ready.inherited.items.every(item => !item.text.includes('Fit brief')), 'the machine\'s block is not the person\'s words');
  assert.deepEqual(ready.inherited.fit, {sizeSource: 'measured', measured: [{id: 'Width', label: 'Width', mm: 75.1}, {id: 'Height', label: 'Height', mm: 158}]});
  const brief = inputs.at(-1).instructions;
  assert.doesNotMatch(brief, /Fit brief:/);
  assert.match(brief, /Width 75\.1 mm, Height 158 mm\. Treat these as measured\./);
});

test('a note sent again before any result came back is carried once', async t => {
  const {service, store, inputs} = await fixture(t);
  const made0 = await scanned(service, store, 'A mount for my phone.', 'fit');
  // The stored shape of a real project on Nov 10 (notes-once.test.mjs, board X67): one note sent three times before a
  // note carried its sender's id, because its pass failed twice; each copy has its own pass.
  const at = Date.now() + 1000;
  const note = (id, atMs) => ({id, atMs, text: 'Make it wider.', photos: []});
  const pass = (startedAtMs, status, messageId) => ({startedAtMs, endedAtMs: startedAtMs + 100, status, trigger: 'changes', messageId, note: 'Make it wider.',
    ...(status === 'done' ? {summary: 'Made it wider.'} : {})});
  await store.update(made0.id, o => ({...o, messages: [note('m2', at), note('m3', at + 660_000), note('m4', at + 900_000)],
    passes: [...o.passes, pass(at + 10, 'failed', 'm2'), pass(at + 660_010, 'failed', 'm3'), pass(at + 900_010, 'done', 'm4')]}));
  const source = await store.get(made0.id);
  assert.equal(source.messages.length, 3, 'the record keeps every send');
  const made = await service.makeFromScan(source.id, {kind: 'copy', instructions: 'Add a swivel.'});
  const ready = await until(() => store.get(made.id), o => o.state === 'ready', 'the inherited project');
  assert.deepEqual(said(ready.inherited), [['you', 'A mount for my phone.'], ['app', 'Made.'], ['you', 'Make it wider.'], ['app', 'Made it wider.']]);
  assert.equal(ready.inherited.items[2].at, at, 'when it was first sent');
  assert.equal(inputs.at(-1).instructions.split('Make it wider.').length - 1, 1, 'the worker is told once');
});

test('Duplicate carries the source conversation, and a change asked of the copy reads it', async t => {
  const {service, store, inputs} = await fixture(t, {replies: [...QUESTIONS, {status: 'done', summary: 'Made it thinner.'}]});
  const source = await talkedThrough(service, store);
  const copy = await service.duplicate(source.id);
  assert.deepEqual(copy.inherited.from, {id: source.id, title: 'Phone mount'});
  assert.deepEqual(said(copy.inherited), CONVERSATION);
  assert.deepEqual(copy.inherited.fit, MEASURED);
  await service.correct(copy.id, 'Make it wider.'); await service.settled(copy.id);
  const brief = inputs.at(-1).instructions;
  assert.deepEqual(briefLines(brief), CONVERSATION);
  assert.match(brief, /project this came from: “Phone mount”/);
});

test('a project made from one that was itself made from another says which project each part was said in', async t => {
  const {service, store, inputs} = await fixture(t, {replies: [...QUESTIONS, {status: 'done', summary: 'Made it thinner.'}]});
  const first = await talkedThrough(service, store);
  const second = await service.makeFromScan(first.id, {kind: 'fit', instructions: 'Add a swivel.'});
  await until(() => store.get(second.id), o => o.state === 'ready', 'the second generation');
  await service.setProjectSettings(second.id, {title: 'Swivel mount'});
  const third = await service.makeFromScan(second.id, {kind: 'copy', instructions: 'Copy it in black.'});
  const ready = await until(() => store.get(third.id), o => o.state === 'ready', 'the third generation');
  const parent = {id: first.id, title: 'Phone mount'};
  assert.deepEqual(ready.inherited.from, {id: second.id, title: 'Swivel mount'});
  assert.deepEqual(ready.inherited.items.map(item => [item.who, item.text, item.from]),
    [...CONVERSATION.map(([who, text]) => [who, text, parent]), ['you', 'Add a swivel.', undefined], ['app', 'Made.', undefined]]);
  const brief = inputs.at(-1).instructions;
  assert.ok(brief.indexOf('Earlier, in “Phone mount”:') < brief.indexOf('A mount for my phone.'), brief);
  assert.ok(brief.indexOf('Made it thinner.') < brief.indexOf('Then, in “Swivel mount”:'), brief);
  assert.ok(brief.indexOf('Then, in “Swivel mount”:') < brief.indexOf('Add a swivel.'), brief);
  // The second generation asked for no size of its own: the sizes measured on the first travel on (review of #731).
  assert.deepEqual(ready.inherited.fit, MEASURED, 'the measured sizes reach the third generation');
  assert.match(brief, /Width 75\.1 mm, Height 158 mm\. Treat these as measured\./);
});

// #616: a sealed design's own files are readable by a client with read access, and nothing else under versions/ is.
test('a sealed design serves its own model and renders, and nothing else under versions/', async t => {
  const {call, service, store, scopes} = await fixture(t);
  const project = await service.create('A hook.', 'fit');
  await service.start(project.id); await service.settled(project.id);
  const object = await store.get(project.id);
  const version = object.versions[0];
  const model = await call('GET', `/v1/objects/${project.id}/${version.result.model}`);
  assert.equal(model.status, 200, version.result.model);
  assert.ok(scopes.includes('projects:read'));
  assert.equal((await call('GET', `/v1/objects/${project.id}/${version.result.renders[0]}`)).status, 200);
  const folder = version.result.model.split('/').slice(0, 2).join('/');
  await writeFile(join(store.dir(project.id), folder, 'secret.txt'), 'not a design file');
  assert.equal((await call('GET', `/v1/objects/${project.id}/${folder}/secret.txt`)).status, 404);
  assert.equal((await call('GET', `/v1/objects/${project.id}/versions/00000000-0000-4000-8000-000000000000/model.stl`)).status, 404);
  assert.equal((await call('POST', `/v1/objects/${project.id}/${version.result.model}`, {})).status, 405);
});

// #769: a multi-part design's model is current/model.3mf with the merged current/model.stl beside it (David's Pink snap-lid
// box, Caliper card logo, Guitar pick). The stage turns the merged mesh and AR is written from it, so a client with read
// access gets it by that path; model.stl stays the 3MF that prints; nothing else under current/ is served there.
test('a multi-part design serves its merged mesh at current/model.stl, and model.stl stays the 3MF that prints', async t => {
  const root = await tempDir('objects-multipart-');
  const parts = join(root, 'parts.3mf'); await writeFile(parts, 'the 3mf that prints');
  const {call, service, store, scopes, base} = await fixture(t, {replies: [{status: 'done', summary: 'Made the box and its lid.', parts}]});
  const project = await service.create('A box and its lid.', 'fit');
  await service.start(project.id); await service.settled(project.id);
  assert.equal((await store.get(project.id)).current.model, 'current/model.3mf');
  const get = path => fetch(`${base}/v1/objects/${project.id}/${path}`);
  const mesh = await get('current/model.stl');
  assert.equal(mesh.status, 200);
  assert.equal(mesh.headers.get('content-type'), 'model/stl');
  assert.equal(await mesh.text(), STL, 'the merged mesh the pass wrote');
  assert.ok(scopes.includes('projects:read'));
  const printed = await get('model.stl');
  assert.equal(printed.headers.get('content-type'), 'model/3mf', 'model.stl is unchanged: the file that prints');
  assert.equal(await printed.text(), 'the 3mf that prints');
  // Nothing else under current/: not a file the project doesn't list, not a render by path, not a way out.
  await writeFile(join(store.dir(project.id), 'current', 'secret.txt'), 'not a model');
  for (const path of ['current/model.3mf', 'current/secret.txt', 'current/renders/front.png', 'current/%2e%2e/object.json', 'current/model.stl.bak'])
    assert.equal((await get(path)).status, 404, path);
  assert.equal((await call('POST', `/v1/objects/${project.id}/current/model.stl`, {})).status, 405);
  // A designer's published 3MF has no merged mesh to serve.
  await store.update(project.id, o => ({...o, kind: 'published'}));
  assert.equal((await get('current/model.stl')).status, 404, 'published');
  // A one-colour design's current model is its STL.
  await store.update(project.id, o => ({...o, kind: 'fit', current: {...o.current, model: 'current/model.stl'}}));
  assert.equal((await get('current/model.stl')).status, 200);
});

// Review of #770: a client draws a multi-part design in 3D only when the Mac says its merged mesh is there (`mergedMesh` on
// `current` and on each design's result, read from disk as the project is read, as `scanFiles` is). No file, no field:
// the design stays its picture, with no 3D that can't come.
test('a multi-part design lists its merged mesh only while the file is there, on current and on each sealed design', async t => {
  const root = await tempDir('objects-multipart-mesh-');
  const parts = join(root, 'parts.3mf'); await writeFile(parts, 'the 3mf that prints');
  const {call, service, store} = await fixture(t, {replies: [{status: 'done', summary: 'Made the box and its lid.', parts}]});
  const project = await service.create('A box and its lid.', 'fit');
  await service.start(project.id); await service.settled(project.id);
  let object = (await call('GET', `/v1/objects/${project.id}`)).json.object;
  assert.equal(object.current.model, 'current/model.3mf');
  assert.equal(object.current.mergedMesh, 'current/model.stl');
  const sealed = object.versions.at(-1);
  assert.ok(sealed.result.model.endsWith('.3mf'), sealed.result.model);
  assert.equal(sealed.result.mergedMesh, `versions/${sealed.id}/model.stl`);
  assert.equal((await call('GET', `/v1/objects/${project.id}/${sealed.result.mergedMesh}`)).status, 200);
  // The files go: the fields go with them.
  await unlink(join(store.dir(project.id), 'current', 'model.stl'));
  await unlink(join(store.dir(project.id), sealed.result.mergedMesh));
  object = (await call('GET', `/v1/objects/${project.id}`)).json.object;
  assert.equal(object.current.mergedMesh, undefined);
  assert.equal(object.versions.at(-1).result.mergedMesh, undefined);
  assert.equal((await call('GET', '/v1/objects')).json.objects.find(o => o.id === project.id).current.mergedMesh, undefined, 'the list says the same');
  // A one-colour design, or a designer's published 3MF, never lists one.
  await writeFile(join(store.dir(project.id), 'current', 'model.stl'), STL);
  await store.update(project.id, o => ({...o, kind: 'published'}));
  assert.equal((await call('GET', `/v1/objects/${project.id}`)).json.object.current.mergedMesh, undefined, 'published');
  await store.update(project.id, o => ({...o, kind: 'fit', current: {...o.current, model: 'current/model.stl'}}));
  assert.equal((await call('GET', `/v1/objects/${project.id}`)).json.object.current.mergedMesh, undefined, 'an STL design is its own mesh');
});

test('objects.makeFromScan imports local photos and HTTP deferStart lets remote clients upload photos before starting', async t => {
  const {call, service, store, inputs, base} = await fixture(t);
  const source = await scanned(service, store, 'Original camera case.', 'fit');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const root = await tempDir('make-from-scan-photos-');
  const localPhoto = join(root, 'caliper.jpg');
  await writeFile(localPhoto, jpg);

  // Local control: photos are imported into the seeded project before the pass starts.
  const localMade = await service.makeFromScan(source.id, {kind: 'fit', instructions: 'Snugger case with calipers.', photos: [localPhoto]});
  const localReady = await until(() => store.get(localMade.id), o => o.state === 'ready', 'local seeded with photo');
  assert.ok(localReady.photos.some(name => name.includes('caliper')), `expected caliper photo in ${JSON.stringify(localReady.photos)}`);
  assert.ok(inputs.at(-1).photos.some(p => p.includes('caliper')), 'pass received the attached caliper photo');

  // HTTP rejects local host paths (`photos`), but accepts `deferStart: true` so remote clients upload photos then start.
  const rejected = await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'fit', instructions: 'Remote case.', photos: [localPhoto]});
  assert.equal(rejected.status, 400);

  const deferred = await call('POST', `/v1/objects/${source.id}/make-from-scan`, {kind: 'fit', instructions: 'Remote case with caliper.', deferStart: true});
  assert.equal(deferred.status, 201);
  const remoteId = deferred.json.object.id;

  // Uploading immediately while the scan copies lands as request evidence and is preserved once copy completes.
  const up = await fetch(`${base}/v1/objects/${remoteId}/photos?name=remote-caliper.jpg&forMessage=false`, {
    method: 'POST', headers: {'content-type': 'image/jpeg'}, body: jpg,
  });
  assert.equal(up.status, 200);
  const afterCopy = await until(() => store.get(remoteId), o => o.state === 'new', 'deferred scan copy completes');
  assert.ok(afterCopy.photos.includes('remote-caliper.jpg'));
  assert.ok((afterCopy.requestPhotos ?? []).includes('remote-caliper.jpg'));
  assert.equal((afterCopy.pendingPhotos ?? []).length, 0);

  const started = await call('POST', `/v1/objects/${remoteId}/start`, {});
  assert.equal(started.status, 200);
  const remoteReady = await until(() => store.get(remoteId), o => o.state === 'ready', 'remote seeded with photo');
  assert.ok(remoteReady.photos.includes('remote-caliper.jpg'));
  assert.ok(inputs.at(-1).photos.some(p => p.endsWith('remote-caliper.jpg')), 'pass received the uploaded remote caliper photo');

  // Invalid local photo path fails immediately without leaving an orphaned project behind.
  const countBefore = (await store.list()).length;
  await assert.rejects(service.makeFromScan(source.id, {kind: 'fit', instructions: 'Bad photo.', photos: ['/tmp/does-not-exist-caliper.jpg']}));
  assert.equal((await store.list()).length, countBefore, 'no orphaned project left after invalid local photo');
});

test('explicitly attached photos are prioritized ahead of scan capture frames when building pass inputs', async t => {
  const {service, store, inputs} = await fixture(t);
  const source = await scanned(service, store, 'Scanned camera.', 'fit');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  // Seed 60 capture frames so naive spreadPick across [photos..., capture...] would drop most attached photos.
  const captureNames = [];
  for (let i = 1; i <= 60; i++) {
    const name = `${String(i).padStart(4, '0')}.jpg`;
    captureNames.push(name);
    await store.addFile(source.id, 'capture', name, jpg);
  }
  await store.update(source.id, o => ({...o, capture: captureNames, pendingPhotos: []}));

  // Attach 8 caliper photos in a follow-up edit and verify every single one reaches the pass.
  const root = await tempDir('priority-calipers-');
  const caliperPaths = [];
  for (let i = 1; i <= 8; i++) {
    const p = join(root, `caliper_${i}.jpg`);
    await writeFile(p, jpg);
    caliperPaths.push(p);
  }
  await service.correct(source.id, 'Resize from these 8 caliper photos.', caliperPaths);
  await service.settled(source.id);
  const passedPhotos = inputs.at(-1).photos;
  assert.equal(passedPhotos.length, 24);
  for (let i = 1; i <= 8; i++) {
    assert.ok(passedPhotos.some(p => p.includes(`caliper_${i}`)), `expected caliper_${i} in pass photos: ${JSON.stringify(passedPhotos)}`);
  }
});

test('makeFromScan preserves same-basename inherited and attached photos, handles 1 remaining capture slot, and prioritizes requestPhotos over 24+ inherited photos', async t => {
  const {service, store, inputs, base} = await fixture(t);
  const source = await scanned(service, store, 'Original camera.', 'fit');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const root = await tempDir('seeded-edge-cases-');

  // Seed source with 24 inherited photos including side.jpg, plus 5 capture frames.
  await service.addPhoto(source.id, 'side.jpg', Buffer.concat([jpg, Buffer.from('source-side')]), false);
  for (let i = 1; i <= 23; i++) {
    await service.addPhoto(source.id, `inherited_${i}.jpg`, jpg, false);
  }
  const captureNames = [];
  for (let i = 1; i <= 5; i++) {
    const name = `${String(i).padStart(4, '0')}.jpg`;
    captureNames.push(name);
    await store.addFile(source.id, 'capture', name, jpg);
  }
  await store.update(source.id, o => ({...o, capture: captureNames, pendingPhotos: []}));

  // Attach 8 new caliper photos (including a colliding side.jpg) via makeFromScan.
  const attachedPaths = [];
  const sidePath = join(root, 'side.jpg');
  await writeFile(sidePath, Buffer.concat([jpg, Buffer.from('new-side')]));
  attachedPaths.push(sidePath);
  for (let i = 1; i <= 7; i++) {
    const p = join(root, `caliper_${i}.jpg`);
    await writeFile(p, jpg);
    attachedPaths.push(p);
  }
  const made = await service.makeFromScan(source.id, {kind: 'fit', instructions: 'Snugger case.', photos: attachedPaths});
  const ready = await until(() => store.get(made.id), o => o.state === 'ready', 'seeded with colliding + >24 photos');
  // Both side.jpg (new) and renamed inherited side-2.jpg survive.
  assert.ok(ready.photos.includes('side.jpg'));
  assert.ok(ready.photos.includes('side-2.jpg'), `expected renamed inherited photo in ${JSON.stringify(ready.photos)}`);
  const passed = inputs.at(-1).photos;
  assert.equal(passed.length, 24);
  assert.ok(passed.every(p => typeof p === 'string'), 'no undefined photo paths');
  assert.ok(passed.some(p => p.endsWith('/side.jpg')));
  for (let i = 1; i <= 7; i++) {
    assert.ok(passed.some(p => p.includes(`caliper_${i}`)), `expected caliper_${i} prioritized over inherited photos`);
  }

  // Boundary: 23 explicit photos + 5 capture frames leaves exactly 1 capture slot (spreadPick(..., 1) must not divide by zero).
  const oneSlot = await service.create('One capture slot left.', 'fit');
  await service.addScan(oneSlot.id, 'scan.usdz', Buffer.from('usdz'));
  for (let i = 1; i <= 23; i++) {
    await service.addPhoto(oneSlot.id, `p_${i}.jpg`, jpg, false);
  }
  for (let i = 1; i <= 5; i++) {
    const name = `${String(i).padStart(4, '0')}.jpg`;
    await store.addFile(oneSlot.id, 'capture', name, jpg);
  }
  await store.update(oneSlot.id, o => ({...o, capture: captureNames}));
  const inputsBeforeOneSlot = inputs.length;
  await service.start(oneSlot.id);
  await service.settled(oneSlot.id);
  assert.equal(inputs.length, inputsBeforeOneSlot + 1, 'worker ran on oneSlot');
  const oneSlotPhotos = inputs.at(-1).photos;
  assert.equal(oneSlotPhotos.length, 24);
  assert.ok(oneSlotPhotos.every(p => typeof p === 'string' && p.length > 0), `expected valid paths, got ${JSON.stringify(oneSlotPhotos)}`);
  assert.ok(oneSlotPhotos.some(p => p.endsWith('/p_1.jpg')) && oneSlotPhotos.some(p => p.endsWith('/p_23.jpg')));
  assert.ok(oneSlotPhotos.some(p => p.endsWith('/capture/0001.jpg')), `expected 1 capture frame, got ${JSON.stringify(oneSlotPhotos)}`);

  // Remote HTTP collision: uploading a different side.jpg onto a deferred seeded project immediately (while copy is
  // in flight) waits for the copy barrier, renames instead of overwriting inherited side.jpg, and returns photoName.
  const deferred = await service.makeFromScan(source.id, {kind: 'fit', instructions: 'Remote colliding upload.', deferStart: true});
  const remoteBytes = Buffer.concat([jpg, Buffer.from('remote-distinct-side')]);
  const httpUp = await fetch(`${base}/v1/objects/${deferred.id}/photos?name=side.jpg&forMessage=false`, {
    method: 'POST', headers: {'content-type': 'image/jpeg'}, body: remoteBytes,
  });
  assert.equal(httpUp.status, 200);
  const httpBody = await httpUp.json();
  assert.equal(httpBody.photoName, 'side-2.jpg');
  const afterCollision = await store.get(deferred.id);
  assert.equal(afterCollision.state, 'new', 'upload waited for scan copy to finish');
  assert.ok(afterCollision.photos.includes('side.jpg'), 'inherited side.jpg kept');
  assert.ok(afterCollision.photos.includes('side-2.jpg'), `distinct remote upload renamed in ${JSON.stringify(afterCollision.photos)}`);
  assert.ok((afterCollision.requestPhotos ?? []).includes('side-2.jpg'), 'renamed upload recorded in requestPhotos');
  // Replaying the original request (`side.jpg` with identical bytes) is idempotent and returns the allocated `side-2.jpg`.
  const idempotent = await service.addPhotoReceipt(deferred.id, 'side.jpg', remoteBytes, false);
  assert.equal(idempotent.photoName, 'side-2.jpg');
  assert.equal(idempotent.object.photos.length, afterCollision.photos.length);
  assert.ok(!idempotent.object.photos.includes('side-3.jpg'));

  // Concurrent distinct uploads with the same colliding filename get distinct allocated names without overwriting each other.
  const [c1, c2] = await Promise.all([
    service.addPhotoReceipt(deferred.id, 'side.jpg', Buffer.concat([jpg, Buffer.from('concurrent-a')]), false),
    service.addPhotoReceipt(deferred.id, 'side.jpg', Buffer.concat([jpg, Buffer.from('concurrent-b')]), false),
  ]);
  assert.notEqual(c1.photoName, c2.photoName);
  const afterConcurrent = await store.get(deferred.id);
  assert.ok(afterConcurrent.photos.includes(c1.photoName) && afterConcurrent.photos.includes(c2.photoName));

  // Long (101-char) stem collision + replay stays idempotent against its 100-char truncated sibling.
  const longName = `${'a'.repeat(101)}.jpg`;
  const longBytes1 = Buffer.concat([jpg, Buffer.from('long-1')]);
  const longBytes2 = Buffer.concat([jpg, Buffer.from('long-2')]);
  await service.addPhotoReceipt(deferred.id, longName, longBytes1, false);
  const longRenamed = await service.addPhotoReceipt(deferred.id, longName, longBytes2, false);
  const longReplay = await service.addPhotoReceipt(deferred.id, longName, longBytes2, false);
  assert.equal(longReplay.photoName, longRenamed.photoName);
});

test('Try Again after an initial pass failure still protects requestPhotos over 24 inherited photos', async t => {
  const {service, store, inputs} = await fixture(t, {replies: [
    {status: 'done', summary: 'Source done.'},
    {status: 'failed', reason: 'Transient error.'},
    {status: 'done', summary: 'Retry succeeded.'},
  ]});
  const source = await scanned(service, store, 'Source camera.', 'fit');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  for (let i = 1; i <= 24; i++) {
    await service.addPhoto(source.id, `inherited_${i}.jpg`, jpg, false);
  }
  await store.update(source.id, o => ({...o, pendingPhotos: []}));
  const root = await tempDir('try-again-request-photos-');
  const attached = [];
  for (let i = 1; i <= 8; i++) {
    const p = join(root, `caliper_${i}.jpg`);
    await writeFile(p, jpg);
    attached.push(p);
  }
  const made = await service.makeFromScan(source.id, {kind: 'fit', instructions: 'Retry case.', photos: attached});
  const failed = await until(() => store.get(made.id), o => o.state === 'failed', 'initial pass fails');
  assert.equal(failed.current, undefined);
  await service.start(made.id);
  await until(() => store.get(made.id), o => o.state === 'ready', 'retry pass succeeds');
  const retryPhotos = inputs.at(-1).photos;
  assert.equal(retryPhotos.length, 24);
  for (let i = 1; i <= 8; i++) {
    assert.ok(retryPhotos.some(p => p.includes(`caliper_${i}`)), `expected caliper_${i} preserved on Try Again`);
  }
});

test('concurrent uploads never reuse a filename even when a store read is delayed across another upload completion', async t => {
  const {service, store} = await fixture(t);
  const project = await service.create('Concurrent uploads.', 'fit');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const bytesA = Buffer.concat([jpg, Buffer.from('upload-A')]);
  const bytesB = Buffer.concat([jpg, Buffer.from('upload-B')]);
  const origGet = store.get.bind(store);
  const origAddFile = store.addFile.bind(store);
  let releaseAAddFile;
  const aAddFileBlocked = new Promise(resolve => { releaseAAddFile = resolve; });
  let aAddFileEntered;
  const aAddFileStarted = new Promise(resolve => { aAddFileEntered = resolve; });
  let releaseBGet;
  const bGetBlocked = new Promise(resolve => { releaseBGet = resolve; });
  let bGetEntered;
  const bGetStarted = new Promise(resolve => { bGetEntered = resolve; });
  let getCalls = 0;
  store.addFile = async (id, kind, name, bytes) => {
    if (id === project.id && bytes.equals(bytesA)) {
      aAddFileEntered();
      await aAddFileBlocked;
    }
    return origAddFile(id, kind, name, bytes);
  };
  store.get = async id => {
    const snap = await origGet(id);
    if (id === project.id && ++getCalls === 2) {
      bGetEntered();
      await bGetBlocked;
    }
    return snap;
  };
  const uploadA = service.addPhotoReceipt(project.id, 'side.jpg', bytesA, false);
  await aAddFileStarted;
  // uploadB snapshots reservations and reads stale `photos: []` while uploadA is still writing.
  const uploadB = service.addPhotoReceipt(project.id, 'side.jpg', bytesB, false);
  await bGetStarted;
  // Now let uploadA finish writing, commit to store, and release its reservation BEFORE uploadB's stale read resumes.
  releaseAAddFile();
  const rA = await uploadA;
  releaseBGet();
  const rB = await uploadB;
  assert.equal(rA.photoName, 'side.jpg');
  assert.equal(rB.photoName, 'side-2.jpg');
  const final = await origGet(project.id);
  assert.ok(final.photos.includes('side.jpg') && final.photos.includes('side-2.jpg'));
  const diskA = await readFile(join(store.dir(project.id), 'photos', 'side.jpg'));
  const diskB = await readFile(join(store.dir(project.id), 'photos', 'side-2.jpg'));
  assert.ok(diskA.equals(bytesA));
  assert.ok(diskB.equals(bytesB));
});

test('local import of a 100-char filename matching an existing pending photo preserves requestPhotos ownership', async t => {
  const {service, store} = await fixture(t);
  const project = await service.create('Long local filename.', 'fit');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xaa, 0xbb]);
  const stem100 = 'a'.repeat(100);
  const name100 = `${stem100}.jpg`;
  await service.addPhoto(project.id, name100, jpg, true);
  const root = await tempDir('long-local-photo-');
  const localPath = join(root, name100);
  await writeFile(localPath, jpg);
  const receipt = await service.addFileReceipt(project.id, 'photos', localPath, false);
  assert.equal(receipt.photoName, `${stem100}-2.jpg`);
  const after = await store.get(project.id);
  assert.deepEqual(after.pendingPhotos, [name100]);
  assert.deepEqual(after.requestPhotos, [`${stem100}-2.jpg`]);
});
