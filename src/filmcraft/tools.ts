/* The curated tool surface.

   FilmCraft exposes 748 commands whose parameters are a terse DSL, not JSON
   Schema. Handing that to a model produces invalid calls. So we expose a small
   set of typed tools, each mapping onto one real command, and validate every
   planned step against the live catalogue before it runs.

   Param ids come from `effects.list {detail:true}` (snake_case: scale, position,
   rotation, anchor), not the UI labels — "Scale" is rejected by the engine. */

export const TICKS_PER_SECOND = 254_016_000_000;
export const ticks = (seconds: number) => Math.round(seconds * TICKS_PER_SECOND);

export type ProjectState = {
  sequence: { width: number; height: number; fps: number; durationSeconds: number } | null;
  clips: Array<{
    id: number; name: string; track: string; startSeconds: number; durationSeconds: number;
    /** Real source dimensions, read from the project panel (not the sequence). */
    sourceWidth?: number; sourceHeight?: number;
    /** True when this clip's source aspect differs from the sequence, so it letterboxes. */
    letterboxed?: boolean;
  }>;
  /** True when any clip letterboxes in this sequence and fill_frame is warranted. */
  sourceIsWiderThanSequence: boolean;
  colorPresets: Array<{ name: string; description: string; folder: string }>;
};

export type Tool = {
  name: string;
  command: string;
  pack: "frame" | "cut" | "motion" | "color" | "text" | "audio" | "export";
  desc: string;
  args: Record<string, string>;
  /** Model args → the command's real params. Resolves ids against live state. */
  map: (a: any, s: ProjectState) => Record<string, unknown>;
  /** Commands to run before the main one. Some engine operations only exist as
      a pair — a keyframe must be created before its value can be set — and that
      is an engine detail, not something the planner should have to know. */
  pre?: (a: any, s: ProjectState) => Array<{ command: string; params: Record<string, unknown> }>;
  /** Steps that invalidate clip ids, so the executor re-snapshots after them. */
  destructive?: boolean;
};

const firstClip = (s: ProjectState) => s.clips[0]?.id;

export const TOOLS: Tool[] = [
  {
    name: "fill_frame", command: "clip.fillFrame", pack: "frame",
    desc: "Scale a clip to fill the frame, removing letterbox bars. Call this first whenever the source aspect differs from the sequence (e.g. 16:9 footage in a 9:16 vertical sequence).",
    args: { clip: "number — clip id" },
    map: (a, s) => ({ clips: [a.clip ?? firstClip(s)] }),
  },
  {
    name: "detect_scenes", command: "clip.sceneEditDetection", pack: "cut",
    desc: "Find shot boundaries automatically and cut at them. Use when asked to find the best parts, cut on action, or break up a long take.",
    args: { clip: "number", sensitivity: "number 0-100, default 50" },
    map: (a, s) => ({ clips: [a.clip ?? firstClip(s)], sensitivity: a.sensitivity ?? 50, minShotFrames: 6, applyCuts: true }),
    destructive: true,
  },
  {
    name: "cut_at", command: "sequence.addEdit", pack: "cut",
    desc: "Razor the timeline at a time in seconds, splitting clips there.",
    args: { seconds: "number" },
    map: (a) => ({ seconds: a.seconds }),
    destructive: true,
  },
  {
    name: "delete_clip", command: "edit.rippleDelete", pack: "cut",
    desc: "Remove a clip and close the gap. Use after cutting to drop unwanted sections.",
    args: { clip: "number — clip id" },
    map: (a) => ({ clips: [a.clip] }),
    destructive: true,
  },
  {
    name: "set_speed", command: "clip.speedDuration", pack: "cut",
    desc: "Change playback speed. 200 = twice as fast, 50 = half speed.",
    args: { clip: "number", speed: "number — percent", reverse: "boolean" },
    map: (a, s) => ({ clips: [a.clip ?? firstClip(s)], speed: a.speed ?? 100, reverse: a.reverse ?? false, ripple: true }),
    destructive: true,
  },
  {
    name: "set_transform", command: "effects.setParam", pack: "motion",
    desc: "Set a static transform value on a clip.",
    args: { clip: "number", param: "scale | position | rotation | anchor", value: "number, or [x,y] for position/anchor" },
    map: (a, s) => ({ clip: a.clip ?? firstClip(s), effect: "motion", param: a.param, value: a.value }),
  },
  {
    name: "keyframe_transform", command: "effects.setKeyframe", pack: "motion",
    desc: "Set a transform property at a point in time, creating the keyframe if needed. `scale` is a percentage where 100 is untouched. TWO calls at different times make a move: scale 100 at 0s then 115 at 3s is a slow punch-in; 115 then 100 is a pull-out. One call alone animates nothing.",
    args: { clip: "number", param: "scale | position | rotation", seconds: "number — time within the clip", value: "number (scale/rotation), or [x,y] for position" },
    // The engine splits this in two: addKeyframe creates, setKeyframe assigns.
    // setKeyframe alone fails with "no keyframe at that time", and merge:true
    // does not create one either — both verified against the engine.
    pre: (a, s) => [{
      command: "effects.addKeyframe",
      params: { clip: a.clip ?? firstClip(s), effect: "motion", param: a.param, time: ticks(a.seconds ?? 0) },
    }],
    map: (a, s) => ({ clip: a.clip ?? firstClip(s), effect: "motion", param: a.param, mediaTime: ticks(a.seconds ?? 0), value: a.value }),
  },
  {
    name: "ease_keyframe", command: "effects.setInterpolation", pack: "motion",
    desc: "Ease an existing keyframe so the move accelerates or settles instead of running linearly.",
    args: { clip: "number", param: "scale | position | rotation", seconds: "number — the keyframe's time", interpolation: "linear | bezier | easeIn | easeOut | hold" },
    map: (a, s) => ({ clip: a.clip ?? firstClip(s), effect: "motion", param: a.param, mediaTime: ticks(a.seconds ?? 0), interpolation: a.interpolation ?? "easeOut" }),
  },
  {
    name: "apply_color_preset", command: "lumetri.applyPreset", pack: "color",
    desc: "Apply one of FilmCraft's built-in colour grades. Use ONLY a name from colorPresets in the project state.",
    args: { clip: "number", name: "exact preset name from colorPresets" },
    map: (a, s) => ({ clips: [a.clip ?? firstClip(s)], name: a.name }),
  },
  {
    name: "apply_effect", command: "effects.apply", pack: "color",
    desc: "Apply a named video effect, e.g. gaussian_blur, to a clip.",
    args: { clip: "number", effect: "effect id, snake_case" },
    map: (a, s) => ({ clips: [a.clip ?? firstClip(s)], effect: a.effect }),
  },
  {
    name: "add_caption_track", command: "captions.newTrack", pack: "text",
    desc: "Create the caption track. Required once before any add_caption.",
    args: {},
    map: () => ({ format: "Subtitle", name: "Captions" }),
  },
  {
    name: "add_caption", command: "captions.add", pack: "text",
    desc: "Add a caption. Leave durationSeconds out and it runs to the end of the sequence, which is what “caption it X” means. Only set it when the request is really about timing, e.g. several captions in sequence.",
    args: { text: "string", seconds: "number — start, default 0", durationSeconds: "number — omit to span the rest of the sequence" },
    // The engine defaults this to 3 seconds. On an 18s clip that is a flash,
    // not a caption, so the default here is the rest of the sequence instead.
    map: (a, s) => {
      const start = Number(a.seconds ?? 0);
      const end = s.sequence?.durationSeconds ?? 0;
      const rest = end > start ? Number((end - start).toFixed(2)) : 0;
      return {
        track: "C1",
        text: a.text,
        seconds: start,
        durationSeconds: a.durationSeconds ?? (rest >= 1 ? rest : 3),
      };
    },
  },
  {
    name: "style_captions", command: "captions.setStyle", pack: "text",
    desc: "Style the caption track. Large text with a background reads best on vertical social video.",
    args: { size: "number — px", color: "#rrggbb", background: "boolean" },
    map: (a) => ({ track: "C1", size: a.size ?? 72, color: a.color ?? "#ffffff", background: a.background ?? true }),
  },
  {
    name: "add_title", command: "graphics.newText", pack: "text",
    desc: "Add an on-screen text layer (a title), distinct from captions. Starts at 0s and lasts durationSeconds unless startSeconds says otherwise.",
    args: { text: "string", size: "number — px", durationSeconds: "number", startSeconds: "number — when it appears, default 0" },
    // `time` MUST be explicit. graphics.newText places at the playhead when it
    // is omitted, so if the viewer has scrubbed, the title lands wherever they
    // happen to be looking and extends the sequence past the footage — 18s of
    // video turning into 36s, then 54s on a second run. `seconds` here is the
    // title's DURATION, which is not what it means on captions.add.
    map: (a, s) => ({
      text: a.text,
      size: a.size ?? 120,
      seconds: a.durationSeconds ?? Math.max(3, s.sequence?.durationSeconds ?? 3),
      time: ticks(a.startSeconds ?? 0),
    }),
  },
  {
    name: "set_audio_gain", command: "clip.audioGain", pack: "audio",
    desc: "Set a clip's audio level in dB. Negative ducks it.",
    args: { clip: "number", db: "number" },
    map: (a, s) => ({ clips: [a.clip ?? firstClip(s)], mode: "set", db: a.db ?? 0 }),
  },
  {
    name: "add_marker", command: "markers.add", pack: "cut",
    desc: "Drop a named marker to flag a moment for a human.",
    args: { seconds: "number", name: "string" },
    map: (a) => ({ target: "program", time: ticks(a.seconds ?? 0), name: a.name ?? "Marker" }),
  },
  {
    name: "export_video", command: "export.quick", pack: "export",
    desc: "Render the sequence to a file the user can download. gif is the only quick option (about 4s); prores is full quality but takes over a minute. H.264 cannot encode in the browser build, so never ask for it.",
    args: { format: "gif | prores" },
    // Named presets, not bare formats: export.quick resolves a preset to real
    // settings, and a bare format renders at the full sequence size — 18s of
    // 1080x1920 GIF takes ~150s, against ~4s for the 640x360 preset.
    map: (a) => {
      // Refuse rather than quietly hand back a different format. Asking for
      // H.264 and silently receiving a 640x360 GIF labelled "ok" is worse than
      // an error: the repair loop turns this into a visible substitution the
      // viewer can see in the step log.
      const asked = String(a.format ?? "gif").toLowerCase();
      if (/h\.?264|h\.?265|hevc|mp4|avc/.test(asked)) {
        throw new Error(
          "H.264/MP4 cannot encode in this browser build (no thread pool in WebAssembly). " +
          "Re-run export_video with format \"gif\" (fast) or \"prores\" (full frame, slow).",
        );
      }
      const prores = asked === "prores" || asked === "mov";
      return {
        preset: prores ? "Apple ProRes 422 Proxy" : "Animated GIF 640\u00d7360",
        path: prores ? "/exports/cutroom.mov" : "/exports/cutroom.gif",
        wait: true,
        // Off by default; without it captions are missing from the render.
        burnCaptions: true,
      };
    },
  },
];

export const toolIndex: Record<string, Tool> = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

export function toolPrompt(): string {
  return TOOLS.map((t) => `- ${t.name} (${t.pack}): ${t.desc}\n  args: ${JSON.stringify(t.args)}`).join("\n");
}
