import {
  AROUSAL_RUNGS,
  BLADDER_RUNGS,
  ENERGY_RUNGS,
  HUNGER_RUNGS,
  HYGIENE_RUNGS,
  type NPCCard,
  type ProtagonistSheet,
  type VitalsLadders,
} from "../types/index.ts";

const COLOUR_WORDS_REGEX =
  /\b(black|white|grey|gray|charcoal|slate|silver|gold|golden|red|crimson|scarlet|burgundy|maroon|pink|rose|orange|amber|rust|yellow|cream|ivory|beige|tan|khaki|brown|chocolate|mahogany|bronze|copper|green|emerald|olive|forest|sage|mint|lime|teal|cyan|turquoise|blue|navy|cobalt|sapphire|indigo|denim|sky-blue|light-blue|dark-blue|purple|violet|lavender|plum|magenta|lilac|faded-black|faded-blue|faded-navy|off-white|dark-green|dark-grey|dark-brown)\b/i;

const BANNED_FACECLAIM_PLACEHOLDERS =
  /^(unknown|none|n\/a|tbd|assign faceclaim|adult male|adult female|placeholder|random)/i;

/**
 * Enforces the Mandatory Faceclaim Rule:
 * - Must be a non-empty real actor/actress name
 * - If `isMinor` is true, automatically appends `(younger)` if missing
 */
export function enforceFaceclaimLock(
  candidateFaceclaim: string | undefined,
  previousFaceclaim: string | undefined,
  isMinor: boolean
): string {
  const raw = (candidateFaceclaim ?? "").trim();
  const isValid = raw.length >= 3 && !BANNED_FACECLAIM_PLACEHOLDERS.test(raw);
  const chosen = isValid ? raw : previousFaceclaim || "Mackenzie Foy";

  if (isMinor && !/\((younger|teenager)\)/i.test(chosen)) {
    return `${chosen} (younger)`;
  }
  return chosen;
}

/**
 * Enforces the Mandatory Garment & Accessory Colour Rule:
 * Every garment/accessory must contain an explicit colour word.
 * If an LLM drops the colour on an unchanged item, restores the previous turn's valid string.
 */
export function enforceGarmentListSpecificity(
  candidateItems: string[] | undefined,
  previousItems: string[]
): string[] {
  if (!Array.isArray(candidateItems) || candidateItems.length === 0) {
    return previousItems;
  }

  return candidateItems.map((item, idx) => {
    const trimmed = item.trim();
    if (COLOUR_WORDS_REGEX.test(trimmed)) {
      return trimmed;
    }
    // Attempt to match a previous item of the same garment type that already had a colour
    const prevMatch = previousItems.find((p) => {
      const lastWord = trimmed.split(/\s+/).at(-1)?.toLowerCase();
      return lastWord && p.toLowerCase().includes(lastWord);
    });
    if (prevMatch && COLOUR_WORDS_REGEX.test(prevMatch)) {
      return prevMatch;
    }
    if (previousItems[idx] && COLOUR_WORDS_REGEX.test(previousItems[idx])) {
      return previousItems[idx];
    }
    return `charcoal-grey ${trimmed}`;
  });
}

/**
 * Validates and clamps Vitals Ladders so utility models can never invent invalid ladder rungs
 * or output numeric values (e.g., "80%" or "Very Hungry").
 */
export function sanitizeVitalsLadders(
  candidate: Partial<VitalsLadders> | undefined,
  previous: VitalsLadders
): VitalsLadders {
  if (!candidate) return previous;

  const pickRung = <T extends readonly string[]>(
    val: string | undefined,
    allowed: T,
    fallback: T[number]
  ): T[number] => {
    if (!val) return fallback;
    const exact = allowed.find((r) => r.toLowerCase() === val.trim().toLowerCase());
    return exact ?? fallback;
  };

  return {
    hunger: pickRung(candidate.hunger, HUNGER_RUNGS, previous.hunger),
    energy: pickRung(candidate.energy, ENERGY_RUNGS, previous.energy),
    hygiene: pickRung(candidate.hygiene, HYGIENE_RUNGS, previous.hygiene),
    bladder_bowel: pickRung(candidate.bladder_bowel, BLADDER_RUNGS, previous.bladder_bowel),
    arousal: pickRung(candidate.arousal, AROUSAL_RUNGS, previous.arousal),
    health:
      typeof candidate.health === "string" && candidate.health.trim().length > 0
        ? candidate.health.trim()
        : previous.health,
  };
}

/**
 * Applies kill-switch visual validation to a Protagonist or NPC record.
 */
export function validateAndRepairCharacterVisuals<T extends ProtagonistSheet | NPCCard>(
  updated: T,
  previous: T
): T {
  const isNpc = "physical" in updated;
  const isMinor = isNpc ? (updated as NPCCard).is_minor : updated.age < 18;

  updated.faceclaim = enforceFaceclaimLock(updated.faceclaim, previous.faceclaim, isMinor);

  if (isNpc) {
    const npcUpd = updated as NPCCard;
    const npcPrev = previous as NPCCard;
    npcUpd.visual_state.garments = enforceGarmentListSpecificity(
      npcUpd.visual_state.garments,
      npcPrev.visual_state.garments
    );
    npcUpd.visual_state.accessories = enforceGarmentListSpecificity(
      npcUpd.visual_state.accessories,
      npcPrev.visual_state.accessories
    );
  } else {
    const protUpd = updated as ProtagonistSheet;
    const protPrev = previous as ProtagonistSheet;
    protUpd.garments = enforceGarmentListSpecificity(protUpd.garments, protPrev.garments);
    protUpd.accessories = enforceGarmentListSpecificity(
      protUpd.accessories,
      protPrev.accessories
    );
  }

  return updated;
}
