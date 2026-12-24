import { getVersion } from "@tauri-apps/api/app";
import { useEffect, useState } from "react";
import type { HostStatus } from "./types";
import { Modal } from "./ui";

const releaseKey = "counterpart.linux.lastRelease";

// Remember the highest installed release. Leave an upgrade pending until the workspace is idle.
export function shouldShowRelease(
  storage: Pick<Storage, "getItem" | "setItem">,
  current: string,
  idle: boolean,
  host?: Pick<HostStatus, "buildId" | "appliedBuildId">,
) {
  const previous = storage.getItem(releaseKey);
  // Linux prereleases can share a package version. The host identifies the bundled build.
  const build = host?.buildId;
  const seenKey = (id: string) => releaseKey + "." + current + "." + id;
  if (!previous) {
    storage.setItem(releaseKey, current);
    const installed = host?.appliedBuildId ?? build;
    if (installed) storage.setItem(seenKey(installed), "1");
    if (!build || installed === build) return false;
  }
  if (!idle) return false;
  if (previous) {
    const order = current.localeCompare(previous, "en", { numeric: true });
    if (
      order < 0 ||
      (order === 0 && (!build || storage.getItem(seenKey(build))))
    )
      return false;
  }
  if (build) storage.setItem(seenKey(build), "1");
  storage.setItem(releaseKey, current);
  return true;
}

export function useReleaseNotes(host: HostStatus | undefined, idle: boolean) {
  const [release, setRelease] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    void getVersion().then(setRelease, () => {});
  }, []);
  useEffect(() => {
    if (!release || !host) return;
    try {
      if (
        shouldShowRelease(
          window.localStorage,
          release,
          open || (idle && !document.querySelector("dialog[open]")),
          host,
        )
      )
        setOpen(true);
    } catch {
      // When storage is unavailable the guide remains accessible from About.
    }
  }, [release, idle, host, open]);
  return { open, setOpen };
}

export function WhatsNew({
  onClose,
  library,
  plan,
  printers,
}: {
  onClose: () => void;
  library: () => void;
  plan?: () => void;
  printers: () => void;
}) {
  return (
    <Modal title="What’s New" onClose={onClose}>
      <h3>Engineered for your printer</h3>
      <p>
        Designs target your printer’s exact bed, nozzles, and Filament Library —
        factoring in flexural strain, clip and release forces in Newtons,
        dimensional tolerances, thermal ceilings, and Shore-grade TPU mechanics.
        Pick your target printer right when starting a project.
      </p>
      <h3>Filament Library</h3>
      <p>
        Import your slicer presets, tune temperatures and cooling, and save
        clear or translucent finishes. Choose a saved profile before slicing.
      </p>
      <button onClick={library}>Open Filament Library</button>
      <h3>Print Together</h3>
      <p>
        Arrange two or more finished STL or 3MF models on a single plate,
        including multiple copies of the same project. Pick a compatible printer
        and choose which parts share a spool.
      </p>
      {plan ? (
        <button onClick={plan}>Print Together</button>
      ) : (
        <small>
          Available with a finished STL or 3MF project and a printer that
          supports plate layout.
        </small>
      )}
      <h3>Nine spools and mixed nozzles</h3>
      <p>
        See all nine AMS docks, the nozzle details your printer reports and any
        external spool in its own group.
      </p>
      <h3>Default printer</h3>
      <p>
        Click anywhere on the Default printer row to choose where new projects
        print.
      </p>
      <button onClick={printers}>Open Printer Settings</button>
      <div className="dialog-actions">
        <button className="primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}
