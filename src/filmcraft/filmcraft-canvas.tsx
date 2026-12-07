"use client";

import { useEffect, useRef, useState } from "react";
import { bootFilmcraft, type FilmcraftApi } from "./load-filmcraft";

const CANVAS_ID = "filmcraft_canvas";

export type SavedFile = { name: string; bytes: ArrayBuffer; saveAs: boolean };

export type FilmcraftState =
  | { phase: "idle" }
  | { phase: "loading"; note: string }
  | { phase: "ready"; api: FilmcraftApi }
  | { phase: "failed"; error: string };

/** FilmCraft rendered into our own document (page-host mode): the canvas carries
    `data-host="page"`, so the app talks to us with CustomEvents on the canvas and
    hands us every file it would otherwise download. */
export function FilmcraftCanvas({
  onReady,
  onSave,
  className,
}: {
  onReady?: (api: FilmcraftApi) => void;
  onSave?: (file: SavedFile) => void;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<FilmcraftState>({ phase: "idle" });
  const booted = useRef(false);
  // Keep the latest callbacks without re-running the boot effect.
  const handlers = useRef({ onReady, onSave });
  handlers.current = { onReady, onSave };

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Attached before boot on purpose: `filmcraft:ready` fires during start().
    const onFcReady = () => setState((s) => (s.phase === "loading" ? { phase: "loading", note: "Starting the engine…" } : s));
    const onFcSave = (event: Event) => {
      const detail = (event as CustomEvent).detail as SavedFile | undefined;
      if (detail) handlers.current.onSave?.(detail);
    };
    const onFcFailed = (event: Event) => {
      const detail = (event as CustomEvent).detail as { error?: string } | undefined;
      setState({ phase: "failed", error: detail?.error ?? "FilmCraft could not start in this browser." });
    };
    canvas.addEventListener("filmcraft:ready", onFcReady);
    canvas.addEventListener("filmcraft:save", onFcSave);
    canvas.addEventListener("filmcraft:failed", onFcFailed);

    setState({ phase: "loading", note: "Downloading the editor (~19 MB, once)…" });
    bootFilmcraft(CANVAS_ID)
      .then((api) => {
        setState({ phase: "ready", api });
        handlers.current.onReady?.(api);
      })
      .catch((e: unknown) => {
        setState({ phase: "failed", error: e instanceof Error ? e.message : String(e) });
      });

    return () => {
      canvas.removeEventListener("filmcraft:ready", onFcReady);
      canvas.removeEventListener("filmcraft:save", onFcSave);
      canvas.removeEventListener("filmcraft:failed", onFcFailed);
    };
  }, []);

  return (
    <div className={className} style={{ position: "relative", width: "100%", height: "100%" }}>
      <canvas
        ref={canvasRef}
        id={CANVAS_ID}
        data-host="page"
        style={{ width: "100%", height: "100%", display: "block" }}
      />
      {state.phase !== "ready" && (
        <div className="cr-fc-overlay">
          {state.phase === "failed" ? (
            <>
              <strong>The editor could not start.</strong>
              <p>{state.error}</p>
              <p className="cr-fc-dim">
                FilmCraft needs WebGPU or WebGL2. Try Chrome, or append <code>?webgl</code> to the URL.
              </p>
            </>
          ) : (
            <>
              <span className="cr-fc-spinner" aria-hidden />
              <p>{state.phase === "loading" ? state.note : "Preparing…"}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Read the live project state the planner needs. Always read fresh: a plan made
    against a stale snapshot is how steps end up addressing deleted clips. */
export async function snapshot(api: FilmcraftApi) {
  const safe = async <T,>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await fn(); } catch { return fallback; }
  };
  const [ui, items, presets] = await Promise.all([
    safe(() => api.request("ui.inspect", {}), null as unknown),
    safe(() => api.execute("project.items", {}), null as unknown),
    safe(() => api.execute("lumetri.presets", {}), null as unknown),
  ]);
  return { ui, items, colorPresets: presets };
}
