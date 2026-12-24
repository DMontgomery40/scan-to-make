// The printer MCP's counterpart_propose_filaments for test runners that fake get_printer_filaments: the real MCP
// proposal (a verbatim fixture copy) over the runner's own inventory, read at call time so a test can swap spools.
import {proposeFilaments, proposeSingleSpool} from '../fixtures/mcp-propose-filaments.mjs';
import {mcpPlates} from './shown-print.mjs';

/** The fake inventory as the MCP's proposal trays (bambu-printer-mcp `trays`, or mcp-3D-printer-server `slots`). */
function proposalTrays(inventory) {
  if (Array.isArray(inventory?.slots)) return inventory.slots.flatMap(slot => {
    const number = slot.id === 'ext' ? 254 : Number(slot.id);
    if (!Number.isSafeInteger(number) || !slot.color || !slot.material) return [];
    return [{slot: number, label: slot.label ?? slot.id, name: slot.name ?? slot.material, colour: slot.color.toUpperCase(), material: slot.material,
      filamentId: slot.filamentId ?? '', feed: number >= 254 ? 'external' : 'ams', sliceable: !!slot.profile, ...(slot.profile ? {profile: slot.profile} : {})}];
  });
  return (inventory?.trays ?? []).flatMap(tray => {
    if (tray.loaded !== true || !tray.tray_color || !tray.tray_type) return [];
    return [{slot: tray.slot, label: tray.label ?? (tray.slot >= 254 ? 'External' : `A${tray.slot + 1}`), name: tray.spool_name ?? tray.tray_type,
      colour: `#${tray.tray_color.slice(0, 6).toUpperCase()}`, material: tray.tray_type, filamentId: tray.tray_info_idx ?? '',
      feed: tray.slot >= 254 ? 'external' : 'ams', sliceable: !!tray.resolved_profile_path, ...(tray.resolved_profile_path ? {profile: tray.resolved_profile_path} : {})}];
  });
}

/** Gives a runner with a fake `filaments` the MCP's proposal tool, unless the test fakes that too. */
export function proposingRunner(runner) {
  // The MCP lists each plate's filaments (list_3mf_plates): the stand-in reads them as the MCPs do.
  if (runner.filaments && !runner.modelPlates) runner.modelPlates = mcpPlates;
  if (runner.filaments && !runner.proposeFilaments)
    // A method, so a copy of the runner with other spools ({...runner, filaments}) proposes from its own.
    runner.proposeFilaments = async function (input) {
      const inventory = await this.filaments();
      const trays = proposalTrays(inventory);
      if (input.single) return proposeSingleSpool({...input, currentSlot:inventory?.current_slot,
        trays:trays.filter(t => /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(t.colour) && t.profile?.startsWith('/'))}, 'counterpart/1');
      return proposeFilaments({...input, trays});
    };
  return runner;
}

/** Nine loaded docks of an H3C's AMS-3H as the MCP lists them; `blocked` docks (1-based) have an unverified hotend. */
export function dockSpools(blocked = []) {
  const colours = ['#000000', '#FFFFFF', '#FEC600', '#5B6579', '#F5A3C7', '#77EDD7', '#7F5240', '#C12E1F', '#0A2989'];
  return colours.map((colour, i) => ({slot: 28 + i, label: `AMS-3H ${i + 1}`, name: `Spool ${i + 1}`, colour, material: i === 4 ? 'PETG' : 'PLA',
    filamentId: i === 4 ? 'GFG01' : 'GFA00', feed: 'ams', profile: `/profiles/dock-${i + 1}.json`,
    ...(blocked.includes(i + 1) ? {reason: `The hotend in dock ${i + 1} is unverified. Re-read it, then refresh the spools.`} : {})}));
}

/** A blocked dock as the MCP's `unavailable` row (docs/protocols/mcp-contract.md, Blocked spools). */
export const blockedRow = ({profile: _profile, ...row}) => row;

/**
 * An MCP that lists blocked spools (#912): `trays` keeps the usable ones, `unavailable` the rest, and a refusal gives
 * the blocked dock's own reason. `docks` is read at call time, so a test can block or verify one between calls.
 */
export function blockedSpoolProposals(docks) {
  return async input => {
    // As the MCPs do, a spool the printer can't describe is only ever a blocked row: there is nothing to match or choose.
    const all = docks().filter(tray => tray.colour && tray.material).map(({reason, ...tray}) => ({...tray, sliceable: !reason}));
    const unavailable = docks().filter(tray => tray.reason).map(blockedRow);
    const answer = input.single ? proposeSingleSpool({...input, trays: all}, 'counterpart/1') : proposeFilaments({...input, trays: input.sliced ? all.filter(tray => tray.sliceable) : all});
    const wanted = new Set([input.single?.slot, ...(input.chosen ?? []).map(choice => choice.slot)]);
    const dock = unavailable.find(tray => wanted.has(tray.slot)) ?? unavailable[0];
    const problems = dock ? answer.problems.map(problem => ({...problem, message: dock.reason})) : answer.problems;
    return {...answer, problems, unavailable, ...(dock && answer.single?.needsChoice ? {single: {...answer.single, note: dock.reason}} : {})};
  };
}
