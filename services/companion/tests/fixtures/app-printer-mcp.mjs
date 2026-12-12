// #834: a stand-in for Counterpart's own copy of a printer MCP, installed where Download puts it
// (<data root>/printers/{bambu,generic}/lib/node_modules/<package>/dist/index.js). It answers what Add printer and an
// estimate ask, from `setup-fields.json` copied beside it; it never reaches a printer. Calls are logged to calls.ndjson.
import {createInterface} from 'node:readline';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fields = JSON.parse(readFileSync(join(here, 'setup-fields.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
const object = {type: 'object', properties: {}};
const tools = [
  {name: 'counterpart_setup_fields', inputSchema: object},
  {name: 'counterpart_printer_info', inputSchema: object},
  {name: 'counterpart_print_progress', inputSchema: object},
  {name: 'get_printer_status', inputSchema: object},
  {name: 'get_printer_filaments', inputSchema: object},
  {name: 'counterpart_propose_filaments', inputSchema: {type:'object', required:['filaments','single'],
    properties: {filaments:{type:'array'}, single:{type:'object'}, chosen:{type:'array'}, bambu_model:{type:'string'}, nozzle_diameter:{type:'string'}}}},
  {name: 'cad_status', inputSchema: object},
  {name: 'slice_stl', inputSchema: {type: 'object', required: ['stl_path'], properties: {stl_path: {type: 'string'}, bambu_model: {type: 'string'}, slicer_type: {type: 'string'}, load_filaments:{type:'string'}, filament_colours:{type:'string'}, filament_colors:{type:'string'}}}},
  {name: 'inspect_print_file', inputSchema: {type: 'object', required: ['file_path'], properties: {file_path: {type: 'string'}, bambu_model: {type: 'string'}, plate_index: {type: 'integer'}}}},
];
const text = value => ({content: [{type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value)}]});
const spool = {slot:0, label:'A1', name:'Black PLA', colour:'#000000', material:'PLA', filamentId:'GFA00',
  feed:'ams', sliceable:true, profile:join(here,'PLA.json')};
const answers = {
  get_printer_filaments: () => text({trays: [spool]}),
  counterpart_propose_filaments: () => text({contract:'counterpart/1', trays:[spool], proposal:[], problems:[],
    single: {reason:'current', note:'Black PLA in A1.', needsChoice:false, proposedSlot:0, selectedSlot:0, colour:spool.colour,
      profile:spool.profile, selection:{material:'PLA',useAms:true,amsSlots:[0],autoMatchAms:false}}}),
  counterpart_setup_fields: () => text(fields),
  counterpart_printer_info: () => text({contract: 'counterpart/1', server: {name: pkg.name, version: pkg.version},
    printer: {kind: 'bambu', host: process.env.PRINTER_HOST ?? '127.0.0.1'},
    capabilities: {progress: true, layers: true, camera: 'none', filaments: 'ams', pause: true, resume: true, cancel: true, print3mf: true, gcode: true,
      slicing: {supports: true, copies: true, orient: true}}}),
  counterpart_print_progress: () => text({contract: 'counterpart/1', state: 'idle', printing: false}),
  get_printer_status: () => text({status: 'IDLE'}),
  cad_status: () => text({ready: true, configured: true, engine: 'build123d', server: pkg.name}),
  slice_stl: args => { const path = join(dirname(args.stl_path), 'sliced.3mf'); writeFileSync(path, 'PK fixture 3mf'); return text(path); },
  inspect_print_file: () => text({sliced: {plate_count: 1, estimate: {seconds: 3720, grams: 14}, settings: {}}}),
};
for await (const line of createInterface({input: process.stdin})) {
  const q = JSON.parse(line);
  if (q.id === undefined) continue;
  let result;
  if (q.method === 'initialize') result = {protocolVersion: q.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: pkg.name, version: pkg.version}};
  else if (q.method === 'tools/list') result = {tools};
  else if (q.method === 'tools/call') {
    appendFileSync(join(here, 'calls.ndjson'), JSON.stringify({tool: q.params.name}) + '\n');
    const answer = answers[q.params.name];
    result = answer ? answer(q.params.arguments ?? {}) : {isError: true, content: [{type: 'text', text: `no ${q.params.name} here`}]};
  } else result = {};
  process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: q.id, result}) + '\n');
}
