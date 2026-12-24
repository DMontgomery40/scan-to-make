import assert from "node:assert/strict";
import { act } from "react";
export {
  withDesktop,
  desktopButton,
  press,
  fillInput,
  chooseOption,
  sliceNow,
  waitForSlice,
};

// Exercise the real React controls. Only Tauri IPC and the native dialog are replaced.
async function withDesktop(
  answer: (method: string, params: Record<string, unknown>) => unknown,
  exercise: (
    page: HTMLElement,
    show: (element: import("react").ReactElement) => Promise<void>,
  ) => Promise<void>,
  companion: {
    capabilities?: Record<string, unknown>;
    events?: () => Promise<unknown>;
    readArtifact?: (id: string, path: string) => ArrayBuffer | Promise<ArrayBuffer>;
  } = {},
) {
  const { parseHTML } = await import("linkedom");
  const { act } = await import("react");
  const { mockIPC, clearMocks } = await import("@tauri-apps/api/mocks");
  const { window } = parseHTML(
    "<!doctype html><html><body><main></main></body></html>",
  );
  const undo: (() => void)[] = [];
  const install = (key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    undo.push(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
    Object.defineProperty(globalThis, key, { value, configurable: true });
  };
  install("window", window);
  if (!("oninput" in window.document))
    Object.defineProperty(window.document, "oninput", {
      value: null,
      configurable: true,
    });
  install("document", window.document);
  install("IS_REACT_ACT_ENVIRONMENT", true);
  const dialog = Object.getPrototypeOf(window.document.createElement("dialog"));
  dialog.showModal = function () {
    this.setAttribute("open", "");
  };
  dialog.close = function () {
    this.removeAttribute("open");
  };
  const page = window.document.querySelector("main")!;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(page);
  mockIPC(async (command, args) => {
    if (command === "plugin:app|version") return "1.0.0";
    if (command === "host_action") return { configured: true, running: true };
    if (command === "load_change_queue") return [];
    if (command === "save_change_queue") return;
    if (command === "read_artifact") {
      const { id, path } = args as { id: string; path: string };
      if (companion.readArtifact) return companion.readArtifact(id, path);
      throw new Error("artifact not mocked");
    }
    if (command === "identify_filament_photo") return answer(command, args as Record<string, unknown>);
    assert.equal(command, "control");
    const { method, params } = args as {
      method: string;
      params: Record<string, unknown>;
    };
    if (method === "events.wait")
      return companion.events?.() ?? new Promise(() => {});
    if (method === "confirmations.list") return { items: [] };
    if (method === "settings.get") return { settings: {} };
    if (method === "status.get")
      return { capabilities: companion.capabilities ?? {} };
    return answer(method, params);
  });
  try {
    await exercise(page, async (element) => {
      await act(async () => {
        root.render(element);
      });
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    clearMocks();
    delete dialog.showModal;
    delete dialog.close;
    for (const restore of undo.reverse()) restore();
  }
}

function desktopButton(page: HTMLElement, text: string) {
  const button = [...page.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === text,
  );
  assert.ok(button, "Missing button " + text);
  return button;
}
async function press(page: HTMLElement, text: string) {
  await act(async () => {
    desktopButton(page, text).click();
  });
}
async function fillInput(page: HTMLElement, selector: string, value: string) {
  const input = page.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
async function chooseOption(
  page: HTMLElement,
  selector: string,
  value: string,
) {
  const select = page.querySelector<HTMLSelectElement>(selector)!;
  await act(async () => {
    // Linkedom deselects siblings only, even for a single-select with optgroups.
    select
      .querySelectorAll("option[selected]")
      .forEach((o) => o.removeAttribute("selected"));
    select.querySelector<HTMLOptionElement>(
      `option[value="${value}"]`,
    )!.selected = true;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}
async function sliceNow(page: HTMLElement) {
  const button = [...page.querySelectorAll("button")].find((b) => {
    const label = b.textContent?.trim();
    return label === "Slice to Print" || label === "Slice again";
  });
  assert.ok(button, "Missing Slice to Print / Slice again button");
  await act(async () => {
    button.click();
  });
}
const waitForSlice = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 660));
  });
