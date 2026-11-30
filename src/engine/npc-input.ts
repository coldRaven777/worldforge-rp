const INTERACTION_TARGET_PATTERN = /\b(?:approach|ask|address|call|find|follow|greet|meet|question|speak\s+to|talk\s+to|visit)\s+(?:the\s+)?([\p{Lu}][\p{L}'-]*\.?(?:\s+[\p{Lu}][\p{L}'-]*\.?){0,2})/u;
const NPC_TITLE_PREFIXES = new Set(["captain", "detective", "doctor", "dr.", "inspector", "officer", "professor", "sergeant"]);

function stripNpcTitle(name: string): string {
  const parts = name.trim().split(/\s+/);
  return NPC_TITLE_PREFIXES.has(parts[0]?.toLowerCase() ?? "") ? parts.slice(1).join(" ") : name.trim();
}

function namesReferToSameNpc(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right} `) || right.startsWith(`${left} `);
}

export function extractNewNpcName(userInput: string, knownNames: readonly string[]): string | null {
  const match = INTERACTION_TARGET_PATTERN.exec(userInput);
  const candidate = match?.[1]?.trim();
  if (!candidate) return null;

  const normalizedCandidate = candidate.toLowerCase();
  const candidateWithoutTitle = stripNpcTitle(candidate).toLowerCase();
  const isKnown = knownNames.some((name) => {
    const normalizedName = name.trim().toLowerCase();
    const nameWithoutTitle = stripNpcTitle(name).toLowerCase();
    return (
      namesReferToSameNpc(normalizedName, normalizedCandidate) ||
      namesReferToSameNpc(nameWithoutTitle, candidateWithoutTitle)
    );
  });
  return isKnown ? null : candidate;
}

const FEMALE_NAME_ENDINGS = /(?:a|ine|elle|ette|ie)$/i;
const FEMALE_NAMES_WITH_OTHER_ENDINGS = new Set(["marie"]);

/** Heuristic fallback for offline-created NPCs; live generation should provide gender explicitly. */
export function inferNpcGender(name: string): "male" | "female" {
  const nameParts = name.trim().split(/\s+/);
  const firstName = NPC_TITLE_PREFIXES.has(nameParts[0]?.toLowerCase() ?? "") ? nameParts[1] : nameParts[0];
  const normalizedFirstName = firstName?.toLowerCase() ?? "";
  return FEMALE_NAMES_WITH_OTHER_ENDINGS.has(normalizedFirstName) || FEMALE_NAME_ENDINGS.test(normalizedFirstName)
    ? "female"
    : "male";
}
