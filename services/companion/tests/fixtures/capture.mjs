import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {FileSavedProjectStorage} from '@scan-to-make/project';
import {createSavedProjects} from '@scan-to-make/contracts/saved-project';
import {CaptureStore} from '../../dist/capture-import.js';
import {tempDir} from '../support/temp.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const cube = Buffer.from('v 0 0 0\nv .06 0 0\nv .06 .04 0\nv 0 .04 0\nv 0 0 .02\nv .06 0 .02\nv .06 .04 .02\nv 0 .04 .02\nf 1 4 3 2\nf 5 6 7 8\nf 1 2 6 5\nf 2 3 7 6\nf 3 4 8 7\nf 4 1 5 8\n');
/** What `capture-mesh-convert` reports for a metric scan, whatever the source bytes are. */
const converter = {async convert(original) {
  return {derived: cube, report: Buffer.from(JSON.stringify({
    tool: 'capture-mesh-convert', toolVersion: '0.3.0', source: {sha256: sha(original), bytes: original.length},
    output: {sha256: sha(cube), bytes: cube.length, format: 'obj'}, metersPerUnit: 1, unitsAuthored: true, upAxis: 'Y',
    metricQualified: true, metricQualifiedReason: null,
    outputBasis: {coordinates: 'world', units: 'native stage units (unrescaled)', metersPerUnit: 1, upAxis: 'Y'},
    contributingLayers: [{identifier: 'synthetic.usdc', sha256: 'a'.repeat(64), bytes: 30}], unsupportedFeatures: [],
    provesCompleteCapture: false, provesPhysicalFit: false,
  }))};
}};

/** One saved project ("test") with one imported scan. */
export async function captureFixture() {
  const root = await tempDir('capture-');
  const storage = new FileSavedProjectStorage(join(root, 'projects'));
  const projects = createSavedProjects(storage);
  await projects.create({id: 'test', brief: {object: 'Box', context: 'Desk', addition: 'Holder'}});
  const directory = join(root, 'captures'), captures = new CaptureStore(storage, directory, converter);
  const {captureId} = await captures.importCapture({projectId: 'test', projectRevision: 0, source: Buffer.from('synthetic source')});
  return {root, storage, projects, captures, directory, captureId};
}
