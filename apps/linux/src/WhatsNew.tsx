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
  printers,
}: {
  onClose: () => void;
  library: () => void;
  printers: () => void;
}) {
  return (
    <Modal title="What’s New" onClose={onClose}>
      <h3>Reasoning level &amp; OpenRouter API keys</h3>
      <p>
        Choose the reasoning level (Default, Low, Medium, High, or Extra high)
        for model jobs, and connect OpenRouter models directly with your own API
        key.
      </p>
      <h3>Open Bamboo Networking</h3>
      <p>
        Select the open-source, LAN-only Open Bamboo Networking print route for
        supported Bambu Lab printers without relying on Bambu’s closed
        networking plug-in or cloud.
      </p>
      <h3>Built-in design &amp; scan-cleanup engine</h3>
      <p>
        Designs, scan cleanup, and engineering checks run on Counterpart’s
        built-in engine. Autodesk Fusion remains optional.
      </p>
      <h3>Material Lab &amp; Engineering Q&amp;A</h3>
      <p>
        Ask engineering questions about your printer, loaded spools, and
        recorded nozzles or toolheads without starting a project, or enable
        optional bench measurements for tighter fits and stiffness.
      </p>
      <button onClick={library}>Open Filament Library</button>
      <h3>Automatic assembly guides &amp; layer stops</h3>
      <p>
        Designs with enclosed magnets can include verified mid-print layer
        stops and an automatic assembly guide when your printer pauses. Other
        magnets may be fitted after printing. Optional manual stops live under
        Advanced in Print.
      </p>
      <h3>Faster previews &amp; cached slices</h3>
      <p>
        Returning to the same printer, material, and settings reuses your
        verified preview and slice instead of slicing from scratch.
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
