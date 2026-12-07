import { toolIndex, type ProjectState, type Tool } from "./tools";

export type PlanStep = { tool: string; args_json: string; why: string };
export type Plan = { intent: string; steps: PlanStep[] };

export type Checked =
  | { ok: true; index: number; step: PlanStep; tool: Tool; args: Record<string, unknown> }
  | { ok: false; index: number; step: PlanStep; reason: string; staleCatalogue?: boolean };

/** Validate one planned step before it is allowed near the engine.
    Four gates: the tool exists, its args parse, the command is real, and the
    command is currently enabled. `live` is the id→enabled map from commands(). */
export function checkStep(
  step: PlanStep,
  index: number,
  live: Map<string, boolean>,
  _state: ProjectState,
): Checked {
  const tool = toolIndex[step.tool];
  if (!tool) {
    const near = Object.keys(toolIndex).filter((n) => n.includes(step.tool?.split("_")[0] ?? "")).slice(0, 3);
    return { ok: false, index, step, reason: `unknown tool "${step.tool}"${near.length ? `; did you mean ${near.join(", ")}?` : ""}` };
  }
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(step.args_json || "{}");
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, index, step, reason: "args_json must be a JSON object" };
    }
    args = parsed as Record<string, unknown>;
  } catch (e) {
    return { ok: false, index, step, reason: `args_json is not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!live.has(tool.command)) {
    return { ok: false, index, step, reason: `command ${tool.command} is not in this build's catalogue` };
  }
  if (live.get(tool.command) === false) {
    // Many commands are gated on UI state that an earlier step may just have
    // created — captions.setStyle, for one, is disabled until a caption track
    // exists. So this is a "re-read the catalogue" signal, not a verdict.
    return { ok: false, index, step, reason: `command ${tool.command} is disabled right now`, staleCatalogue: true };
  }
  return { ok: true, index, step, tool, args };
}

export function checkPlan(plan: Plan, live: Map<string, boolean>, state: ProjectState): Checked[] {
  return (plan.steps ?? []).map((s, i) => checkStep(s, i, live, state));
}
