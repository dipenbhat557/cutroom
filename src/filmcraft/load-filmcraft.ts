/* Loading FilmCraft's wasm-bindgen glue.

   The glue is a real ES module served from /public, not a package. A bare
   `import("/filmcraft/filmcraft_web.js")` is rewritten by the bundler, which
   then fails to resolve it at build time. Putting the import inside a module
   <script> keeps it a string until the browser runs it, so no bundler —
   Turbopack or webpack — ever sees it. */

export type FilmcraftGlue = {
  init: (opts: { module_or_path: string }) => Promise<unknown>;
  start: (canvasId: string) => Promise<void>;
};

declare global {
  interface Window {
    __fcGlue?: FilmcraftGlue;
    __fcGlueError?: string;
    filmcraft?: FilmcraftApi;
  }
}

/** The subset of `window.filmcraft` we use. `files()` is synchronous; the rest return promises. */
export type FilmcraftApi = {
  execute: (command: string, params?: unknown) => Promise<any>;
  request: (method: string, params?: unknown) => Promise<any>;
  commands: () => Promise<Array<{ id: string; label?: string; params?: string; enabled?: boolean }>>;
  info: () => Promise<Record<string, unknown>>;
  files: () => Array<{ kind: string; path: string; size: number }>;
  readFile: (path: string) => Uint8Array;
  importUrl: (url: string) => Promise<{ errors: string[]; items: number[]; paths: string[] }>;
  screenshot: () => Promise<{ data: string }>;
};

const GLUE_URL = "/filmcraft/filmcraft_web.js";
const WASM_URL = "/filmcraft/filmcraft_web_bg.wasm";

let gluePromise: Promise<FilmcraftGlue> | null = null;

export function loadGlue(): Promise<FilmcraftGlue> {
  if (gluePromise) return gluePromise;
  gluePromise = new Promise<FilmcraftGlue>((resolve, reject) => {
    if (window.__fcGlue) return resolve(window.__fcGlue);
    const script = document.createElement("script");
    script.type = "module";
    script.textContent = `
      import init, { start } from ${JSON.stringify(GLUE_URL)};
      window.__fcGlue = { init, start };
      window.dispatchEvent(new Event("fc:glue"));
    `;
    script.onerror = () => reject(new Error("Could not load the FilmCraft glue script"));
    const onReady = () => {
      window.removeEventListener("fc:glue", onReady);
      window.__fcGlue ? resolve(window.__fcGlue) : reject(new Error("Glue loaded but exported nothing"));
    };
    window.addEventListener("fc:glue", onReady);
    document.head.appendChild(script);
    setTimeout(() => reject(new Error("Timed out loading the FilmCraft glue")), 30_000);
  });
  return gluePromise;
}

/** Boot FilmCraft onto a canvas already in the document.
    Listeners must be attached by the caller *before* this runs: `filmcraft:ready`
    fires while `start` is still going. */
export async function bootFilmcraft(canvasId: string): Promise<FilmcraftApi> {
  const glue = await loadGlue();
  await glue.init({ module_or_path: WASM_URL });
  await glue.start(canvasId);
  const api = window.filmcraft;
  if (!api) throw new Error("FilmCraft started but window.filmcraft is missing");
  // The engine answers `commands()` a beat after start resolves.
  for (let i = 0; i < 60; i++) {
    try { await api.commands(); return api; } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  throw new Error("FilmCraft engine never became ready");
}
