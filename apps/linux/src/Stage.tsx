import { useEffect, useRef, useState } from "react";
import { artifact } from "./bridge";
import type { FilamentOpacity, Project } from "./types";
import { canLocate, isPlacementSurface, supportsPlacement, filePath, gallery, drawnColour, photoPicture, still, sizeText, stageStill, pictureClock, type GalleryKind, type Still } from "./gallery";
const PICTURE_CACHE_MAX = 128;
const pictureCache = new Map<string, string>();
/** Only generated pictures have a content-specific path. The same
 * current/renders/... path can contain a different design after an edit. */
export function pictureKey(id: string, path: string, revision?: number): string {
  return `${id}\0${path}\0${path.startsWith("pictures/") ? "" : revision ?? ""}`;
}
function getCachedPicture(key: string): string | undefined {
  const url = pictureCache.get(key);
  if (url === undefined) return undefined;
  pictureCache.delete(key);
  pictureCache.set(key, url);
  return url;
}
function putCachedPicture(key: string, url: string): string {
  const existing = pictureCache.get(key);
  if (existing !== undefined) {
    pictureCache.delete(key);
    if (existing !== url) URL.revokeObjectURL(existing);
  }
  pictureCache.set(key, url);
  while (pictureCache.size > PICTURE_CACHE_MAX) {
    const oldestKey = pictureCache.keys().next().value!;
    const oldestUrl = pictureCache.get(oldestKey)!;
    pictureCache.delete(oldestKey);
    URL.revokeObjectURL(oldestUrl);
  }
  return url;
}
function evictCachedPicture(key: string, expectedUrl?: string): void {
  const existing = pictureCache.get(key);
  if (existing !== undefined && (!expectedUrl || existing === expectedUrl)) {
    pictureCache.delete(key);
    URL.revokeObjectURL(existing);
  }
}
function hasValidNormals(geometry: {
  getAttribute: (name: string) => { array: ArrayLike<number>; count: number } | undefined;
}): boolean {
  const normal = geometry.getAttribute("normal");
  if (!normal || normal.count === 0) return false;
  const arr = normal.array;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] !== 0) return true;
  }
  return false;
}
export function Picture({
  id,
  path,
  revision,
  alt,
  className = "",
  onFailed,
  loadingText = "Loading preview…",
}: {
  id: string;
  path?: string;
  revision?: number;
  alt: string;
  className?: string;
  /** Called when the picture can't be fetched or decoded, so a caller can hide what it framed (review F2 on #456). */
  onFailed?: () => void;
  /** What the placeholder says while the picture comes. */
  loadingText?: string;
}) {
  const key = path ? pictureKey(id, path, revision) : undefined;
  const cacheable = revision !== undefined || path?.startsWith("pictures/") === true;
  const [image, setImage] = useState<{key: string; url: string}>();
  const src = image && image.key === key ? image.url : undefined;
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(false);
    if (!path || !key) {
      setImage(undefined);
      return;
    }
    let ownedUrl: string | undefined;
    const cached = cacheable ? getCachedPicture(key) : undefined;
    if (cached) {
      setImage({ key, url: cached });
      return;
    }
    setImage(undefined);
    void artifact(id, path).then(
      (bytes) => {
        if (!live) return;
        const already = cacheable ? getCachedPicture(key) : undefined;
        if (already) {
          setImage({ key, url: already });
          return;
        }
        const ext = path.split(".").pop()?.toLowerCase();
        const type = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
        if (cacheable) putCachedPicture(key, url);
        else ownedUrl = url;
        setImage({ key, url });
      },
      () => {
        if (live) {
          setFailed(true);
          onFailed?.();
        }
      },
    );
    return () => {
      live = false;
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
  }, [id, path, key, cacheable]);
  return src ? (
    <img
      className={className}
      src={src}
      alt={alt}
      onError={() => {
        if (key && cacheable) evictCachedPicture(key, src);
        setFailed(true);
        setImage(undefined);
        onFailed?.();
      }}
    />
  ) : (
    <div className={`picture-placeholder ${className}`} aria-label={alt}>
      {failed ? "Preview unavailable" : path ? loadingText : "◇"}
    </div>
  );
}
/** The neutral material every layout uses for a part with no spool. */
export const NEUTRAL_MATERIAL = 0x94949a;
function materialPropsFor(tint?: string, opacity?: FilamentOpacity) {
  if (opacity === "clear") {
    return { hex: 0xdce6f2, alpha: 0.32, roughness: 0.18, transparent: true };
  }
  const match = tint ? /^#([0-9a-fA-F]{6})/.exec(tint.trim()) : null;
  const hex = match ? parseInt(match[1]!, 16) : NEUTRAL_MATERIAL;
  const alpha = opacity === "translucent" ? 0.62 : 1;
  return {
    hex,
    alpha,
    roughness: opacity === "translucent" ? 0.35 : 0.6,
    transparent: alpha < 1,
  };
}
/**
 * `tint` is the spool the part prints in (`#RRGGBB`); without one, the neutral material every layout uses. `parts` (#691)
 * draws several meshes in one frame instead, each in its own tint, centred together so they keep their places.
 * `partTints` updates per-part colors/opacities instantaneously without recreating WebGL or re-parsing STLs.
 */
export function ModelStage({
  bytes,
  tint,
  opacity,
  parts,
  partTints,
  compact = false,
  onError,
}: {
  bytes?: Uint8Array;
  tint?: string;
  opacity?: FilamentOpacity;
  parts?: { bytes: Uint8Array; tint?: string; opacity?: FilamentOpacity }[];
  partTints?: { tint?: string; opacity?: FilamentOpacity }[];
  compact?: boolean;
  onError?: (message: string) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const action = useRef<(a: string) => void>(() => {});
  const sceneState = useRef<{
    materials: {
      color: { setHex: (hex: number) => unknown };
      transparent: boolean;
      opacity: number;
      roughness: number;
      needsUpdate: boolean;
    }[];
    render: () => void;
  } | null>(null);
  const tintRef = useRef(tint);
  tintRef.current = tint;
  const opacityRef = useRef(opacity);
  opacityRef.current = opacity;
  const partTintsRef = useRef(partTints);
  partTintsRef.current = partTints;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const [error, setError] = useState("");
  const [facts, setFacts] = useState("");
  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    setError("");
    void Promise.all([
      import("three"),
      import("three/addons/loaders/STLLoader.js"),
      import("three/addons/controls/OrbitControls.js"),
    ])
      .then(([T, { STLLoader }, { OrbitControls }]) => {
        if (disposed || !element.current) return;
        let renderer: InstanceType<typeof T.WebGLRenderer> | undefined;
        const pieces = parts ?? (bytes ? [{ bytes, tint: tintRef.current, opacity: opacityRef.current }] : []);
        const geometries: ReturnType<InstanceType<typeof STLLoader>["parse"]>[] = [];
        const materials: InstanceType<typeof T.MeshStandardMaterial>[] = [];
        try {
          const box = new T.Box3();
          for (const piece of pieces) {
            const buffer =
              piece.bytes.byteOffset === 0 &&
              piece.bytes.byteLength === piece.bytes.buffer.byteLength &&
              piece.bytes.buffer instanceof ArrayBuffer
                ? piece.bytes.buffer
                : (piece.bytes.buffer.slice(
                    piece.bytes.byteOffset,
                    piece.bytes.byteOffset + piece.bytes.byteLength,
                  ) as ArrayBuffer);
            const geometry = new STLLoader().parse(buffer);
            geometries.push(geometry);
            if (!geometry.getAttribute("position")?.count)
              throw new Error("This STL has no viewable geometry.");
            geometry.computeBoundingBox();
            box.union(geometry.boundingBox!);
          }
          if (!geometries.length) throw new Error("This STL has no viewable geometry.");
          const centre = box.getCenter(new T.Vector3());
          for (const geometry of geometries) {
            geometry.translate(-centre.x, -centre.y, -centre.z);
            if (!hasValidNormals(geometry)) {
              geometry.computeVertexNormals();
            }
          }
          const span = box.getSize(new T.Vector3());
          const radius = Math.max(span.x, span.y, span.z);
          if (!Number.isFinite(radius) || radius <= 0)
            throw new Error("This STL has invalid dimensions.");
          renderer = new T.WebGLRenderer({
            antialias: true,
            alpha: true,
            powerPreference: "low-power",
          });
          renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
          renderer.setClearColor(0, 0);
          renderer.outputColorSpace = T.SRGBColorSpace;
          const canvas = renderer.domElement;
          canvas.setAttribute(
            "aria-label",
            "3D model. Drag to orbit, scroll to zoom, or use the buttons below.",
          );
          canvas.setAttribute("role", "img");
          element.current.replaceChildren(canvas);
          const scene = new T.Scene();
          const model = new T.Group();
          geometries.forEach((geometry, i) => {
            const liveOverride = partTintsRef.current?.[i];
            const props = materialPropsFor(
              liveOverride?.tint ?? pieces[i]!.tint,
              liveOverride?.opacity ?? pieces[i]!.opacity,
            );
            const material = new T.MeshStandardMaterial({
              color: props.hex,
              metalness: 0.08,
              roughness: props.roughness,
              transparent: props.transparent,
              opacity: props.alpha,
              side: T.DoubleSide,
            });
            materials.push(material);
            model.add(new T.Mesh(geometry, material));
          });
          model.rotation.x = -Math.PI / 2;
          scene.add(model);
          scene.add(new T.HemisphereLight(0xffffff, 0x4e5b57, 1.4));
          const light = new T.DirectionalLight(0xffffff, 2);
          light.position.set(4, 6, 5);
          scene.add(light);
          const fill = new T.DirectionalLight(0xc6d6ff, 1);
          fill.position.set(-4, 0, -3);
          scene.add(fill);
          const camera = new T.PerspectiveCamera(
            36,
            1,
            radius / 1000,
            radius * 100,
          );
          const home = () =>
            camera.position.set(radius * 1.25, radius * 0.85, radius * 1.7);
          home();
          const controls = new OrbitControls(camera, canvas);
          controls.enableDamping = false;
          controls.minDistance = radius * 0.15;
          controls.maxDistance = radius * 8;
          let frame = 0;
          const render = () => {
            if (frame || disposed || document.hidden) return;
            frame = requestAnimationFrame(() => {
              frame = 0;
              renderer?.render(scene, camera);
            });
          };
          controls.addEventListener("change", render);
          const resize = () => {
            if (!element.current) return;
            const { width, height } = element.current.getBoundingClientRect();
            renderer!.setSize(width, height);
            camera.aspect = width / Math.max(height, 1);
            camera.updateProjectionMatrix();
            render();
          };
          const observer = new ResizeObserver(resize);
          observer.observe(element.current);
          document.addEventListener("visibilitychange", render);
          action.current = (a) => {
            if (a === "reset") {
              home();
              controls.target.set(0, 0, 0);
            } else if (a === "left" || a === "right") {
              camera.position.applyAxisAngle(
                new T.Vector3(0, 1, 0),
                a === "left" ? 0.25 : -0.25,
              );
            } else camera.position.multiplyScalar(a === "in" ? 0.8 : 1.25);
            controls.update();
            render();
          };
          sceneState.current = { materials, render };
          controls.update();
          resize();
          const gl = renderer.getContext();
          const info = gl.getExtension("WEBGL_debug_renderer_info");
          setFacts(
            `${(geometries.reduce((n, g) => n + g.getAttribute("position").count, 0) / 3) | 0} triangles${geometries.length > 1 ? ` in ${geometries.length} parts` : ""} · WebGL 2 · ${info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)}`,
          );
          cleanup = () => {
            sceneState.current = null;
            cancelAnimationFrame(frame);
            observer.disconnect();
            document.removeEventListener("visibilitychange", render);
            controls.dispose();
            geometries.forEach((g) => g.dispose());
            materials.forEach((m) => m.dispose());
            renderer?.dispose();
            renderer?.forceContextLoss();
            canvas.remove();
            action.current = () => {};
          };
        } catch (e) {
          geometries.forEach((g) => g.dispose());
          materials.forEach((m) => m.dispose());
          renderer?.dispose();
          const msg =
            e instanceof Error
              ? e.message
              : "3D preview unavailable on this graphics driver.";
          setError(msg);
          onErrorRef.current?.(msg);
        }
      })
      .catch((e) => {
        const msg = String(e);
        setError(msg);
        onErrorRef.current?.(msg);
      });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [bytes, parts]);
  useEffect(() => {
    if (!sceneState.current) return;
    if (parts) {
      if (!partTints) return;
      sceneState.current.materials.forEach((material, i) => {
        const props = materialPropsFor(partTints[i]?.tint, partTints[i]?.opacity);
        material.color.setHex(props.hex);
        material.transparent = props.transparent;
        material.opacity = props.alpha;
        material.roughness = props.roughness;
        material.needsUpdate = true;
      });
      sceneState.current.render();
      return;
    }
    const props = materialPropsFor(tint, opacity);
    for (const material of sceneState.current.materials) {
      material.color.setHex(props.hex);
      material.transparent = props.transparent;
      material.opacity = props.alpha;
      material.roughness = props.roughness;
      material.needsUpdate = true;
    }
    sceneState.current.render();
  }, [tint, opacity, parts, partTints]);
  return (
    <div className={compact ? "model-view compact" : "model-view"}>
      <div className="canvas" ref={element} />
      {error && (
        <p role="alert" className="stage-error">
          {error} Use the still preview or open in a modeling app.
        </p>
      )}
      <div className="orbit-tools" aria-label="3D view controls">
        <button type="button" onClick={() => action.current("left")} aria-label="Orbit left">
          ↶
        </button>
        <button
          type="button"
          onClick={() => action.current("right")}
          aria-label="Orbit right"
        >
          ↷
        </button>
        <button type="button" onClick={() => action.current("in")} aria-label="Zoom in">
          +
        </button>
        <button type="button" onClick={() => action.current("out")} aria-label="Zoom out">
          −
        </button>
        <button type="button" onClick={() => action.current("reset")}>Reset view</button>
      </div>
      {!compact && (
        <details className="graphics">
          <summary>Rendering details</summary>
          {facts}
          <p>
            WebKit may mask the GPU identity. System graphics diagnostics are
            authoritative.
          </p>
        </details>
      )}
    </div>
  );
}
/**
 * The one still picture on a project's stage (review B1/S7 on #539, CounterpartKit `Project.still(for:)`): every still
 * goes through it, and it is never a bare mark. Shown: the picture. Waiting: what is coming, in one line, and only while
 * something is running or for a short while (#626, `stageStill`). Not available: a symbol and one line saying so, with
 * Try again where it can help. Never a picture of something else.
 */
export function StagePicture({ project, still: shown, label, unavailableLine, role, also }: {
  project: Project; still: Still; label: string; unavailableLine: string;
  /** The gallery entry's kind, so a picture the computer never drew settles into its reason (#626). */
  role?: GalleryKind;
  /** A second sentence for the settled reason: where else to see it ("Explore in 3D shows the model itself."). */
  also?: string;
}) {
  const [failedKey, setFailedKey] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const path = typeof shown === "object" ? shown.picture : undefined;
  const picture = path ? pictureKey(project.id, path, project.updatedAtMs) : undefined;
  const waitingKey = `${project.id}#${role ?? ""}#${label}#${shown === "waiting" ? "waiting" : path ?? "none"}#${attempt}`;
  // Every new thing to wait for starts its own clock; Try again starts it again (`pictureClock`).
  const [, setTick] = useState(0);
  const clock = useRef<ReturnType<typeof pictureClock>>(undefined);
  clock.current ??= pictureClock(() => setTick((n) => n + 1));
  useEffect(() => clock.current!.watch(waitingKey, shown === "waiting"), [waitingKey]);
  useEffect(() => () => clock.current?.stop(), []);
  const settled = stageStill(project, shown, label, unavailableLine, clock.current.waited(waitingKey), role);
  const coming = `${label}: coming from your computer`;
  if (path && failedKey !== picture)
    return (
      <Picture key={`${path}#${attempt}`} id={project.id} path={path} revision={project.updatedAtMs} alt={`${label}, as your computer drew it`} className="hero-picture"
        loadingText={coming} onFailed={() => setFailedKey(picture)} />
    );
  const settledLine = settled.state === "picture" ? "" : settled.state === "not available" && settled.retry && also ? `${settled.line} ${also}` : settled.line;
  const line = path ? "The picture didn't come from your computer." : settledLine;
  const retry = !!path || (settled.state === "not available" && settled.retry);
  const state = !path && settled.state === "waiting" ? "loading" : "not available";
  return (
    <div className="picture-placeholder hero-picture stage-still" role="img" aria-label={`${label}. ${line}`} data-state={state}>
      <span aria-hidden="true">{state === "loading" ? "…" : "◇"}</span>
      <p>{line}</p>
      {retry && (
        <button onClick={() => { setFailedKey(undefined); setAttempt((n) => n + 1); }}>Try again</button>
      )}
    </div>
  );
}

/**
 * The project's pictures: each entry of its gallery (what will print in its spool, the two together, what was
 * scanned, a designer's plates), one at a time, chosen by a row of labels under the stage; none for one entry. The
 * part turns in 3D in its spool; the others show the pictures the computer drew of them.
 */
export function Stage({
  project,
  locate,
  requestedEntry,
  onHandledRequest,
}: {
  project: Project;
  locate?: (refresh: boolean) => void;
  requestedEntry?: string;
  onHandledRequest?: () => void;
}) {
  const entries = gallery(project);
  const [chosen, setChosen] = useState<string>();
  useEffect(() => {
    if (!requestedEntry) return;
    setChosen(requestedEntry);
    setMode("still");
    onHandledRequest?.();
  }, [requestedEntry, onHandledRequest]);
  const entry = entries.find((e) => e.id === chosen) ?? entries[0];
  const [mode, setMode] = useState<"still" | "3d">("still");
  const [bytes, setBytes] = useState<Uint8Array>();
  const [partBytes, setPartBytes] = useState<{ bytes: Uint8Array; tint?: string }[]>();
  const [error, setError] = useState("");
  const [renderIndex, setRenderIndex] = useState(0);
  const model = project.current?.model;
  const renders = project.current?.renders ?? [];
  // #691: a multi-part design turns part by part, each in its own colour (floored on the dark stage).
  // A kit's plate drawn by its parts turns too.
  const parts = (entry?.kind === "part" || entry?.kind === "plate") && "parts" in entry.drawing ? entry.drawing.parts : undefined;
  const turnable = !!parts || (entry?.kind === "part" && "model" in entry.drawing && !!model);
  const canTurn = turnable && (!!parts || filePath(project, "model.stl").toLowerCase().endsWith(".stl"));
  // The pass's own views stay one click away on the part while the computer hasn't drawn its picture.
  const showRenders = entry?.kind === "part" && !project.pictures?.part && renders.length > 1;
  // With nothing in the gallery yet (photos sent, no model): the subject the computer cut out, as on its card; a
  // published model's own page picture before its file is here. Otherwise the stage says it is coming or that it can't.
  const first = photoPicture(project) ?? project.credit?.thumbnail;
  const shown: Still = showRenders
    ? { picture: renders[renderIndex] ?? renders[0]! }
    : entry
      ? (() => { const s = still(project, entry); return typeof s === "object" ? { picture: filePath(project, s.picture) } : s; })()
      : first ? { picture: first } : project.state === "new" || project.state === "touching-up" ? "waiting" : "not available";
  useEffect(() => {
    setMode("still");
    setBytes(undefined);
    setPartBytes(undefined);
    setError("");
    setRenderIndex(0);
  }, [project.id, model, project.passes.at(-1)?.endedAtMs, entry?.id]);
  useEffect(() => {
    if (mode !== "3d" || !parts) return;
    let live = true;
    void Promise.all(parts.map((part) => artifact(project.id, part.mesh))).then(
      (all) => {
        if (live) setPartBytes(all.map((data, i) => ({ bytes: data, ...(parts[i]!.colour.startsWith("#") ? { tint: drawnColour(parts[i]!.colour) } : {}) })));
      },
      (e) => {
        if (live) setError(String(e));
      },
    );
    return () => {
      live = false;
      setPartBytes(undefined);
    };
    // #691: parts remade after the project was ready keep their names; the event that says so (designRevision) redraws them.
  }, [mode, parts?.map((part) => part.mesh).join("|"), project.id, model, project.designRevision]);
  useEffect(() => {
    if (mode !== "3d" || !turnable || parts) return;
    let live = true;
    void artifact(project.id, filePath(project, "model.stl")).then(
      (data) => {
        if (live) setBytes(data);
      },
      (e) => {
        if (live) setError(String(e));
      },
    );
    return () => {
      live = false;
      setBytes(undefined);
    };
  }, [mode, turnable, project.id, model]);
  // The stage's material colour: floored so a dark spool reads on the dark stage; swatches keep the real colour.
  const tint = entry && entry.colour.startsWith("#") ? drawnColour(entry.colour) : undefined;
  return (
    <section className="stage" aria-label="Project pictures">
      {mode === "3d" && turnable ? (
        parts && partBytes ? (
          <ModelStage parts={partBytes} />
        ) : !parts && bytes ? (
          <ModelStage bytes={bytes} tint={tint} />
        ) : (
          <p>{error || "Opening model…"}</p>
        )
      ) : (
        <StagePicture project={project} still={shown} label={entry?.label ?? (first ? "Your photo" : project.title ?? "Your project")}
          role={entry?.kind} also={canTurn ? (parts && parts.length > 1 ? `Explore in 3D shows its ${parts.length} parts, each in its own colour.` : "Explore in 3D shows the model itself.") : undefined}
          unavailableLine={!entry ? "Nothing to show yet." : entry.kind === "plate" ? "No picture of this plate came with the file." : "Your computer couldn't draw a picture of this."} />
      )}
      {entries.length > 1 && (
        <div className="gallery-labels" role="tablist" aria-label="Pictures">
          {entries.map((e) => (
            <button key={e.id} role="tab" aria-selected={e.id === entry?.id} onClick={() => setChosen(e.id)}>
              {e.label}
            </button>
          ))}
        </div>
      )}
      <div className="stage-switch">
        <button aria-pressed={mode === "still"} onClick={() => setMode("still")}>
          Still
        </button>
        <button aria-pressed={mode === "3d"} disabled={!canTurn} onClick={() => setMode("3d")}>
          Explore in 3D
        </button>
        {isPlacementSurface(entry?.kind) && project.current?.togetherNotice && <span role="status">{project.current.togetherNotice}</span>}
        {isPlacementSurface(entry?.kind) && locate && canLocate(project) && <button onClick={()=>locate(false)}>See it together</button>}
        {entry?.kind === "together" && locate && supportsPlacement(project) && project.kind === "fit" && project.current?.assembly &&
          <button onClick={()=>locate(true)}>Recheck placement</button>}
      </div>
      {mode === "still" && showRenders && (
        <div className="render-picker">
          {renders.map((r, i) => (
            <button key={r} aria-label={`View ${i + 1}`} aria-pressed={renderIndex === i} onClick={() => setRenderIndex(i)}>
              {i + 1}
            </button>
          ))}
        </div>
      )}
      <div className="dimensions">{entry ? sizeText(entry) : ""}</div>
    </section>
  );
}
