"use client";

import { Suspense, useCallback, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { FilmcraftCanvas } from "@/filmcraft/filmcraft-canvas";
import type { FilmcraftApi } from "@/filmcraft/load-filmcraft";
import { runInstruction, type StepOutcome } from "@/filmcraft/orchestrate";

const EXAMPLES = [
  "fill the frame, warm it up and caption it SUNSET",
  "punch in slowly over the first three seconds and ease it",
  "find the shot changes, then grade it like faded film",
  "half speed, cool blue grade, big captions saying SLOW DOWN",
];

const ORCHESTRATOR_MODELS = [
  { id: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", note: "default, ~$0.0003 an edit" },
  { id: "openai/gpt-oss-120b", label: "gpt-oss 120B", note: "~$0.0007 an edit" },
  { id: "qwen/qwen3.5-plus-20260420", label: "Qwen 3.5 Plus", note: "~$0.004 an edit" },
  { id: "z-ai/glm-5.3", label: "GLM 5.3", note: "stronger, ~$0.03 an edit" },
];

function statusMark(status: StepOutcome["status"]) {
  if (status === "ok") return "OK";
  if (status === "repaired") return "FIXED";
  if (status === "rejected") return "BLOCKED";
  return "FAILED";
}

function EditorInner() {
  const params = useSearchParams();
  const src = params.get("src");

  const apiRef = useRef<FilmcraftApi | null>(null);
  const [booted, setBooted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [instruction, setInstruction] = useState(EXAMPLES[0]);
  const [model, setModel] = useState(ORCHESTRATOR_MODELS[0].id);
  const [intent, setIntent] = useState("");
  const [steps, setSteps] = useState<StepOutcome[]>([]);
  const [running, setRunning] = useState<{ tool: string; why: string } | null>(null);
  const [summary, setSummary] = useState("");
  const [error, setError] = useState("");
  const [download, setDownload] = useState<{ name: string; url: string } | null>(null);
  const [exporting, setExporting] = useState<"gif" | "prores" | null>(null);

  const onReady = useCallback(
    async (api: FilmcraftApi) => {
      apiRef.current = api;
      try {
        if (src) {
          // The filename rides in the path, not just the query, because the
          // engine names the clip after the URL's last segment — otherwise
          // every imported clip shows up in the project panel as "proxy-video".
          const guessed = (() => {
            try {
              const leaf = new URL(src).pathname.split("/").filter(Boolean).pop() ?? "";
              return /\.[a-z0-9]{2,4}$/i.test(leaf) ? leaf : "clip.mp4";
            } catch {
              return "clip.mp4";
            }
          })();
          await api.importUrl(
            "/api/proxy-video/" + encodeURIComponent(guessed) + "?src=" + encodeURIComponent(src),
          );
        } else {
          await api.execute("file.importDemoFootage", { scene: "OceanSunset" });
        }

        // An imported video keeps its own shape: forcing a 16:9 generation
        // into a portrait frame crops it, which nobody asked for. The built-in
        // demo deliberately stays 9:16 — it is a vertical social edit, and the
        // letterboxed 16:9 source is what gives fill_frame something to do.
        let width = 1080, height = 1920, fps = 30;
        try {
          if (!src) throw new Error("demo stays vertical");
          const items = (await api.execute("project.items", {})) as { rows?: Array<Record<string, any>> };
          const row = (items.rows ?? []).find((r) => /\d+\s*x\s*\d+/.test(String(r?.cells?.["Video Info"] ?? "")));
          const dims = String(row?.cells?.["Video Info"] ?? "").match(/(\d+)\s*x\s*(\d+)/);
          const rate = String(row?.cells?.["Frame Rate"] ?? "").match(/([\d.]+)/);
          if (dims) { width = Number(dims[1]); height = Number(dims[2]); }
          if (rate) fps = Math.round(Number(rate[1])) || 30;
        } catch {
          /* the demo clip, or unreadable dimensions: keep the 9:16 default */
        }
        await api.execute("file.newSequence", { name: "Cutroom", width, height, fps, fromItem: 1 });
        await api.execute("timeline.place", { item: 1, track: "V1", seconds: 0, matchSequence: false });
        setBooted(true);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [src],
  );

  const onSave = useCallback((file: { name: string; bytes: ArrayBuffer }) => {
    const blob = new Blob([file.bytes]);
    setDownload({ name: file.name, url: URL.createObjectURL(blob) });
  }, []);

  async function run() {
    const api = apiRef.current;
    if (!api || busy) return;
    setBusy(true);
    setSteps([]);
    setRunning(null);
    setIntent("");
    setSummary("");
    setError("");
    try {
      const report = await runInstruction(api, instruction, {
        model,
        onPlan: (p) => setIntent(p.intent),
        onStepStart: (s) => setRunning({ tool: s.tool, why: s.why }),
        onStep: (s) => {
          setRunning(null);
          setSteps((prev) => [...prev, s]);
        },
      });
      // A plan may end in export_video. That writes a file but cannot hand it
      // to the browser, so the newest one is collected here and offered.
      if (report.steps.some((s) => s.tool === "export_video" && (s.status === "ok" || s.status === "repaired"))) {
        const newest = api.files().filter((f) => f.path.startsWith("/exports/")).pop();
        if (newest) {
          const bytes = await api.readFile(newest.path);
          const name = newest.path.split("/").pop() ?? "cutroom";
          setDownload({ name, url: URL.createObjectURL(new Blob([bytes as BlobPart])) });
        }
      }
      if (report.steps.length === 0) {
        setError("The model returned an empty plan. Press Run to try again, or rephrase the instruction.");
        return;
      }
      const landed = report.steps.filter((s) => s.status === "ok" || s.status === "repaired").length;
      setSummary(
        landed + "/" + report.steps.length + " steps · " +
        (report.totalMs / 1000).toFixed(1) + "s · $" +
        report.costUsd.toFixed(5) + " · " + report.model,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(null);
      setBusy(false);
    }
  }

  /* export.quick writes into FilmCraft's own in-memory filesystem and returns
     the real path — it does NOT fire filmcraft:save, so the bytes have to be
     read back explicitly. It also needs a named preset: a bare format renders
     at the full sequence size, which is ~150s for 18s of 1080x1920 GIF
     against ~4s for the 640x360 preset. */
  async function exportAs(kind: "gif" | "prores") {
    const api = apiRef.current;
    if (!api || exporting) return;
    setDownload(null);
    setError("");
    setExporting(kind);
    const preset = kind === "gif" ? "Animated GIF 640\u00d7360" : "Apple ProRes 422 Proxy";
    const path = kind === "gif" ? "/exports/cutroom.gif" : "/exports/cutroom.mov";
    try {
      // burnCaptions is off by default, so without it a caption the user just
      // asked for is silently missing from the file they download.
      const res = (await api.execute("export.quick", {
        preset, path, wait: true, burnCaptions: true,
      })) as { path?: string } | null;
      const real = res?.path ?? path;
      const bytes = await api.readFile(real);
      const name = real.split("/").pop() ?? "cutroom";
      const blob = new Blob([bytes as BlobPart], { type: kind === "gif" ? "image/gif" : "video/quicktime" });
      setDownload({ name, url: URL.createObjectURL(blob) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(null);
    }
  }

  return (
    <div className="cr-shell">
      <header className="cr-head">
        <span className="cr-brand">Cutroom</span>
        <span className="cr-sub">FilmCraft, driven by an open-model orchestrator</span>
        <a className="cr-back" href="/">back to the studio</a>
      </header>

      <div className="cr-body">
        <aside className="cr-side">
          <label className="cr-label" htmlFor="cr-instruction">Tell it what to do</label>
          <textarea
            id="cr-instruction"
            className="cr-input"
            rows={3}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void run();
            }}
            disabled={!booted}
          />

          <div className="cr-row">
            {/* Edits compound: each run applies on top of the last, so two
                "half speed" runs really do make an 18s clip 72s long. That is
                correct, and confusing without a way back to the start. */}
            <button
              className="cr-reset"
              onClick={() => window.location.reload()}
              disabled={busy}
              title="Reload the original clip and start over"
            >
              Reset
            </button>
            <select className="cr-select" value={model} onChange={(e) => setModel(e.target.value)} disabled={busy}>
              {ORCHESTRATOR_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} — {m.note}
                </option>
              ))}
            </select>
            <button className="cr-run" onClick={() => void run()} disabled={!booted || busy}>
              {busy ? "Planning" : "Run"}
            </button>
          </div>

          <div className="cr-examples">
            {EXAMPLES.map((e) => (
              <button key={e} className="cr-chip" onClick={() => setInstruction(e)} disabled={busy}>
                {e}
              </button>
            ))}
          </div>

          {intent ? <p className="cr-intent">{intent}</p> : null}

          <ol className="cr-steps">
            {steps.map((s) => (
              <li key={s.index} className={"cr-step cr-step-" + s.status}>
                <div className="cr-step-head">
                  <span className="cr-step-mark">{statusMark(s.status)}</span>
                  <span className="cr-step-tool">{s.tool}</span>
                  <span className="cr-step-ms">
                    {s.ms}ms{s.repairs ? " · " + s.repairs + " repaired" : ""}
                  </span>
                </div>
                <div className="cr-step-why">{s.why}</div>
                {s.command ? (
                  <code className="cr-step-cmd">
                    {s.command} {JSON.stringify(s.params ?? {})}
                  </code>
                ) : null}
                {s.error ? <div className="cr-step-err">{s.error}</div> : null}
              </li>
            ))}
          </ol>

          {running ? (
            <div className="cr-step cr-step-running">
              <div className="cr-step-head">
                <span className="cr-step-mark">RUN</span>
                <span className="cr-step-tool">{running.tool}</span>
                <span className="cr-step-ms">working\u2026</span>
              </div>
              <div className="cr-step-why">{running.why}</div>
            </div>
          ) : null}

          {summary ? <div className="cr-summary">{summary}</div> : null}
          {error ? <div className="cr-error">{error}</div> : null}

          <div className="cr-exports">
            <button className="cr-ghost" onClick={() => void exportAs("gif")} disabled={!booted || !!exporting}>
              {exporting === "gif" ? "Rendering GIF\u2026" : "Export GIF \u00b7 ~4s"}
            </button>
            <button className="cr-ghost" onClick={() => void exportAs("prores")} disabled={!booted || !!exporting}>
              {exporting === "prores" ? "Rendering ProRes\u2026" : "Export ProRes \u00b7 ~70s"}
            </button>
          </div>

          {download ? (
            <a className="cr-download" href={download.url} download={download.name}>
              Download {download.name}
            </a>
          ) : null}

          <p className="cr-note">
            Each run edits the result of the one before it, so &ldquo;half speed&rdquo; twice
            makes an 18s clip 72s long. Press Reset for a clean copy.
          </p>

          <p className="cr-note">
            H.264 cannot encode in the browser build — it needs a thread pool WebAssembly
            does not get here — so exports are GIF, ProRes or image sequences. The GIF
            preset is fixed at 640×360, so a vertical sequence is pillarboxed in it;
            ProRes keeps the full frame.
          </p>
        </aside>

        <main className="cr-stage">
          <FilmcraftCanvas onReady={onReady} onSave={onSave} />
        </main>
      </div>
    </div>
  );
}

export default function EditPage() {
  return (
    <Suspense fallback={<div className="cr-shell" />}>
      <EditorInner />
    </Suspense>
  );
}
