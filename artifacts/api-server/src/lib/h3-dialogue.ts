/** Speaker labels are metadata, never part of H3's spoken <d> payload. */
export type H3DialogueTurn = { speakerIndex: number | null; text: string; voiceover?: true };

const nameWords = (s: string) => s.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}\s'’-]/gu, " ").split(/\s+/).filter(Boolean);

/** Indices of names that contain the label as a whole-word sequence, e.g. a surname. */
export function nameParts(names: readonly string[], label: string): number[] {
  const wanted = nameWords(label);
  if (!wanted.length || wanted.join("").length < 3) return [];
  return names.flatMap((name, i) => {
    const words = nameWords(name);
    for (let at = 0; at + wanted.length <= words.length; at++) {
      if (wanted.every((w, k) => words[at + k] === w)) return [i];
    }
    return [];
  });
}

export function h3DialogueTurns(dialogue: string, names: string[]): H3DialogueTurn[] | null {
  const normalize = (s: string) => s.trim().toLocaleLowerCase().replace(/\s+/g, " ");
  const resolve = (label: string) => {
    const exact = names.map((n, i) => normalize(n) === normalize(label) ? i : -1).filter(i => i >= 0);
    if (exact.length === 1) return exact[0];
    const first = names.map((n, i) => normalize(n).split(" ")[0] === normalize(label) ? i : -1).filter(i => i >= 0);
    if (first.length === 1) return first[0];
    if (first.length > 1) return null;
    // Screenplays often label speakers by surname ("RIDLEY" for "Ava Ridley").
    const part = nameParts(names, label);
    return part.length === 1 ? part[0] : null;
  };
  const turns: H3DialogueTurn[] = [];
  let labeled = false;
  // Some older drafts put several screenplay turns on one line.
  const aliases = [...new Set(names.flatMap(n => [n, ...n.split(/\s+/).filter(w => w.length >= 3)]))];
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const normalized = aliases.length
    ? dialogue.replace(new RegExp(`([.!?…]["']?)[ \\t]+((?:${aliases.map(escape).join("|")})\\s*:)`, "gi"), "$1\n$2")
    : dialogue;
  for (const raw of normalized.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || /^\([^)]*\)$/.test(line)) continue;
    const match = line.match(/^([^:\n]{1,80}):\s*(.*)$/u);
    const index = match ? resolve(match[1].replace(/\s*\([^)]*\)\s*$/, "")) : null;
    const voiceover = match && /^(?:narrator|narration|voice[- ]?over|v\.?o\.?)$/i.test(match[1].trim());
    if (voiceover) {
      labeled = true;
      turns.push({ speakerIndex: null, text: match![2], voiceover: true });
      continue;
    }
    if (match && (index !== null || /^[\p{Lu}\d .’'-]+$/u.test(match[1].replace(/\s*\([^)]*\)\s*$/, "")))) {
      if (index === null) {
        const available = names.length ? ` Characters available to this shot: ${names.join(", ")}.` : " No characters are available to this shot.";
        throw new Error(`Dialogue speaker "${match[1]}" does not match a selected character.${available} Assign or lock that character before rendering; speaker names will not be read aloud.`);
      }
      labeled = true;
      turns.push({ speakerIndex: index, text: match[2] });
    } else if (turns.length) {
      turns[turns.length - 1].text += ` ${line}`;
    } else {
      turns.push({ speakerIndex: null, text: line });
    }
  }
  return labeled ? turns.filter(t => t.text.trim()) : null;
}


// Screenplay audio cues ("SFX: thunder", "MUSIC: low strings") describe sound,
// not a speaker. They must never be voiced or treated as unassigned characters.
const soundCueLabel = /^\s*\(?\s*(?:sfx|s\.f\.x\.?|fx|sound(?:\s*(?:fx|effects?))?|sound\s*design|ambien(?:ce|t)|atmos(?:phere)?|music|score|bgm|foley|audio)\s*\)?\s*:\s*(.*)$/i;

export function separateSoundCues(dialogue: string): { speech: string; soundCues: string[] } {
  const soundCues: string[] = [];
  const speech: string[] = [];
  for (const line of dialogue.replace(/\r\n?/g, "\n").split("\n")) {
    const cue = line.match(soundCueLabel);
    if (cue) {
      if (cue[1].trim()) soundCues.push(cue[1].trim());
    } else {
      speech.push(line);
    }
  }
  return { speech: speech.join("\n").trim(), soundCues };
}
