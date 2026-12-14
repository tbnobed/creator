export type ShotContinuityMode = "cut" | "continuous";

/** At most this many consecutive continuous shots; the next one is forced to cut. */
export const MAX_CONTINUOUS_CHAIN = 3;

const framingChange = /\b(?:wide(?:r)?(?:\s+shot)?|long\s+shot|extreme\s+long|establishing|tight(?:er)?|close[-\s]?ups?|closeup|extreme\s+close|ecu|medium(?:\s+(?:close|wide|shot|long))?|mcu|two[-\s]shot|over[-\s]the[-\s]shoulder|ots|insert(?:\s+shot)?|cutaway|cut\s+to|reverse(?:\s+(?:shot|angle))?|pov|point\s+of\s+view|new\s+angle|another\s+angle|different\s+angle|high\s+angle|low\s+angle|aerial|overhead|bird'?s[-\s]eye|back\s+to)\b/i;
const continuation = /\b(?:continuous|continues|continuing|same\s+(?:shot|angle|framing|take)|still\s+on|holds?\s+on|camera\s+holds|uninterrupted|without\s+a\s+cut|unbroken)\b/i;

function primarySubject(text: string, castNames: readonly string[]): string | null {
  let best: { name: string; at: number } | null = null;
  for (const name of castNames) {
    const first = name.trim().split(/\s+/)[0];
    if (!first) continue;
    const match = new RegExp(`(?<![\\p{L}\\p{N}_])${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu").exec(text);
    if (match && (!best || match.index < best.at)) best = { name, at: match.index };
  }
  return best?.name ?? null;
}

/**
 * Default is "cut". A shot is "continuous" only when its description explicitly
 * continues the previous moment and implies no framing or subject change.
 */
export function inferContinuityMode(prompt: string, previousPrompt: string | null, castNames: readonly string[] = []): ShotContinuityMode {
  if (previousPrompt === null) return "cut";
  if (framingChange.test(prompt)) return "cut";
  if (!continuation.test(prompt)) return "cut";
  const subject = primarySubject(prompt, castNames);
  const previousSubject = primarySubject(previousPrompt, castNames);
  if (subject && previousSubject && subject !== previousSubject) return "cut";
  return "continuous";
}

export function normalizeContinuityMode(value: unknown): ShotContinuityMode {
  return value === "continuous" ? "continuous" : "cut";
}

/**
 * Effective per-shot modes for one scene's ordered shots. The first shot of a
 * scene always cuts; continuous chains are capped at MAX_CONTINUOUS_CHAIN.
 */
export function effectiveContinuityModes(modes: readonly ShotContinuityMode[]): ShotContinuityMode[] {
  let run = 0;
  return modes.map((mode, index) => {
    if (index > 0 && mode === "continuous" && run < MAX_CONTINUOUS_CHAIN) {
      run++;
      return "continuous";
    }
    run = 0;
    return "cut";
  });
}
