import { NextResponse } from "next/server";
import { toolPrompt } from "@/filmcraft/tools";

export const runtime = "nodejs";
export const maxDuration = 60;

/* Routing policy. Measured 7 Dec against a real FilmCraft timeline:
   deepseek-v4.1-flash matched glm-5.3's plan quality at 1/36th the cost
   ($0.0009 vs $0.032), so it is the default. GLM is the escalation tier,
   used only when a repair has already failed. All open-weight. */
const MODELS = {
  plan: "deepseek/deepseek-v4.1-flash",
  repair: "deepseek/deepseek-v4.1-flash-1017",
  escalate: "z-ai/glm-5.3",
} as const;

const PLAN_SCHEMA = {
  name: "edit_plan",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["intent", "steps"],
    properties: {
      intent: { type: "string", description: "One sentence restating what the edit will do." },
      steps: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["tool", "args_json", "why"],
          properties: {
            tool: { type: "string" },
            args_json: { type: "string", description: "A JSON object literal holding only this tool's args." },
            why: { type: "string", description: "Short reason, shown to the user." },
          },
        },
      },
    },
  },
};

const RULES = `RULES
- Use only the tools listed, by their exact name.
- args_json is a JSON object string containing only that tool's args.
- Only use clip ids present in the state. Never invent one.
- If a clip's source aspect differs from the sequence, call fill_frame on it first — ONCE. It is idempotent, so a second call is wasted.
- set_speed changes how long the sequence is, so do it BEFORE adding captions or titles — otherwise they are timed against the old length.
- A camera move needs TWO keyframe_transform steps on the same param at different times and values. One is not a move. Ease only a keyframe you have already set.
- add_caption_track must come before any add_caption.
- A punch-in is two keyframe_transform calls on "scale" (e.g. 100 then 112) plus ease_keyframe on the second.
- Colour: pick a name from colorPresets in the state. Never invent a preset name.
- H.264 cannot encode here. Export gif or mjpeg.
- Destructive steps (cuts, deletes, speed changes) renumber clip ids, so order them before steps that target a specific clip.
- Keep it minimal. Every step needs a reason.`;

const systemPrompt = () => `You plan video edits for FilmCraft, a professional non-linear editor, by emitting an ordered list of tool calls.

TOOLS
${toolPrompt()}

${RULES}`;

async function callOpenRouter(model: string, messages: unknown[]) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OPENROUTER_API_KEY is not configured on the server");
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://cutroom.vercel.app",
      "X-Title": "Cutroom",
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: "json_schema", json_schema: PLAN_SCHEMA },
      messages,
    }),
  });
  const body = await res.json();
  if (!res.ok || body.error) {
    throw new Error(typeof body.error === "string" ? body.error : JSON.stringify(body.error ?? body).slice(0, 300));
  }
  return { content: body.choices?.[0]?.message?.content ?? "", usage: body.usage, model };
}

export async function POST(request: Request) {
  let payload: { mode?: string; instruction?: string; state?: unknown; model?: string; failure?: unknown };
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 });
  }
  const { mode = "plan", instruction, state, model, failure } = payload;

  if (mode === "plan" && (typeof instruction !== "string" || !instruction.trim())) {
    return NextResponse.json({ error: "instruction is required" }, { status: 400 });
  }

  const started = Date.now();
  try {
    const messages =
      mode === "repair"
        ? [
            { role: "system", content: systemPrompt() },
            {
              role: "user",
              content:
                `A step failed. Return ONLY the replacement steps for it.\n\n` +
                `FAILED STEP AND ENGINE ERROR:\n${JSON.stringify(failure, null, 1)}\n\n` +
                `PROJECT STATE, re-read after the failure:\n${JSON.stringify(state, null, 1)}\n\n` +
                `Fix the arguments or pick a different tool. If it cannot be fixed, return an empty steps array.`,
            },
          ]
        : [
            { role: "system", content: systemPrompt() },
            { role: "user", content: `PROJECT STATE:\n${JSON.stringify(state, null, 1)}\n\nINSTRUCTION: ${instruction}` },
          ];

    const out = await callOpenRouter(model || (mode === "repair" ? MODELS.repair : MODELS.plan), messages);
    let parsed: { intent?: string; steps?: unknown[] };
    try {
      parsed = JSON.parse(out.content);
    } catch {
      return NextResponse.json({ error: "Model did not return valid JSON", raw: out.content.slice(0, 400) }, { status: 502 });
    }
    return NextResponse.json({
      intent: parsed.intent ?? "",
      steps: parsed.steps ?? [],
      model: out.model,
      usage: out.usage,
      ms: Date.now() - started,
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
