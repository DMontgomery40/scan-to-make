import { PrintAssemblyGuide } from "./PrintAssemblyGuide";
import { PlatePlanner, planPlate, type PlatePlan } from "./PlatePlanner";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { artifact, call, listFilaments } from "./bridge";
import { ModelStage } from "./Stage";
import { filePath, partMesh } from "./gallery";
import {
  activePlateParts,
  canSelectPlate,
  opacityFor,
  resolvePartTints,
  stageTint,
  tintedColour,
  plateEligible, polymerFamily,
  isMonitoring, printerStatus, printDestination,
  resolvedPrinter,
  chosenSpools,
  loadedByHand,
  mixesFeeds,
  partNote,
  partSpools,
  proposedSlots,
  spoolTitle,
  unavailableTitle,
  designChanged,
  duration,
  otherDesign,
  estimateRequest,
  freezePlate,
  offeredChoices,
  guardPlate,
  parseLayers,
  plateStatusText,
  printNeedsCheck,
  printRequest,
  shownSlice,
  sliceSettingsText,
  startingChoices,
  designerSettingsWords,
  DRAFT_PRINT_NOTE,
} from "./domain";
import { Action, Modal, SpoolRack, Swatch, spoolGroups } from "./ui";
import type { ColourMapping, Estimate, Filament, FilamentMenu, PrintResume, Printer, Project, SpareFilament, SpoolLimits } from "./types";
interface PrintProps {
  project: Project;
  projects?: Project[];
  createdPlate?: boolean;
  printers: Printer[];
  reloadPrinters?: () => Promise<unknown>;
  defaultDestinationId?: string;
  /** The companion's capabilities (`status.get`): one without `defaultPrinter` refuses `expectedDestinationId`. */
  capabilities?: Record<string, unknown>;
  apply: (p: Project) => void;
  onClose: () => void;
}

export function PrintSheet(props: PrintProps) {
  const { reloadPrinters } = props;
  useEffect(() => {
    if (!reloadPrinters) return;
    // The companion answers from its cache while it reads the printer in the background.
    let reading = false;
    const refresh = async () => {
      if (reading) return;
      reading = true;
      try {
        await reloadPrinters();
      } catch {
        // Keep the last catalog and any print refusal visible until the next refresh.
      } finally {
        reading = false;
      }
    };
    void refresh();
    const timer = setInterval(refresh, 10_000);
    return () => clearInterval(timer);
  }, [reloadPrinters]);

  const [made, setMade] = useState<Project>();
  const project = made ? props.projects?.find(p => p.id === made.id) ?? made : props.project;
  // A created plate has its own settings, inventory and preview.
  return <ProjectPrint key={project.id} {...props} project={project} created={!!made || !!props.createdPlate}
    onCreated={plate => { props.apply(plate); setMade(plate); }} />;
}

/** #912: every other loaded spool, with why this print can't use it. */
function SpoolNotes({ problem, unavailable = [], readAgain }: SpoolLimits & { readAgain: () => void }) {
  if (!problem && !unavailable.length) return null;
  return (
    <div className="notice spool-notes">
      {problem && <p>{problem}</p>}
      {!!unavailable.length && (
        <>
          <p>Loaded, but not usable for this print:</p>
          {spoolGroups([], unavailable).map(({ label, rows }) => (
            <div key={label}>
              {rows[0].feed === "external" && <strong>{label}</strong>}
              <ul>
                {rows.map(
                  (f) =>
                    "reason" in f && (
                      <li key={f.slot}>
                        {f.colour && <Swatch colour={f.colour} opacity={f.opacity} />}
                        <span>
                          {unavailableTitle(f)}
                          <small>{f.reason}</small>
                        </span>
                      </li>
                    ),
                )}
              </ul>
            </div>
          ))}
        </>
      )}
      <button type="button" onClick={readAgain}>
        Read Again
      </button>
    </div>
  );
}
function spoolOptions(trays: Filament[], limits?: SpoolLimits) {
  const groups = spoolGroups(trays, limits?.unavailable);
  return groups.map(({ label, rows }) => {
    const options = rows.map((f) =>
      "reason" in f ? (
        <option key={f.slot} value={f.slot} disabled>
          {unavailableTitle(f)}
        </option>
      ) : (
        <option key={f.slot} value={f.slot}>
          {spoolTitle(f)}
        </option>
      ),
    );
    return groups.length > 1 || rows[0].feed === "external" ? (
      <optgroup key={label} label={label}>
        {options}
      </optgroup>
    ) : (
      options
    );
  });
}

function sameSpoolIdentity(a: Filament, b: Filament): boolean {
  return (
    a.slot === b.slot &&
    a.material === b.material &&
    a.colour === b.colour &&
    a.name === b.name &&
    a.filamentId === b.filamentId &&
    (a.feed === "external") === (b.feed === "external")
  );
}

export function compatibleProfiles(library: SpareFilament[], feed: unknown, spool?: Filament) {
  if (feed !== "ams") return library;
  if (!spool) return [];
  if (spool.compatibleLibraryIds !== undefined) {
    const allowed = new Set(spool.compatibleLibraryIds);
    return library.filter(s => allowed.has(s.id));
  }
  return library.filter(s => polymerFamily(s.material) === polymerFamily(spool.material));
}

function ProjectPrint({
  project, projects = [], printers, defaultDestinationId, capabilities, apply, onClose, created, onCreated,
}: PrintProps & { created: boolean; onCreated: (plate: Project) => void }) {
  const [plan, setPlan] = useState<PlatePlan>();
  // The plate this sheet prints: the one it opened on, or one chosen in it. Another device changing it makes the
  // sheet stale, and the companion checks it again at dispatch.
  const [frozen, setFrozen] = useState(() => freezePlate(project));
  const [frozenModel, setFrozenModel] = useState(() => project.current?.model);
  const moved = freezePlate(project) !== frozen || project.current?.model !== frozenModel;
  // And its design, which can be the same plate of the same file. A design the companion names only later is the one the
  // sheet opened on: nothing is read or sliced again for its name, so the choices made here stay. One it stops naming is
  // still this one: a slice of any other isn't this sheet's.
  const frozenDesign = useRef(project.current?.designId);
  if (!moved) frozenDesign.current ??= project.current?.designId;
  const [choosingPlate, setChoosingPlate] = useState(false);
  const [checked, setChecked] = useState(false);
  const choosePlate = async (id: string) => {
    const next = project.plates?.find((p) => p.id === id);
    if (!next || next.selected) return;
    setChoosingPlate(true);
    setError("");
    try {
      const { object } = await call<{ object: Project }>("objects.selectPlate", {
        id: project.id,
        fileIndex: next.fileIndex,
        plateIndex: next.plateIndex,
      });
      // Another file has a design of its own, which the companion may not have named yet.
      if (object.current?.model !== frozenModel) frozenDesign.current = object.current?.designId;
      setFrozen(freezePlate(object));
      setFrozenModel(object.current?.model);
      apply(object);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChoosingPlate(false);
    }
  };
  const initial = startingChoices(project);
  // Inventory and print are addressed by project ID. Only switch after selectPrinter succeeds.
  const [selection, setSelection] = useState<{ source: Project; destination: string }>();
  const requestedDestination = selection?.source === project ? selection.destination
    : project.printerDestinationId ?? defaultDestinationId ?? "";
  const [quality, setQuality] = useState(initial.quality ?? "standard");
  const [strength, setStrength] = useState(initial.strength ?? "standard");
  // Chosen in this sheet; until then a designer's file starts at its own settings, even when the MCP's answer
  // arrives after the sheet opened (as on the Mac and iPhone).
  const [qualityPicked, setQualityPicked] = useState(false);
  const [strengthPicked, setStrengthPicked] = useState(false);
  const qualityPickedRef = useRef(false);
  const strengthPickedRef = useRef(false);
  const copiesPickedRef = useRef(false);
  const pausesPickedRef = useRef(false);
  const profilesPickedRef = useRef<Set<number>>(new Set());
  const resumeAppliedRef = useRef<string | undefined>(undefined);
  const ownSettings = project.current?.ownSettings === true;
  useEffect(() => {
    if (ownSettings && !qualityPicked && resumeAppliedRef.current === undefined) setQuality("standard");
    if (ownSettings && !strengthPicked && resumeAppliedRef.current === undefined) setStrength("standard");
  }, [ownSettings, qualityPicked, strengthPicked]);
  const [copies, setCopies] = useState(() => Math.max(1, initial.copies ?? 1));
  const [copiesInput, setCopiesInput] = useState(() => String(Math.max(1, initial.copies ?? 1)));
  const [pauses, setPauses] = useState(
    initial.pauseBeforeLayers?.join(", ") ?? "",
  );
  const [filaments, setFilaments] = useState<Filament[]>([]);
  const [loadedFor, setLoadedFor] = useState<string>();
  const [feedProblem, setFeedProblem] = useState("");
  const [feedLimits, setFeedLimits] = useState<SpoolLimits>();
  const [feedAttempt, setFeedAttempt] = useState(0);
  // A multi-colour model: each part's spool, as the printer MCP proposes it (`objects.colourMapping`).
  const [mapping, setMapping] = useState<ColourMapping>();
  const [mappingSlots, setMappingSlots] = useState<Record<number, number>>({});
  // Until the mapping answers, nothing slices: an estimate without its per-part spools would print one colour.
  const [mappingLoaded, setMappingLoaded] = useState<string>();
  const [mappingProblem, setMappingProblem] = useState("");
  const [mappingLimits, setMappingLimits] = useState<SpoolLimits>();
  const [mappingAttempt, setMappingAttempt] = useState(0);
  const [library, setLibrary] = useState<SpareFilament[]>([]);
  const [profiles, setProfiles] = useState<Record<number, string>>({});
  const [libraryError, setLibraryError] = useState("");
  const [slot, setSlot] = useState("");
  const pickedSpoolRef = useRef<Filament | undefined>(undefined);
  const hadNoticeRef = useRef(false);
  const [material, setMaterial] = useState("");
  const [estimate, setEstimate] = useState<Estimate>();
  const [estimateKey, setEstimateKey] = useState<string>();
  const [retainedEstimate, setRetainedEstimate] = useState<Estimate>();
  const [previewMode, setPreviewMode] = useState<"color" | "sliced">("color");
  const [meshBytes, setMeshBytes] = useState<Uint8Array>();
  const [partMeshes, setPartMeshes] = useState<{ bytes: Uint8Array }[]>();
  const [meshFailed, setMeshFailed] = useState(false);
  const [meshLoading, setMeshLoading] = useState(false);
  const [estimating, setEstimating] = useState(false);
  const [checkingCache, setCheckingCache] = useState(false);
  const [error, setError] = useState("");
  const [changing, setChanging] = useState(false);
  const sequence = useRef(0);
  const sheetClientId = useRef(`linux-${Math.random().toString(36).slice(2)}-${Date.now()}`);
  const printer = resolvedPrinter(printers, requestedDestination);
  // A saved project may still name an alternate route to this printer.
  const destination = printer?.id ?? requestedDestination;
  const offline = printer?.state === "offline";
  const monitoring = isMonitoring(printer);
  const canPrepare = !!printDestination(printers, destination);
  const caps = printer?.capabilities;
  // A 3MF keeps its own filament assignments even when it has no editable colour mapping.
  const published = frozenModel?.toLowerCase().endsWith(".3mf") === true;
  const plate = project.plates?.find((p) => p.id === frozen);
  const stale = moved || designChanged(project, frozenDesign.current);
  const canRead = canPrepare && !changing && !choosingPlate && !stale;
  // Invalidate both pending reads before painting the next selection, even if the same
  // model path was overwritten or the old destination comes back after a disconnect.
  const source = JSON.stringify([
    project.id, destination, frozen, frozenModel, project.updatedAtMs, caps?.filaments, canRead,
  ]);
  useLayoutEffect(() => {
    setError("");
    setMaterial("");
    setChecked(false);
    // "I checked" is about the send on screen when it was ticked: any other starts unticked.
  }, [destination, frozen, frozenModel, project.updatedAtMs, project.printCheckId, canPrepare]);
  const canUseProfiles = canRead && !plate?.sliced && caps?.customFilaments === true;
  const applyResume = (
    resume: PrintResume | undefined,
    mode: "single" | "multi",
    partIndices?: number[],
  ) => {
    if (!resume || plate?.sliced || resumeAppliedRef.current === source) return;
    resumeAppliedRef.current = source;
    if (
      !qualityPickedRef.current &&
      caps?.quality === true &&
      (resume.quality === "draft" || resume.quality === "standard" || resume.quality === "fine")
    ) {
      setQuality(resume.quality);
    }
    if (
      !strengthPickedRef.current &&
      caps?.strength === true &&
      (resume.strength === "standard" || resume.strength === "strong" || resume.strength === "max")
    ) {
      setStrength(resume.strength);
    }
    if (
      !copiesPickedRef.current &&
      caps?.copies === true &&
      typeof resume.copies === "number" &&
      Number.isInteger(resume.copies) &&
      resume.copies >= 1 &&
      resume.copies <= 64
    ) {
      setCopies(resume.copies);
      setCopiesInput(String(resume.copies));
    }
    if (!pausesPickedRef.current && caps?.layerPauses === true) {
      const raw = Array.isArray(resume.pauseBeforeLayers) ? resume.pauseBeforeLayers : [];
      const layers = [...new Set(raw.filter((n) => Number.isInteger(n) && n >= 2))].sort(
        (a, b) => a - b,
      );
      setPauses(layers.join(", "));
    }
    if (canUseProfiles) {
      if (
        mode === "single" &&
        typeof resume.libraryFilamentId === "string" &&
        resume.libraryFilamentId.trim() &&
        !profilesPickedRef.current.has(0)
      ) {
        const id = resume.libraryFilamentId.trim();
        setProfiles((old) => ({ ...old, 0: id }));
      } else if (
        mode === "multi" &&
        Array.isArray(resume.libraryFilamentIds) &&
        partIndices &&
        partIndices.length > 0
      ) {
        setProfiles((old) => {
          const next = { ...old };
          partIndices.forEach((partIdx, i) => {
            if (profilesPickedRef.current.has(partIdx)) return;
            const id = resume.libraryFilamentIds?.[i];
            if (typeof id === "string" && id.trim()) next[partIdx] = id.trim();
            else delete next[partIdx];
          });
          return next;
        });
      }
    }
  };
  useLayoutEffect(() => {
    setProfiles({});
    profilesPickedRef.current = new Set();
  }, [source, canUseProfiles]);
  useLayoutEffect(() => {
    let live = true;
    setLibrary([]);
    setLibraryError("");
    if (canUseProfiles) void listFilaments().then(
      r => { if (live) setLibrary(r.spools ?? []); },
      () => { if (live) setLibraryError("Couldn’t read the Filament Library. Reopen Print to try again."); },
    );
    return () => {live = false;};
  }, [source, canUseProfiles, mappingAttempt, feedAttempt]);
  // The colours, once the printer is chosen: until they answer, nothing slices or prints. A failure stays a
  // failure (the companion's own words) with Try Again, so a timeout or a since-updated MCP never strands the sheet.
  useLayoutEffect(() => {
    let live = true;
    setMapping(undefined);
    setMappingSlots({});
    setMappingLoaded(undefined);
    setMappingProblem("");
    setMappingLimits(undefined);
    if (destination && canRead)
      void call<ColourMapping>("objects.colourMapping", { id: project.id }).then(
        (r) => {
          if (!live) return;
          if ([...(r.trays ?? []), ...(r.unavailable ?? [])].some(t => t.destinationId !== destination) ||
              (r.trays && new Set(r.trays.map(t => t.slot)).size !== r.trays.length)) {
            setMappingProblem("The printer’s spool list changed. Read the spools again.");
            return;
          }
          if (r.filaments.length) {
            setMapping(r);
            setMappingSlots(proposedSlots(r));
            applyResume(r.resume, "multi", r.filaments.map((f) => f.index));
          } else if (r.resume) {
            applyResume(r.resume, "single");
          }
          setMappingLimits({unavailable: r.unavailable, problem: r.problem});
          setMappingLoaded(source);
        },
        (e) => {
          // A refusal (such as "Update bambu-printer-mcp…") is shown and holds Print: it never prints one colour instead.
          if (live) setMappingProblem(String(e));
        },
      );
    return () => {
      live = false;
    };
    // The plate too: each plate of a 3MF has its own colours.
  }, [source, mappingAttempt]);
  useLayoutEffect(() => {
    pickedSpoolRef.current = undefined;
    hadNoticeRef.current = false;
    resumeAppliedRef.current = undefined;
    qualityPickedRef.current = false;
    strengthPickedRef.current = false;
    copiesPickedRef.current = false;
    pausesPickedRef.current = false;
    profilesPickedRef.current = new Set();
    setQualityPicked(false);
    setStrengthPicked(false);
    setSlot("");
  }, [source]);
  useLayoutEffect(() => {
    let live = true;
    setFilaments([]);
    setLoadedFor(undefined);
    setFeedProblem("");
    setFeedLimits(undefined);
    setEstimate(undefined);
    setEstimateKey(undefined);
    setRetainedEstimate(undefined);
    if (destination && canRead && !published)
      void call<FilamentMenu>("objects.filaments", {
        id: project.id,
      }).then(
        (r) => {
          if (live) {
            const matching = r.filaments.filter(
              (f) => f.destinationId === destination,
            );
            if ((r.filaments.length && !matching.length) ||
                r.unavailable?.some(f => f.destinationId !== destination) ||
                new Set(matching.map(f => f.slot)).size !== matching.length) {
              setFeedProblem("The printer’s spool list changed. Read the spools again.");
              return;
            }
            setFilaments(matching);
            setFeedLimits({unavailable: r.unavailable, problem: r.problem, notice: r.notice});
            setLoadedFor(source);
            applyResume(r.resume, "single");
            const suggested = matching.filter((f) => f.suggested);
            const autoSlot = suggested.length === 1 ? String(suggested[0].slot) : "";
            const resolvedFromNotice = hadNoticeRef.current && !r.notice && !!autoSlot;
            hadNoticeRef.current = !!r.notice;
            if (resolvedFromNotice) {
              pickedSpoolRef.current = undefined;
              setSlot(autoSlot);
            } else {
              const priorPicked = pickedSpoolRef.current;
              const keptPicked = priorPicked
                ? matching.find((f) => sameSpoolIdentity(f, priorPicked))
                : undefined;
              if (!keptPicked) pickedSpoolRef.current = undefined;
              if (r.notice && !autoSlot) {
                setSlot(keptPicked ? String(keptPicked.slot) : "");
              } else {
                setSlot(keptPicked ? String(keptPicked.slot) : autoSlot);
              }
            }
          }
        },
        (e) => {
          if (live) setFeedProblem(String(e));
        },
      );
    return () => {
      live = false;
    };
  }, [source, feedAttempt]);
  const changePrinter = async (id: string) => {
    if (!id || changing) return;
    setChanging(true);
    setError("");
    try {
      const result = await call<{ object: Project }>("objects.selectPrinter", {
        id: project.id,
        destinationId: id,
      });
      apply(result.object);
      setSelection({source: project, destination: result.object.printerDestinationId ?? id});
    } catch (e) {
      setError(String(e));
    } finally {
      setChanging(false);
    }
  };
  // Every choice Print makes: the estimate slices exactly these, so changing one slices again.
  let pausesProblem = "";
  let pauseBeforeLayers: number[] = [];
  try {
    pauseBeforeLayers = parseLayers(pauses);
  } catch (e) {
    pausesProblem = e instanceof Error ? e.message : String(e);
  }
  const offers = (choice: string) => !plate?.sliced && caps?.[choice] === true;
  const selectedSpool = filaments.find((f) => f.destinationId === destination && String(f.slot) === slot);
  const profileFor = (index: number, spool?: Filament) =>
    canUseProfiles ? compatibleProfiles(library, caps?.filaments, spool).find(s => s.id === profiles[index]) : undefined;
  const selectedProfile = profileFor(0,selectedSpool);
  const profilePicker = (index: number, spool?: Filament, name?: string) => {
    if (!canUseProfiles || !library.length || (caps?.filaments === "ams" && !spool)) return null;
    const available = compatibleProfiles(library,caps?.filaments,spool);
    const profile = profileFor(index,spool);
    return <label className="field">
      <span>Filament Library {profile && <Swatch colour={profile.colour} opacity={profile.opacity} />}</span>
      <select aria-label={name ? "Profile for " + name : "Filament Library profile"} value={profile?.id ?? ""}
        onChange={e=>{ const id = e.target.value; profilesPickedRef.current.add(index); setProfiles(old=>({...old,[index]:id})); }}>
        <option value="">Use printer profile</option>
        {available.map(s=><option key={s.id} value={s.id}>{[s.name,s.material,s.colour].filter(Boolean).join(" · ")}</option>)}
      </select>
      {!available.length && <small>No compatible profiles for this spool.</small>}
    </label>;
  };
  const mapped = mapping && chosenSpools(mapping, mappingSlots);
  const profileIds = mapping?.filaments.map((part,i) => profileFor(part.index,mapped?.[i])?.id ?? null);
  const choices = offeredChoices(
    {
      destinationId: destination,
      quality,
      strength,
      copies,
      ...(mapping
        ? { spools: mapped, modelVersion: mapping.modelVersion,
            libraryFilamentIds: profileIds?.some(Boolean) ? profileIds : undefined }
        : published ? {} : { filament: selectedSpool, material: selectedProfile ? undefined : material || undefined,
            libraryFilamentId: selectedProfile?.id }),
      pauseBeforeLayers,
    },
    {
      capabilities: caps,
      sliced: !!plate?.sliced,
      savedCopies: initial.copies !== undefined,
    },
  );
  // Include the whole reported spool identity, including dock, nozzle and flow in its label.
  const key = JSON.stringify([source, choices]);
  const currentKey = useRef(key);
  currentKey.current = key;
  const wrongDesign = designChanged(project, estimate?.designId) || otherDesign(frozenDesign.current, estimate?.designId);
  const currentEstimate = estimateKey === key ? estimate : undefined;
  const defaults = currentEstimate && sliceSettingsText(currentEstimate);
  const shown = wrongDesign ? undefined : shownSlice(currentEstimate);
  const retainedValid =
    retainedEstimate &&
    !(designChanged(project, retainedEstimate.designId) || otherDesign(frozenDesign.current, retainedEstimate.designId)) &&
    shownSlice(retainedEstimate)
      ? retainedEstimate
      : undefined;
  const displayedEstimate = shown ? currentEstimate : retainedValid;
  const plateParts = useMemo(
    () => activePlateParts(project, frozen),
    [project.current?.parts, project.plates, project.kind, project.publishedSelection?.plateIndex, frozen],
  );
  const singleMeshPath = useMemo(
    () => (plateParts.length ? undefined : partMesh(project)),
    [plateParts.length, project.current?.model, project.current?.mergedMesh, project.kind],
  );
  const partMeshKey = plateParts.map((p) => p.mesh).join("|");
  useEffect(() => {
    let live = true;
    setMeshBytes(undefined);
    setPartMeshes(undefined);
    setMeshFailed(false);
    if (!canRead) {
      setMeshLoading(false);
      return;
    }
    if (plateParts.length) {
      setMeshLoading(true);
      void Promise.all(plateParts.map((p) => artifact(project.id, p.mesh))).then(
        (all) => {
          if (!live) return;
          setPartMeshes(all.map((bytes) => ({ bytes })));
          setMeshLoading(false);
        },
        () => {
          if (!live) return;
          setMeshFailed(true);
          setMeshLoading(false);
        },
      );
    } else if (singleMeshPath) {
      setMeshLoading(true);
      void artifact(project.id, filePath(project, singleMeshPath)).then(
        (data) => {
          if (!live) return;
          setMeshBytes(data);
          setMeshLoading(false);
        },
        () => {
          if (!live) return;
          setMeshFailed(true);
          setMeshLoading(false);
        },
      );
    } else {
      setMeshLoading(false);
    }
    return () => {
      live = false;
    };
  }, [project.id, frozenModel, project.designRevision, partMeshKey, singleMeshPath, canRead]);
  const hasLocalMesh = !meshFailed && (!!partMeshes?.length || !!meshBytes);
  const hasLocalMeshRef = useRef(hasLocalMesh);
  hasLocalMeshRef.current = hasLocalMesh;
  const livePartTints = useMemo(() => {
    if (!plateParts.length) return undefined;
    const chosenByIndex: Record<number, { colour: string; opacity?: import("./types").FilamentOpacity } | undefined> = {};
    mapping?.filaments.forEach((part, i) => {
      const chosen = mapped?.[i] ?? mapping.trays.find((t) => t.slot === mappingSlots[part.index]);
      const override = profileFor(part.index, chosen);
      if (override) chosenByIndex[part.index] = { colour: override.colour, opacity: override.opacity };
      else if (chosen) chosenByIndex[part.index] = { colour: chosen.colour, opacity: chosen.opacity };
    });
    return resolvePartTints(plateParts, mapping?.filaments ?? [], chosenByIndex).map((t) => ({
      tint: t.hex,
      opacity: t.opacity,
    }));
  }, [plateParts, mapping, mapped, mappingSlots, library, profiles, canUseProfiles, caps?.filaments]);
  const liveSingleTint = useMemo(() => {
    if (selectedProfile) return stageTint(selectedProfile.colour, selectedProfile.opacity);
    if (selectedSpool) return stageTint(selectedSpool.colour, selectedSpool.opacity);
    return stageTint();
  }, [selectedProfile, selectedSpool]);
  const stageTintSummary = livePartTints
    ? livePartTints.map((t) => `${t.tint}·${t.opacity}`).join(",")
    : `${liveSingleTint.hex}·${liveSingleTint.opacity}`;
  const liveColours = (
    mapping
      ? mapping.filaments.flatMap((part, i) => {
          const chosen = mapped?.[i] ?? mapping.trays.find((t) => t.slot === mappingSlots[part.index]);
          const override = profileFor(part.index, chosen);
          if (override)
            return [{ label: part.name ?? `Part ${part.index}`, colour: override.colour, opacity: opacityFor(override.colour, override.opacity) }];
          if (chosen)
            return [{ label: part.name ?? `Part ${part.index}`, colour: chosen.colour, opacity: opacityFor(chosen.colour, chosen.opacity) }];
          return [];
        })
      : selectedProfile
        ? [{ label: selectedProfile.name || selectedProfile.material, colour: selectedProfile.colour, opacity: opacityFor(selectedProfile.colour, selectedProfile.opacity) }]
        : selectedSpool
          ? [{ label: spoolTitle(selectedSpool), colour: selectedSpool.colour, opacity: opacityFor(selectedSpool.colour, selectedSpool.opacity) }]
          : []
  );
  const noneUsable = !filaments.length && (!!feedLimits?.unavailable?.length || !!feedLimits?.problem);
  const nothingListed = loadedFor === source && !filaments.length && !noneUsable;
  const spoolNote = selectedSpool?.suggestion ?? estimate?.spoolNote ??
    (!selectedProfile && nothingListed && caps?.filaments === "single"
      ? "Check the loaded spool against the slicer’s preset before printing." : undefined);
  const ensureCurrent = async (estimatedDesign?: string) => {
    const { object } = await call<{ object: Project }>("objects.get", {
      id: project.id,
    });
    guardPlate(object, frozen);
    if (object.current?.model !== frozenModel || designChanged(object, frozenDesign.current) ||
        designChanged(object, estimatedDesign) || otherDesign(frozenDesign.current, estimatedDesign))
      throw new Error("The model changed. Reopen Print and review it.");
    if (object.state === "printing")
      throw new Error(
        "This project already has an active print. Review its status first.",
      );
    if (object.updatedAtMs !== project.updatedAtMs)
      throw new Error("The project changed. Reopen Print and review it.");
    if (resolvedPrinter(printers, object.printerDestinationId ?? defaultDestinationId)?.id !== destination)
      throw new Error("The printer changed on another device. Reopen Print.");
    return object;
  };
  const runEstimate = async () => {
    setError("");
    const ticket = ++sequence.current;
    const submittedKey = key;
    // Keep the last valid preview visible while slicing again; only clear the current-key slice so Print waits.
    setEstimateKey(undefined);
    setCheckingCache(false);
    setEstimating(true);
    try {
      await ensureCurrent();
      if (ticket !== sequence.current || currentKey.current !== submittedKey) return;
      const baseReq = estimateRequest(project.id, choices);
      const value = await call<Estimate>(
        "objects.estimate",
        capabilities?.cachedEstimate === true ? { ...baseReq, clientId: sheetClientId.current } : baseReq,
      );
      if (ticket !== sequence.current || currentKey.current !== submittedKey) return;
      if (value.destinationId && value.destinationId !== destination)
        throw new Error("The preview belongs to another printer. Slice again.");
      await ensureCurrent(value.designId);
      if (ticket === sequence.current && currentKey.current === submittedKey) {
        setEstimate(value);
        setEstimateKey(submittedKey);
        if (shownSlice(value)) {
          setRetainedEstimate(value);
          setPreviewMode("sliced");
        }
      }
    } catch (e) {
      // The sheet moved on to newer settings (the companion stops this slice for them): this answer, a failure
      // included, is no longer the sheet's to show.
      if (ticket !== sequence.current || currentKey.current !== submittedKey)
        return;
      setEstimate(undefined);
      setEstimateKey(undefined);
      throw e;
    } finally {
      if (ticket === sequence.current) setEstimating(false);
    }
  };
  const ready =
    canRead &&
    !!destination &&
    !(offers("layerPauses") && pausesProblem) &&
    mappingLoaded === source &&
    // The server sends a `problem` only when no choice here can lift it (#912).
    !(mapping || published ? mappingLimits : feedLimits)?.problem &&
    (published || !!mapping || (loadedFor === source && (selectedSpool != null || (nothingListed && caps?.filaments !== "ams")))) &&
    // A multi-colour model prints only with a spool for every part, from one feed unless the companion says they can mix.
    !(mapping && (!chosenSpools(mapping, mappingSlots) || mixesFeeds(mapping, mappingSlots))) &&
    (!offers("copies") ||
      (Number.isInteger(copies) && copies >= 1 && copies <= 64));
  useLayoutEffect(() => {
    // Never auto-slice an unsliced model on open or when tapping spools/settings: invalidate the current slice
    // (keeping `retainedEstimate` visible with live colors), then check for an already-sliced/cached artifact.
    setEstimateKey(undefined);
    if (!ready) setEstimate(undefined);
    setError("");
    setEstimating(false);
    setCheckingCache(false);
    const ticket = ++sequence.current;
    if (hasLocalMeshRef.current) setPreviewMode("color");
    if (!ready) return;
    const submittedKey = key;
    if (plate?.sliced === true) {
      // Already-sliced 3MF: inspect/reuse immediately (0 slice_stl calls) without forcing "Slice to Print".
      void runEstimate().catch((e) => {
        if (currentKey.current === submittedKey) setError(e instanceof Error ? e.message : String(e));
      });
      return;
    }
    // Check if the companion already has a verified slice (or one running) for these exact choices.
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setCheckingCache(true);
    const probe = async (attempt: number): Promise<void> => {
      try {
        const reply = await call<{ status?: "hit" | "running" | "miss"; estimate: Estimate | null }>(
          "objects.cachedEstimate",
          { ...estimateRequest(project.id, choices), clientId: sheetClientId.current },
        );
        if (!active || ticket !== sequence.current || currentKey.current !== submittedKey) return;
        if (reply?.status === "running") {
          setCheckingCache(false);
          void runEstimate().catch((e) => {
            if (currentKey.current === submittedKey) setError(e instanceof Error ? e.message : String(e));
          });
          return;
        }
        const value = reply?.estimate;
        if (!value) {
          setCheckingCache(false);
          return;
        }
        if (value.destinationId && value.destinationId !== destination) {
          setCheckingCache(false);
          return;
        }
        await ensureCurrent(value.designId);
        if (active && ticket === sequence.current && currentKey.current === submittedKey) {
          setEstimate(value);
          setEstimateKey(submittedKey);
          if (shownSlice(value)) setRetainedEstimate(value);
          setCheckingCache(false);
        }
      } catch (e) {
        if (!active || ticket !== sequence.current || currentKey.current !== submittedKey) return;
        const msg = e instanceof Error ? e.message : String(e);
        const unsupported = /unknown[- ]method|not[- ]found|404/i.test(msg);
        if (!unsupported && attempt === 0) {
          retryTimer = setTimeout(() => { void probe(1); }, 1500);
          return;
        }
        setCheckingCache(false);
      }
    };
    void probe(0);
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [key, ready]);
  return (
    <Modal
      title={plate?.status === "printed" ? "Print this plate again" : "Print"}
      onClose={onClose}
      wide
    >
      {created && <p className="notice">Plate created. Choose the spools and check the preview before printing.</p>}
      {printer && caps?.plateLayout === true && canRead && plateEligible(project) && (
        <button onClick={() => setPlan(planPlate(printer, project, projects))}>Print Together…</button>
      )}
      {plan && <PlatePlanner plan={plan} printers={printers} finish={plate => {
        setPlan(undefined);
        if (plate) onCreated(plate);
      }} />}
      {/* #788: a draft prints, but the sheet says what wasn't checked before anything is sent. */}
      {project.current?.draft && (
        <p className="notice" data-testid="print-draft-note">
          {DRAFT_PRINT_NOTE}
        </p>
      )}
      <div className="print-layout">
        <div>
          {currentEstimate?.insertPlan && <PrintAssemblyGuide plan={currentEstimate.insertPlan} />}
          {/* Live 3D preview with selected spool colours, or on-demand sliced plate preview. */}
          <section className="what-will-print" aria-label="What will print">
            <div className="preview-header">
              <h3>{previewMode === "sliced" ? "What will print" : "Preview"}</h3>
              {!offline && !monitoring && (
                <div className="preview-mode-switch" role="tablist" aria-label="Preview mode" data-testid="print-preview-mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewMode === "color"}
                    className={previewMode === "color" ? "selected" : ""}
                    onClick={() => setPreviewMode("color")}
                  >
                    Color Preview
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewMode === "sliced"}
                    className={previewMode === "sliced" ? "selected" : ""}
                    onClick={() => setPreviewMode("sliced")}
                  >
                    Sliced Preview
                  </button>
                </div>
              )}
            </div>
            {liveColours.length > 0 && !offline && !monitoring && (
              <div
                className="live-preview-colours"
                data-testid="live-preview-colours"
                data-preview-colours={liveColours.map((c) => c.colour).join(",")}
                data-preview-opacities={liveColours.map((c) => c.opacity).join(",")}
              >
                {liveColours.map((c, idx) => (
                  <span key={idx}>
                    <Swatch colour={c.colour} opacity={c.opacity} />{" "}
                    {c.opacity === "opaque" ? c.label : `${c.label} (${c.opacity})`}
                  </span>
                ))}
              </div>
            )}
            {offline ? (
              <p className="notice" role="status">{printer.name} is offline. Choose another printer or wait for it to reconnect.</p>
            ) : monitoring ? (
              <p>This connection shows printer status only. Choose another printer to preview or print this model.</p>
            ) : previewMode === "color" && hasLocalMesh ? (
              <>
                <div
                  className="print-3d-preview"
                  data-testid="print-3d-stage"
                  data-stage-tints={stageTintSummary}
                >
                  {partMeshes?.length ? (
                    <ModelStage
                      parts={partMeshes}
                      partTints={livePartTints}
                      compact
                      onError={() => setMeshFailed(true)}
                    />
                  ) : (
                    <ModelStage
                      bytes={meshBytes}
                      tint={liveSingleTint.hex}
                      opacity={liveSingleTint.opacity}
                      compact
                      onError={() => setMeshFailed(true)}
                    />
                  )}
                </div>
                <small>
                  {estimating
                    ? "Slicing it to show you…"
                    : !shown
                      ? "Instant 3D color preview. Click Slice to Print to verify the sliced file."
                      : "Instant 3D color preview. Switch to Sliced Preview to inspect the G-code."}
                </small>
              </>
            ) : displayedEstimate?.preview ? (
              <>
                {displayedEstimate.preview.views.map((view) => {
                  const primary = liveColours[0];
                  const pendingTint = !shown && !!primary;
                  const imgOpacity =
                    !pendingTint || !primary
                      ? 1
                      : primary.opacity === "clear"
                        ? 0.45
                        : primary.opacity === "translucent"
                          ? 0.72
                          : 1;
                  return (
                    <figure key={view.name}>
                      <div className="preview-frame">
                        <img
                          className="print-preview"
                          src={`data:image/png;base64,${view.png}`}
                          alt={view.label}
                          width={view.width}
                          height={view.height}
                          style={imgOpacity === 1 ? undefined : { opacity: imgOpacity }}
                        />
                        {pendingTint && primary && (
                          <span
                            className="live-preview-tint"
                            data-testid="live-preview-tint"
                            style={{
                              backgroundColor: tintedColour(primary.colour, primary.opacity),
                              opacity: primary.opacity === "clear" ? 0.08 : 0.16,
                            }}
                          />
                        )}
                      </div>
                      <figcaption>{view.label}</figcaption>
                    </figure>
                  );
                })}
                <small>
                  {estimating
                    ? "Slicing it to show you…"
                    : !shown
                      ? "Click Slice to Print to update the slice for your new choices."
                      : "Drawn from the sliced file Print sends."}
                </small>
              </>
            ) : meshLoading && previewMode === "color" ? (
              <p>Loading 3D preview…</p>
            ) : estimating ? (
              <p>Slicing it to show you…</p>
            ) : currentEstimate ? (
              <p>
                Update {printer?.backend || "your printer service"} in Settings
                → Printers so Counterpart can show you what will print.
              </p>
            ) : (
              <p>Choose your filament and settings, then click Slice to Print.</p>
            )}
          </section>
          {(project.plates?.length ?? 0) > 1 ? (
            <label className="field">
              Plate
              <select
                value={frozen ?? ""}
                disabled={changing || choosingPlate || !canSelectPlate(project)}
                onChange={(e) => void choosePlate(e.target.value)}
              >
                {project.plates!.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {new Set(project.plates!.map((x) => x.fileIndex)).size > 1 && p.fileName && !p.name?.startsWith(p.fileName + " · ")
                      ? ` · ${p.fileName}`
                      : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <h4>{plate?.name ?? project.title}</h4>
          )}
          {plate && (
            <small>
              {plate.fileName && !plate.name?.startsWith(plate.fileName + " · ") && plate.fileName + " · "}{plateStatusText(plate)}
            </small>
          )}
          <p>
            {currentEstimate
              ? `${duration(currentEstimate.seconds)} · ${currentEstimate.grams === undefined ? "Weight unavailable" : `${currentEstimate.grams.toFixed(1)} g`}${currentEstimate.layers ? ` · ${currentEstimate.layers} layers` : ""}`
              : estimating
                ? (plate?.sliced === true ? "Checking sliced file…" : "Slicing with the settings you chose…")
                : checkingCache
                  ? "Checking for an existing slice…"
                  : "Choose your filament and settings, then click Slice to Print."}
          </p>
          {defaults && <p className="muted">{defaults}</p>}
          {currentEstimate?.processNote && <p className="muted">{currentEstimate.processNote}</p>}
          {currentEstimate?.slicerWarning && <p className="notice">{currentEstimate.slicerWarning}</p>}
          {currentEstimate?.warnings?.map((w) => (
            <p className="notice" key={w}>
              {w}
            </p>
          ))}
        </div>
        <div className="form">
          <label className="field">
            Printer
            <select
              value={destination}
              disabled={changing || choosingPlate}
              onChange={(e) => void changePrinter(e.target.value)}
            >
              <option disabled value="">Choose a printer…</option>
              {!printers.length && (
                <option value="">Add a printer in Settings</option>
              )}
              {printers.map((p) => (
                <option value={p.id} key={p.id} disabled={isMonitoring(p) || p.state === "offline"}>
                  {p.name} · {printerStatus(p)}
                </option>
              ))}
            </select>
          </label>
          {printer?.printAdvisory && (
            <p className="print-advisory" role="note">
              {printer.printAdvisory.message}
            </p>
          )}
          {!monitoring && !offline && <>
          {plate?.sliced === true && (
            <p className="hint" data-testid="sliced-file-settings-note">
              Uses the settings saved in this sliced file.
            </p>
          )}
          <div className="two-columns">
            <label className="field">
              Quality
              <select
                disabled={caps?.quality !== true || plate?.sliced === true}
                value={quality}
                onChange={(e) => {
                  setQuality(e.target.value);
                  qualityPickedRef.current = true;
                  setQualityPicked(true);
                }}
              >
                <option value="draft">Draft</option>
                <option value="standard">Standard</option>
                <option value="fine">Fine</option>
              </select>
            </label>
            <label className="field">
              Strength
              <select
                disabled={caps?.strength !== true || plate?.sliced === true}
                value={strength}
                onChange={(e) => {
                  setStrength(e.target.value);
                  strengthPickedRef.current = true;
                  setStrengthPicked(true);
                }}
              >
                <option value="standard">Standard</option>
                <option value="strong">Strong</option>
                <option value="max">Maximum</option>
              </select>
            </label>
          </div>
          {designerSettingsWords(project, quality, strength) && (
            <p className="hint">{designerSettingsWords(project, quality, strength)}</p>
          )}
          {estimate?.ownSettingsUpdate && <p className="hint">{estimate.ownSettingsUpdate}</p>}
          <label className="field">
            Copies
            <input
              type="number"
              min={1}
              max={64}
              value={copiesInput}
              disabled={caps?.copies !== true || plate?.sliced === true}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                copiesPickedRef.current = true;
                setCopiesInput(raw);
                const parsed = Number.parseInt(raw, 10);
                if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 64) {
                  setCopies(parsed);
                }
              }}
              onChange={(e) => {
                const raw = e.target.value;
                copiesPickedRef.current = true;
                setCopiesInput(raw);
                const parsed = Number.parseInt(raw, 10);
                if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 64) {
                  setCopies(parsed);
                }
              }}
              onBlur={() => {
                const clamped = Math.min(64, Math.max(1, Number.parseInt(copiesInput, 10) || copies || 1));
                setCopies(clamped);
                setCopiesInput(String(clamped));
              }}
            />
          </label>
          {libraryError && <small className="error">{libraryError}</small>}
          {mapping && <SpoolRack showReasons={false} filaments={mapping.trays} unavailable={mappingLimits?.unavailable} />}
          {mapping && (
            <fieldset className="field part-colours">
              <legend>Colours</legend>
              {mapping.filaments.map((part) => (
                <div key={part.index}>
                <label className="field">
                  <span>
                    <Swatch colour={part.colour ?? "#808080"} />{" "}
                    {part.name ?? `Part ${part.index}`}
                  </span>
                  <select
                    aria-label={`Spool for ${part.name ?? `part ${part.index}`}`}
                    value={mappingSlots[part.index] ?? ""}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      profilesPickedRef.current.add(part.index);
                      setProfiles(old => ({...old,[part.index]:""}));
                      setMappingSlots(old => ({ ...old, [part.index]: next }));
                    }}
                  >
                    {mappingSlots[part.index] === undefined && <option value="">Choose a spool</option>}
                    {spoolOptions(mapping.trays, mappingLimits)}
                  </select>
                </label>
                  {profilePicker(part.index, mapping.trays.find(f=>f.slot===mappingSlots[part.index]), part.name ?? "part " + part.index)}
                  {partNote(mapping, part, mappingSlots) && <small>{partNote(mapping, part, mappingSlots)}</small>}
                </div>
              ))}
              {mixesFeeds(mapping, mappingSlots) && (
                <p className="hint">One print feeds from one source: put every colour on AMS spools, or every colour on the external spool.</p>
              )}
            </fieldset>
          )}
          {(mapping || published) && <SpoolNotes {...mappingLimits} readAgain={() => setMappingAttempt((n) => n + 1)} />}
          {!mapping && !published && (<>
          {feedLimits?.notice && (
            <div className="notice spool-notice" role="alert" data-testid="spool-notice">
              <p>{feedLimits.notice}</p>
              <button
                type="button"
                onClick={() => setFeedAttempt((n) => n + 1)}
              >
                Read Again
              </button>
            </div>
          )}
          {selectedSpool && (
            <div className="selected-spool-header" data-testid="selected-spool-header">
              <Swatch colour={selectedSpool.colour} opacity={selectedSpool.opacity} />
              <div>
                <strong>{selectedSpool.label ?? selectedSpool.material}</strong>
                {selectedSpool.label && <small>{selectedSpool.name}</small>}
              </div>
            </div>
          )}
          <SpoolRack
            showReasons={false}
            filaments={filaments}
            unavailable={feedLimits?.unavailable}
            selectedSlot={selectedSpool?.slot}
            onSelect={(f) => {
              pickedSpoolRef.current = f;
              setSlot(String(f.slot));
              profilesPickedRef.current.add(0);
              setProfiles({});
            }}
          />
          {(!!filaments.length || !!feedLimits?.unavailable?.length) && <label className="field">
            Loaded filament
            <select
              value={slot}
              onChange={(e) => {
                const next = e.target.value;
                pickedSpoolRef.current = filaments.find((f) => String(f.slot) === next);
                setSlot(next);
                profilesPickedRef.current.add(0);
                setProfiles({});
              }}
            >
              <option value="">Choose a spool</option>
              {spoolOptions(filaments, feedLimits)}
            </select>
          </label>}
          {profilePicker(0, selectedSpool)}
          {spoolNote && <p className="hint">{spoolNote}</p>}
          <SpoolNotes unavailable={feedLimits?.unavailable} readAgain={() => setFeedAttempt((n) => n + 1)}
            problem={feedProblem || feedLimits?.problem ||
              (noneUsable ? "None of the loaded spools can be used for this print."
                : nothingListed && caps?.filaments === "ams" ? "No loaded spools were reported." : undefined)} />
          {!selectedProfile && caps?.materialChoice === true && nothingListed && !feedProblem && caps.filaments !== "ams" && (
            <label className="field">
              What’s loaded?
              <select
                value={material}
                onChange={(e) => setMaterial(e.target.value)}
              >
                <option value="">Use printer profile</option>
                {["PLA", "PETG", "ABS", "ASA", "TPU"].map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
          )}
          </>)}
          {offers("layerPauses") && !plate?.sliced && (
            <details className="manual-stops">
              <summary>Advanced{pauses.trim() ? " · manual stops" : ""}</summary>
              <label className="field">
                Stop before layers
                <input
                  placeholder="3, 20"
                  value={pauses}
                  onChange={(e) => {
                    pausesPickedRef.current = true;
                    setPauses(e.target.value);
                  }}
                />
                <small>These stops are in addition to the automatic pauses for this design.</small>
              </label>
            </details>
          )}
          {pausesProblem && offers("layerPauses") && <small className="error">{pausesProblem}</small>}
          {shown && (
            <Action
              disabled={!ready || estimating}
              run={runEstimate}
              onError={setError}
            >
              Slice again
            </Action>
          )}
          </>}
        </div>
      </div>
      {(stale || wrongDesign) && (
        <p role="alert" className="error">
          The plate or model changed on another device. Close Print and review
          the current selection.
        </p>
      )}
      {mappingProblem && (
        <p role="alert" className="error">
          {mappingProblem}{" "}
          <button onClick={() => setMappingAttempt((n) => n + 1)}>
            Try Again
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {canPrepare && printNeedsCheck(project) && (
        <label className="notice">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
          />{" "}
          Counterpart couldn’t tell whether the last send of this plate reached
          the printer. I checked: it isn’t already printing this.
        </label>
      )}
      {/* Beside Print: what to load by hand is read before anything is sent. */}
      {loadedByHand(mapping ? partSpools(mapping, mappingSlots) : [selectedSpool]).map((f) => (
        <p className="notice spool-loading" key={f.slot}>
          <strong>{spoolTitle(f)}</strong>{"\n"}{f.manualFeedNote}
        </p>
      ))}
      <div className="dialog-actions">
        <button onClick={onClose}>Cancel</button>
        {shown ? (
          <Action
            className="primary"
            disabled={
              !ready ||
              estimating ||
              project.state === "printing" ||
              (printNeedsCheck(project) && !checked)
            }
            onError={setError}
            run={async () => {
              // Everything as it is on screen at this press, the checked send too: what is read next never replaces it.
              const request = shown && printRequest(project.id, choices, shown, frozen, printNeedsCheck(project) && checked,
                capabilities?.defaultPrinter === true ? currentEstimate?.destinationId : undefined, currentEstimate?.designId, project.printCheckId);
              await ensureCurrent(currentEstimate?.designId);
              if (offers("layerPauses")) parseLayers(pauses, currentEstimate?.layers);
              if (!request || currentKey.current !== key)
                throw new Error("Open Print to see what will print.");
              const result = await call<{ object: Project }>("objects.print", request);
              apply(result.object);
              onClose();
            }}
          >
            Print on {printer?.name ?? "printer"}
          </Action>
        ) : (
          <button
            className="primary"
            disabled={
              !ready ||
              estimating ||
              stale ||
              wrongDesign ||
              project.state === "printing"
            }
            onClick={() =>
              void runEstimate().catch((e) =>
                setError(e instanceof Error ? e.message : String(e)),
              )
            }
          >
            {estimating
              ? (plate?.sliced === true ? "Checking sliced file…" : "Slicing…")
              : checkingCache
                ? "Checking…"
                : (plate?.sliced === true ? "Check Sliced File" : "Slice to Print")}
          </button>
        )}
      </div>
    </Modal>
  );
}
