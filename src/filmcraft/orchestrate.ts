import type { FilmcraftApi } from "./load-filmcraft";
import { toolIndex, type ProjectState } from "./tools";
import { checkStep, type Checked, type Plan, type PlanStep } from "./validate";

export type StepOutcome = {
  index: number;
  tool: string;
  command?: string;
  why: string;
  params?: unknown;
  status: "ok" | "repaired" | "failed" | "rejected";
  result?: unknown;
  error?: string;
  repairs?: number;
  ms: number;
};

export type RunReport = {
  intent: string;
  steps: StepOutcome[];
  model: string;
  costUsd: number;
  totalMs: number;
};

const MAX_REPAIRS = 2;

/* ── live state ───────────────────────────────────────────────────────────
   Read fresh from the engine. A plan written against a stale snapshot is how
   steps end up addressing clips that an earlier step deleted — the exact
   failure seen in testing on 7 Dec. */

type AnyRec = Record<string, any>;

export async function readState(api: FilmcraftApi): Promise<ProjectState> {
  const attempt = async <T,>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await fn(); } catch { return fallback; }
  };

  const seq = await attempt(() => api.execute("sequence.inspect", {}), null as AnyRec | null);
  const presetsRaw = await attempt(() => api.execute("lumetri.presets", {}), null as AnyRec | null);
  const projectRaw = await attempt(() => api.execute("project.items", {}), null as AnyRec | null);

  // item id → source dimensions, parsed from the project panel's "Video Info"
  // cell ("1920 x 1080 (1.0000)"). This is the only authoritative source size:
  // sequence.inspect reports the *sequence* geometry, and the motion effect's
  // anchor default is mutable, so neither can stand in for it.
  const sourceSize = new Map<number, { w: number; h: number }>();
  for (const row of (projectRaw?.rows ?? []) as AnyRec[]) {
    const info = String(row?.cells?.["Video Info"] ?? "");
    const m = info.match(/(\d+)\s*x\s*(\d+)/);
    if (m && row.item != null) sourceSize.set(Number(row.item), { w: Number(m[1]), h: Number(m[2]) });
  }

  const clips: ProjectState["clips"] = [];
  let width = 0, height = 0, fps = 0, durationSeconds = 0;
  let anyLetterboxed = false;

  if (seq) {
    width = Number(seq.settings?.width ?? seq.width ?? 0);
    height = Number(seq.settings?.height ?? seq.height ?? 0);
    const fr = seq.settings?.frame_rate;
    fps = fr?.num ? Number(fr.num) / Number(fr.den || 1) : Number(seq.fps ?? 0);
    const TICKS = 254_016_000_000;
    const tracks: AnyRec[] = [...(seq.video ?? []), ...(seq.audio ?? [])];
    for (const track of tracks) {
      const isVideo = (seq.video ?? []).includes(track);
      for (const item of track.items ?? []) {
        if (!isVideo) continue; // audio clips mirror the video ones; one entry each is enough
        const start = Number(item.start ?? 0) / TICKS;
        const dur = Number(item.duration ?? 0) / TICKS;
        durationSeconds = Math.max(durationSeconds, start + dur);
        const src = sourceSize.get(Number(item.item));
        // Letterboxed when the source aspect differs from the sequence aspect
        // by more than a rounding wobble. 16:9 in a 9:16 frame is the headline
        // case, but 4:3 in 16:9 pillarboxes just as badly.
        const letterboxed =
          !!src && !!width && !!height &&
          Math.abs(src.w / src.h - width / height) > 0.01;
        if (letterboxed) anyLetterboxed = true;
        clips.push({
          id: Number(item.clip),
          name: String(item.name ?? "clip"),
          track: String(track.name ?? "V1"),
          startSeconds: Number(start.toFixed(3)),
          durationSeconds: Number(dur.toFixed(3)),
          ...(src ? { sourceWidth: src.w, sourceHeight: src.h, letterboxed } : {}),
        });
      }
    }
  }

  const colorPresets = (presetsRaw?.presets ?? []).map((p: AnyRec) => ({
    name: String(p.name),
    description: String(p.description ?? ""),
    folder: String(p.folder ?? ""),
  }));

  // Measured, not guessed: true when at least one clip actually letterboxes.
  const sourceIsWiderThanSequence = anyLetterboxed;

  return {
    sequence: width && height ? { width, height, fps, durationSeconds: Number(durationSeconds.toFixed(2)) } : null,
    clips,
    sourceIsWiderThanSequence,
    colorPresets,
  };
}

async function liveCatalogue(api: FilmcraftApi): Promise<Map<string, boolean>> {
  const cmds = await api.commands();
  return new Map(cmds.map((c) => [c.id, c.enabled !== false]));
}

/* ── the run ──────────────────────────────────────────────────────────── */

async function postOrchestrate(body: unknown) {
  const res = await fetch("/api/orchestrate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ?? `orchestrate failed (${res.status})`);
  return json as Plan & { model: string; usage?: { cost?: number }; ms: number };
}

export async function runInstruction(
  api: FilmcraftApi,
  instruction: string,
  opts: {
    model?: string;
    onStep?: (s: StepOutcome) => void;
    onPlan?: (p: Plan & { model: string }) => void;
    /** Fires before a step runs, so a slow one (a 90s ProRes render) is visible
        while it happens rather than only once it is over. */
    onStepStart?: (s: { index: number; tool: string; why: string }) => void;
  } = {},
): Promise<RunReport> {
  const began = Date.now();
  let cost = 0;

  let state = await readState(api);
  let catalogue = await liveCatalogue(api);

  let plan = await postOrchestrate({ mode: "plan", instruction, state, model: opts.model });
  cost += plan.usage?.cost ?? 0;
  // An empty plan is a silent no-op: the run "succeeds" having done nothing,
  // which reads as the product being broken. It happens rarely, so re-plan
  // once before accepting it.
  if (!plan.steps?.length) {
    plan = await postOrchestrate({ mode: "plan", instruction, state, model: opts.model });
    cost += plan.usage?.cost ?? 0;
  }
  opts.onPlan?.(plan);

  const outcomes: StepOutcome[] = [];

  for (const [index, step] of (plan.steps ?? []).entries()) {
    const started = Date.now();
    opts.onStepStart?.({ index, tool: step.tool, why: step.why });
    let checked: Checked = checkStep(step, index, catalogue, state);
    let repairs = 0;
    let refreshedCatalogue = false;
    let outcome: StepOutcome | null = null;

    while (true) {
      if (!checked.ok) {
        // A command can be gated on state an earlier step just created, so a
        // "disabled" verdict against the plan-time catalogue may simply be
        // stale. Re-read it once before spending a model call on a repair.
        if (checked.staleCatalogue && !refreshedCatalogue) {
          refreshedCatalogue = true;
          catalogue = await liveCatalogue(api);
          checked = checkStep(checked.step, index, catalogue, state);
          continue;
        }
        // Rejected before execution. Ask for a replacement, bounded.
        if (repairs >= MAX_REPAIRS) {
          outcome = { index, tool: step.tool, why: step.why, status: "rejected", error: checked.reason, repairs, ms: Date.now() - started };
          break;
        }
        repairs++;
        const fixed = await repairStep(step, checked.reason, state, catalogue);
        cost += fixed.cost;
        if (!fixed.step) {
          outcome = { index, tool: step.tool, why: step.why, status: "rejected", error: checked.reason, repairs, ms: Date.now() - started };
          break;
        }
        checked = checkStep(fixed.step, index, catalogue, state);
        continue;
      }

      const { tool, args } = checked;
      let params: Record<string, unknown>;
      try {
        params = tool.map(args, state);
      } catch (e) {
        // A tool can refuse its own arguments — asking for H.264 is the case
        // this exists for. That refusal carries the fix in its message, so it
        // is worth a repair rather than an immediate dead end.
        const why = e instanceof Error ? e.message : String(e);
        if (repairs >= MAX_REPAIRS) {
          outcome = { index, tool: tool.name, command: tool.command, why: step.why, status: "failed", error: why, repairs, ms: Date.now() - started };
          break;
        }
        repairs++;
        const fixed = await repairStep(checked.step, why, state, catalogue);
        cost += fixed.cost;
        if (!fixed.step) {
          outcome = { index, tool: tool.name, command: tool.command, why: step.why, status: "failed", error: why, repairs, ms: Date.now() - started };
          break;
        }
        checked = checkStep(fixed.step, index, catalogue, state);
        continue;
      }

      try {
        // Pre-commands are engine plumbing, not plan steps: they share the
        // step's outcome, so a failure here is reported as the step failing.
        for (const p of tool.pre?.(checked.args, state) ?? []) {
          await api.execute(p.command, p.params);
        }
        const result = await api.execute(tool.command, params);
        outcome = {
          index, tool: tool.name, command: tool.command, why: step.why, params,
          status: repairs > 0 ? "repaired" : "ok", result, repairs, ms: Date.now() - started,
        };
        // Destructive steps renumber clips: re-read before the next step.
        if (tool.destructive) state = await readState(api);
        break;
      } catch (e) {
        const engineError = e instanceof Error ? e.message : String(e);
        if (repairs >= MAX_REPAIRS) {
          outcome = { index, tool: tool.name, command: tool.command, why: step.why, params, status: "failed", error: engineError, repairs, ms: Date.now() - started };
          break;
        }
        repairs++;
        // The engine's own message is the best repair signal there is, and the
        // world may have moved since the plan was written — so re-read state.
        state = await readState(api);
        const fixed = await repairStep(checked.step, engineError, state, catalogue, params, tool.command);
        cost += fixed.cost;
        if (!fixed.step) {
          outcome = { index, tool: tool.name, command: tool.command, why: step.why, params, status: "failed", error: engineError, repairs, ms: Date.now() - started };
          break;
        }
        checked = checkStep(fixed.step, index, catalogue, state);
      }
    }

    outcomes.push(outcome!);
    opts.onStep?.(outcome!);
  }

  return { intent: plan.intent ?? "", steps: outcomes, model: plan.model, costUsd: cost, totalMs: Date.now() - began };
}

async function repairStep(
  step: PlanStep,
  error: string,
  state: ProjectState,
  _catalogue: Map<string, boolean>,
  paramsSent?: unknown,
  command?: string,
): Promise<{ step: PlanStep | null; cost: number }> {
  try {
    const out = await postOrchestrate({
      mode: "repair",
      state,
      failure: { step, command, paramsSent, engineError: error, availableTools: Object.keys(toolIndex) },
    });
    return { step: out.steps?.[0] ?? null, cost: out.usage?.cost ?? 0 };
  } catch {
    return { step: null, cost: 0 };
  }
}
