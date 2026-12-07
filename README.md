# Cutroom

**Generate a video, then edit it by typing what you want changed.**

Live: **https://cutroom-delta.vercel.app** · Editor (no key needed): **https://cutroom-delta.vercel.app/edit**

Built for Nikunj Taneja's Conviction Labs brief: *a Higgsfield clone with one added feature — the ability to edit a video using FilmCraft via an open model orchestrator.*

---

## What this is

A fork of [**wide-trace/open-higgsfield**](https://github.com/wide-trace/open-higgsfield) — the open-source Higgsfield clone — with **one feature added**: a real non-linear video editor you drive in plain language.

Type *"fill the frame, warm it up and caption it SUNSET"* and an open-weight model plans the edit, a validator checks every step against the engine's live command catalogue, and the steps execute as real commands on a real timeline. You watch each one land, with its command, parameters, latency and cost.

The editor is **[FilmCraft](https://github.com/storytold/filmcraft)** — a 748-command Rust NLE compiled to WebAssembly, running entirely in the browser. Not a video filter, not an ffmpeg wrapper: the actual editor.

## The orchestrator

The brief says *open model orchestrator*, so no frontier model touches this path. The default planner is **DeepSeek V4.1 Flash** via OpenRouter; gpt-oss 120B, Qwen 3.5 Plus and GLM 5.3 are selectable in the UI. A typical edit costs **$0.0005** and lands in about four seconds.

```
SNAPSHOT → ROUTE → PLAN → VALIDATE → EXECUTE → REPAIR → REPORT
```

**Snapshot.** Before planning, the engine is read for real geometry: sequence dimensions from `sequence.inspect().settings`, per-clip source dimensions from the project panel, live clip ids, and the 18 real colour presets this build actually has.

**Plan.** The model gets that state plus 17 curated tools — not all 748 commands — and returns strict-schema JSON. Grounding the presets in the snapshot is what stopped it inventing a preset called "Warm".

**Validate.** Four gates before anything reaches the engine: the tool exists, `args_json` parses to an object, the command is in this build's catalogue, and it is enabled *right now*. Many commands are gated on UI state an earlier step creates — `captions.setStyle` is disabled until a caption track exists — so a disabled verdict re-reads the catalogue before it is believed.

**Execute & repair.** Destructive steps renumber clip ids, so state is re-snapshotted after each one. When the engine rejects a step, its own error message is the repair prompt — bounded to two attempts. If a step still cannot land it is reported as failed, not quietly dropped.

**Export.** Three engine details that are easy to get wrong, all found by rendering files and looking at them: `export.quick` writes into FilmCraft's own in-memory filesystem and does *not* fire `filmcraft:save`, so the bytes must be read back with `readFile` at the path it returns; it needs a named preset, because a bare format renders at the full sequence size (~150s for 18s of 1080×1920 GIF against ~4s for the 640×360 preset); and `burnCaptions` is off by default, so without it a caption the user just asked for is missing from the file they download.

## Is the orchestrator doing anything?

FilmCraft does the editing — that is the point, and the brief specifies it. So the fair question is whether the layer between the model and the engine earns its place. `scripts/ablation.mjs` answers it by running the **same open model on the same instruction twice**: once wired straight to FilmCraft with the real 387-command catalogue and parameter schemas, once through this pipeline. It compares the resulting timeline, not the commands' return values.

*"half speed, cool blue grade, big captions saying SLOW DOWN"*

| | model → editor | model → orchestrator → editor |
|---|---|---|
| half speed | yes | yes |
| captions "SLOW DOWN" | yes | yes |
| colour grade | **not applied** | applied |
| fill the vertical frame | never attempted | applied |
| | reported *"4 ok / 1 failed"* | 6/6 steps · 5.6s · $0.0006 |

The baseline tried `effects.apply {"effect":"Lumetri Color"}` → *unknown effect*, then `effects.setParam` twice → *need `clip`*. It has no way to know what clips exist or what the engine's grades are really called.

The part that matters is the last row: **the baseline reported four of five commands OK.** It believes it succeeded. Nothing in it can notice that the grade the user asked for never landed. Run it yourself:

```bash
OPENROUTER_API_KEY=sk-or-... node scripts/ablation.mjs
```

## Honest limits

- **H.264 cannot encode in the browser build** — it needs a thread pool WebAssembly does not get here. Verified: `crossOriginIsolated` and `SharedArrayBuffer` both true changes nothing. GIF (~4s), ProRes (~70s), image sequences and audio all work, and those are what the editor offers. The built-in GIF preset is fixed at 640×360, so a vertical sequence is pillarboxed in it; ProRes keeps the full frame.
- **Generation needs your own Higgsfield key**, exactly as upstream designed it. The editor does not — it opens on built-in demo footage, so the added feature is usable immediately.
- The FilmCraft wasm is **67 MB**, so first load of `/edit` is genuinely slow.

## What changed from upstream

| File | Change |
|---|---|
| `src/filmcraft/load-filmcraft.ts` | Loads FilmCraft's wasm-bindgen glue past the bundler. The import lives inside a module `<script>` as a string, so neither Turbopack nor webpack rewrites it. |
| `src/filmcraft/filmcraft-canvas.tsx` | The page-host canvas. Event listeners attach *before* boot because `filmcraft:ready` fires during `start()`. |
| `src/filmcraft/tools.ts` | 17 curated tools over 748 engine commands, with the tick-rate constant (254,016,000,000/s). |
| `src/filmcraft/validate.ts` | The four gates. |
| `src/filmcraft/orchestrate.ts` | Snapshot, run loop, repair, cost accounting. |
| `src/app/api/orchestrate/route.ts` | Model routing and the strict JSON schema. Keeps the key server-side. |
| `src/app/api/proxy-video/route.ts` | Same-origin proxy with a host allowlist, because FilmCraft cannot fetch cross-origin. The allowlist is deliberate — an open proxy would let anyone fetch anything through this deployment. |
| `src/app/edit/page.tsx` | The editor UI: instruction box, model picker, live step log, export. |
| `src/openhiggsfield/topbar.tsx` | Added the keyless `Editor` entry point. |
| `src/openhiggsfield/viewer.tsx` | Added "Edit this video" on a finished run. |
| `src/openhiggsfield/openhiggsfield-app.tsx` | Upstream opens the API-key modal on mount; that wall is removed so a first-time visitor reaches the editor. The modal still opens on the first generate attempt. |

## Credit

The studio — the gallery, composer, model settings, viewer and its CSS — is **[wide-trace/open-higgsfield](https://github.com/wide-trace/open-higgsfield)** (7.8k★) and is their work, not mine. **That repository ships no licence file, so all rights are reserved to its authors**; this fork exists as a contest entry and makes no ownership claim over it.

FilmCraft is [storytold/filmcraft](https://github.com/storytold/filmcraft), MIT/Apache-2.0.

Everything under `src/filmcraft/`, `src/app/edit/` and `src/app/api/orchestrate/` is mine.

— [Dipendra Bhatta](https://dipen.info) · [@dipenbhat557](https://x.com/dipenbhat557)

## Running it

```bash
pnpm install
# FilmCraft's web build goes in public/filmcraft/ (67 MB, not committed)
echo "OPENROUTER_API_KEY=sk-or-..." > .env.local
pnpm dev
```
