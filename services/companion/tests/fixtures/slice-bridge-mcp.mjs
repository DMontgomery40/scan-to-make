// Isolated local MCP stdio fixture for slice-bridge integration tests.
// Implements a real content+profile+args+binary hashed cache and invokes a real shell stub slicer on cache miss.
import {Server} from '../../../printer-handoff/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js';
import {StdioServerTransport} from '../../../printer-handoff/node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js';
import {CallToolRequestSchema, ListToolsRequestSchema} from '../../../printer-handoff/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, extname, join, resolve} from 'node:path';

const CACHE_DIR = process.env.SLICE_BRIDGE_CACHE_DIR;
const SLICER_BIN = process.env.SLICE_BRIDGE_SLICER_BIN;
const PROFILE_PATH = process.env.SLICE_BRIDGE_PROFILE_PATH;
const WORK_DIR = process.env.SLICE_BRIDGE_WORK_DIR;
const SERVER_VERSION = process.env.SLICE_BRIDGE_SERVER_VERSION || '1.2.99';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
).toString('base64');

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function buildCacheKey(args) {
  const stlHash = sha256File(args.stl_path);
  const binStat = statSync(SLICER_BIN);
  const profilePaths = (args.load_filaments ? String(args.load_filaments).split(';') : [])
    .filter(Boolean)
    .map(p => resolve(p));
  const profileHashes = profilePaths.map(p => ({ext: extname(p).toLowerCase(), hash: sha256File(p)}));
  // Normalize input/output filenames out of the key (matching real MCP sliceCacheKey).
  const canonical = {
    serverVersion: SERVER_VERSION,
    slicer: {path: resolve(SLICER_BIN), size: binStat.size, mtimeMs: binStat.mtimeMs},
    stlExt: extname(args.stl_path).toLowerCase(),
    stlHash,
    profiles: profileHashes,
    bambu_model: args.bambu_model ?? null,
    nozzle_diameter: args.nozzle_diameter ?? null,
    bed_type: args.bed_type ?? null,
    nozzle_type: args.nozzle_type ?? null,
    slicer_type: args.slicer_type ?? null,
    slicer_profile: args.slicer_profile ? sha256File(args.slicer_profile) : null,
    filament_profile: args.filament_profile ?? null,
    filament_colours: args.filament_colours ?? null,
    template_name: args.template_name ?? null,
    quality: args.quality ?? null,
    strength: args.strength ?? null,
    layer_height: args.layer_height ?? null,
    wall_loops: args.wall_loops ?? null,
    sparse_infill_density: args.sparse_infill_density ?? null,
    enable_support: args.enable_support ?? null,
    support_type: args.support_type ?? null,
    pause_at_layers: args.pause_at_layers ?? null,
    repetitions: args.repetitions ?? null,
    slice_plate: args.slice_plate ?? null,
    arrange: args.arrange ?? null,
    ensure_on_bed: args.ensure_on_bed ?? null,
    orient: args.orient ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const str = {type: 'string'};
const num = {type: 'number'};
const int = {type: 'integer'};
const bool = {type: 'boolean'};

const TOOLS = [
  {name: 'counterpart_printer_info', inputSchema: {type: 'object', properties: {configured_only: bool}}},
  {name: 'get_printer_filaments', inputSchema: {type: 'object', properties: {bambu_model: str, nozzle_diameter: str}}},
  {name: 'counterpart_propose_filaments', inputSchema: {
    type: 'object',
    properties: {
      single: {type: 'object'},
      filaments: {type: 'array'},
      chosen: {type: 'array'},
      sliced: bool,
      bambu_model: str,
      nozzle_diameter: str,
    },
  }},
  {name: 'get_slice_settings', inputSchema: {
    type: 'object',
    properties: {
      source_path: str, slicer_type: str, bambu_model: str, nozzle_diameter: str,
      slicer_profile: str, template_name: str, layer_height: num, wall_loops: int,
      sparse_infill_density: str, quality: str, strength: str, enable_support: bool, support_type: str,
    },
  }},
  {name: 'list_3mf_plates', inputSchema: {type: 'object', required: ['three_mf_path'], properties: {three_mf_path: str, include_thumbnails: bool}}},
  {name: 'slice_stl', inputSchema: {
    type: 'object',
    required: ['stl_path'],
    properties: {
      stl_path: str, cache_only: bool, slice_plate: int, bambu_model: str, nozzle_diameter: str,
      bed_type: str, nozzle_type: str, slicer_type: str, slicer_profile: str, filament_profile: str,
      load_filaments: str, filament_colours: str, template_name: str, quality: str, strength: str,
      layer_height: num, wall_loops: int, sparse_infill_density: str, enable_support: bool, support_type: str,
      pause_at_layers: {type: 'array', items: int}, repetitions: int, use_printer_filaments: bool,
      arrange: bool, ensure_on_bed: bool, orient: bool,
    },
  }},
  {name: 'inspect_print_file', inputSchema: {
    type: 'object',
    required: ['file_path'],
    properties: {
      file_path: str, bambu_model: str, plate_index: int,
      nozzle_diameters: {type: 'array', items: num}, bed_type: str, include_preview: bool,
    },
  }},
  {name: 'print_3mf', inputSchema: {
    type: 'object',
    required: ['three_mf_path'],
    properties: {
      three_mf_path: str, bambu_model: str, plate_index: int, use_ams: bool,
      ams_slots: {type: 'array', items: int}, ams_mapping: {type: 'array', items: int}, auto_match_ams: bool,
    },
  }},
];

const jsonReply = (value) => ({
  content: [{type: 'text', text: JSON.stringify(value)}],
  structuredContent: value,
});

const server = new Server({name: 'bambu-printer-mcp', version: SERVER_VERSION}, {capabilities: {tools: {}}});
server.setRequestHandler(ListToolsRequestSchema, async () => ({tools: TOOLS}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const {name, arguments: args = {}} = req.params;
  if (name === 'counterpart_printer_info') {
    return jsonReply({
      contract: 'counterpart/1',
      server: {name: 'bambu-printer-mcp', version: SERVER_VERSION},
      printer: {kind: 'bambu', model: 'p1s', host: '127.0.0.1', name: 'P1S Fixture'},
      capabilities: {
        progress: true, layers: true, camera: 'none', filaments: 'ams',
        pause: true, resume: true, cancel: true, print3mf: true, gcode: false,
        slicing: {supports: true, copies: true, orient: true},
      },
    });
  }
  if (name === 'get_printer_filaments') {
    return jsonReply({
      current_slot: 0,
      trays: [{
        slot: 0, loaded: true, tray_color: '1A1A1AFF', tray_type: 'PLA',
        tray_info_idx: 'GFA00', spool_name: 'Black PLA', label: 'A1',
        resolved_profile_path: PROFILE_PATH,
      }],
    });
  }
  if (name === 'counterpart_propose_filaments') {
    const tray = {
      slot: 0, feed: 'ams', label: 'A1', material: 'PLA', colour: '#1A1A1A',
      name: 'Black PLA', filamentId: 'GFA00', profile: PROFILE_PATH, sliceable: true,
    };
    return jsonReply({
      contract: 'counterpart/1',
      trays: [tray],
      proposal: [],
      mapping: [{index: 1, slot: 0}],
      single: {
        selectedSlot: 0,
        proposedSlot: 0,
        needsChoice: false,
        profile: PROFILE_PATH,
        colour: '#1A1A1A',
        selection: {material: 'PLA', useAms: true, amsSlots: [0], autoMatchAms: false},
        reason: 'chosen',
        note: 'You chose A1 · Black PLA.',
      },
      problems: [],
      unavailable: [],
    });
  }
  if (name === 'get_slice_settings') {
    return jsonReply({own_process: false});
  }
  if (name === 'slice_stl') {
    const key = buildCacheKey(args);
    const cacheEntryDir = join(CACHE_DIR, key);
    const cached3mf = join(cacheEntryDir, 'sliced.3mf');
    const cachedResult = join(cacheEntryDir, 'result.json');
    const outDir = join(WORK_DIR, `out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(outDir, {recursive: true});
    const outPath = join(outDir, `${basename(args.stl_path, extname(args.stl_path))}_sliced.3mf`);
    if (existsSync(cached3mf) && existsSync(cachedResult)) {
      copyFileSync(cached3mf, outPath);
      const slicerResult = JSON.parse(readFileSync(cachedResult, 'utf8'));
      const structured = {
        path: outPath,
        slicer_result: slicerResult,
        slicer_report: {failed: false, plate_count: 1},
        cache_hit: true,
      };
      return {content: [{type: 'text', text: outPath}], structuredContent: structured};
    }
    if (args.cache_only === true) {
      return {
        content: [{type: 'text', text: JSON.stringify({cache_miss: true})}],
        structuredContent: {cache_miss: true},
      };
    }
    // Cache miss: execute the real shell stub slicer!
    execFileSync(SLICER_BIN, [
      '--outputdir', outDir,
      '--export-3mf', basename(outPath),
      '--cache-key', key,
      args.stl_path,
    ], {stdio: 'pipe'});
    mkdirSync(cacheEntryDir, {recursive: true});
    copyFileSync(outPath, cached3mf);
    copyFileSync(join(outDir, 'result.json'), cachedResult);
    const slicerResult = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
    const structured = {
      path: outPath,
      slicer_result: slicerResult,
      slicer_report: {failed: false, plate_count: 1},
      cache_hit: false,
    };
    return {content: [{type: 'text', text: outPath}], structuredContent: structured};
  }
  if (name === 'inspect_print_file') {
    const sha256 = sha256File(args.file_path);
    const reply = {
      artifact: {sha256},
      selection: {plate_index: args.plate_index ?? 0, bambu_model: args.bambu_model ?? 'p1s'},
      sliced: {
        plate_count: 1,
        estimate: {seconds: 1800, grams: 24.5},
        settings: {layer_height_mm: 0.2, sparse_infill_percent: 15, wall_loops: 2, layer_count: 120},
      },
      ...(args.include_preview ? {
        preview: {
          artifact_sha256: sha256,
          mm_per_pixel: 0.5,
          views: [
            {name: 'top', label: 'Top view', png_base64: PNG_1X1, width: 1, height: 1},
            {name: 'bed_side', label: 'Bed side', png_base64: PNG_1X1, width: 1, height: 1},
          ],
        },
      } : {}),
    };
    return jsonReply(reply);
  }
  throw new Error(`Unexpected tool call: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);
