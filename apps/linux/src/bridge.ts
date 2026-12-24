import { invoke } from "@tauri-apps/api/core";
import type { Filament, SpoolLimits, SlotDeclaration, FilamentCatalog, HostStatus, ModelChoice, Project, PlateLayoutItem, SpareFilament, SpareFilamentDraft } from "./types";
export const call = <T>(method: string, params: object = {}): Promise<T> =>
  invoke("control", { method, params });
export function readPrinterSoftware(retry: boolean) {
  return call<{ packages: import("./types").McpPackage[]; options: import("./types").SetupOptions }>(
    "printers.mcps", retry ? { retry: true } : {},
  );
}
export const host = (action: "status" | "setup" | "start" | "stop") =>
  invoke<HostStatus>("host_action", { action });
export const storeCredential = (choice: ModelChoice, secret: string) =>
  invoke<{ choice: ModelChoice }>("store_credential", { choice, secret });
export const importFiles = (
  id: string,
  kind: "model" | "photos" | "scan",
  forMessage = false,
) =>
  invoke<{
    object?: Project;
    photoNames: string[];
    imported: number;
    errors: string[];
  }>("import_files", { id, kind, forMessage });
export const artifact = async (id: string, path: string) =>
  new Uint8Array(await invoke<ArrayBuffer>("read_artifact", { id, path }));
/** Bounded native read of the current review's preview STL; ids only, no path. */
export const reconstructionPreview = async (id: string, reviewId: string) =>
  new Uint8Array(
    await invoke<ArrayBuffer>("read_reconstruction_preview", { id, reviewId }),
  );
export const openLink = (url: string) => invoke<void>("open_link", { url });
/** Settings → About → Export Diagnostics… (#799): the native side asks where to save, reads the companion's
 * diagnostics.bundle and writes the ZIP; the window never sees the files. */
export const exportDiagnostics = () =>
  invoke<{ saved: boolean; name?: string; companion?: boolean }>(
    "export_diagnostics",
  );
export const openProject = (
  id: string,
  application: "folder" | "blender" | "bambu-studio" | "orca",
) => invoke<void>("open_project", { id, application });
export const previewFile = async () => {
  const data = await invoke<ArrayBuffer>("preview_file");
  return new Uint8Array(data);
};
export interface PickedInput {
  token: string;
  name: string;
  kind: "model" | "photos" | "scan";
}
export const pickInputs = (kind: PickedInput["kind"]) =>
  invoke<PickedInput[]>("pick_inputs", { kind });
export const importSelected = (id: string, tokens: string[]) =>
  invoke<{ object?: Project; imported: number; errors: string[] }>(
    "import_selected",
    { id, tokens },
  );
export const releaseInputs = (tokens: string[]) =>
  invoke("release_inputs", { tokens });

export type SpoolPhotoScan = {
  draft: SpareFilamentDraft;
  warnings: string[];
  confidence: "high" | "medium" | "low";
};
export const identifyFilamentPhoto = (destinationId?: string) =>
  invoke<SpoolPhotoScan | null>("identify_filament_photo", { destinationId });

type Library = { spools: SpareFilament[] };
export type PrinterFilaments = SpoolLimits & { filaments: Filament[] };
export const filamentPresets = (
  options: { destinationId?: string; material?: string; query?: string } = {},
) => call<FilamentCatalog>("filaments.presets", options);
export const importFilaments = (options: { destinationId?: string; presetIds?: string[] } = {}) =>
  call<Library & { imported: number }>("filaments.import", options);
export const printerFilaments = (destinationId: string) =>
  call<PrinterFilaments>("printers.filaments", { destinationId });
export interface SlotUpdateResult {
  status?: string;
  message?: string;
  [key: string]: unknown;
}
export const setPrinterSlot = (input: SlotDeclaration) =>
  call<{ result?: SlotUpdateResult | unknown; spools?: PrinterFilaments }>("printers.setSlot", input);
export const listFilaments = () => call<Library>("filaments.list");
export const saveFilament = (draft: SpareFilamentDraft) => call<Library>("filaments.save", draft);
export const removeFilament = (id: string) => call<Library>("filaments.remove", { id });
export const makePlate = (destinationId: string, items: PlateLayoutItem[]) =>
  call<{ object: Project }>("objects.makePlate", { destinationId, items });
export const cancelPass = (id: string) =>
  call<{ object: Project }>("objects.cancelPass", { id });

// Only a definite refusal from the bridge permits another submission.
export function uncertainWrite(error: unknown) {
  return !(typeof error === "object" && error !== null && "refused" in error && error.refused === true);
}
export function writeMessage(error: unknown) {
  return error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
}
