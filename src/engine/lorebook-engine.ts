import type { SillyTavernLorebook, SillyTavernLorebookEntry } from "../types/index.ts";

export interface ActivatedLorebookEntry {
  bookName: string;
  entry: SillyTavernLorebookEntry;
  matchedKey: string;
  matchedSecondaryKeys?: string[];
  triggerType?: "constant" | "keyword" | "selective" | "recursive";
  triggerContextExcerpt?: string;
  insertionPositionLabel?: string;
  triggeredByRecursion: boolean;
  estimatedTokens: number;
}

/**
 * Normalizes any imported SillyTavern World Info / Lorebook JSON (or character_book)
 * so missing optional fields receive SillyTavern's exact defaults while preserving `extensions`.
 */
export function importSillyTavernLorebook(
  rawJson: Record<string, unknown>,
  fallbackName = "Imported Lorebook"
): SillyTavernLorebook {
  const rawEntries = (rawJson.entries ?? {}) as Record<string, Partial<SillyTavernLorebookEntry>>;
  const normalizedEntries: Record<string, SillyTavernLorebookEntry> = {};

  let idx = 0;
  for (const [keyId, raw] of Object.entries(rawEntries)) {
    const uid = typeof raw.uid === "number" ? raw.uid : Number(keyId) || idx;
    normalizedEntries[String(uid)] = {
      uid,
      key: Array.isArray(raw.key)
        ? raw.key.map(String)
        : typeof (raw as { keys?: unknown }).keys === "object" &&
            Array.isArray((raw as { keys?: unknown[] }).keys)
          ? ((raw as { keys: unknown[] }).keys.map(String))
          : [],
      keysecondary: Array.isArray(raw.keysecondary)
        ? raw.keysecondary.map(String)
        : Array.isArray((raw as { secondary_keys?: unknown[] }).secondary_keys)
          ? (raw as { secondary_keys: unknown[] }).secondary_keys.map(String)
          : [],
      comment: String(raw.comment ?? (raw as { name?: string }).name ?? `Entry #${uid}`),
      content: String(raw.content ?? ""),
      constant: Boolean(raw.constant ?? false),
      selective: Boolean(raw.selective ?? true),
      selectiveLogic: (raw.selectiveLogic as 0 | 1 | 2 | 3) ?? 0,
      order: typeof raw.order === "number" ? raw.order : 100,
      position: typeof raw.position === "number" ? raw.position : 0,
      disable: Boolean(raw.disable ?? !(raw as { enabled?: boolean }).enabled === false ? false : raw.disable),
      excludeRecursion: Boolean(raw.excludeRecursion ?? false),
      preventRecursion: Boolean(raw.preventRecursion ?? false),
      delayUntilRecursion: Boolean(raw.delayUntilRecursion ?? false),
      probability: typeof raw.probability === "number" ? raw.probability : 100,
      useProbability: Boolean(raw.useProbability ?? false),
      depth: typeof raw.depth === "number" ? raw.depth : 4,
      group: String(raw.group ?? ""),
      groupWeight: typeof raw.groupWeight === "number" ? raw.groupWeight : 100,
      scanDepth: typeof raw.scanDepth === "number" ? raw.scanDepth : null,
      caseSensitive: Boolean(raw.caseSensitive ?? false),
      matchWholeWords: raw.matchWholeWords !== undefined ? Boolean(raw.matchWholeWords) : true,
      automationId: String(raw.automationId ?? ""),
      role: typeof raw.role === "number" ? raw.role : 0,
      sticky: typeof raw.sticky === "number" ? raw.sticky : 0,
      cooldown: typeof raw.cooldown === "number" ? raw.cooldown : 0,
      delay: typeof raw.delay === "number" ? raw.delay : 0,
      vectorized: Boolean(raw.vectorized ?? false),
      addMemo: raw.addMemo !== undefined ? Boolean(raw.addMemo) : true,
      displayIndex: typeof raw.displayIndex === "number" ? raw.displayIndex : idx,
      extensions:
        typeof raw.extensions === "object" && raw.extensions !== null
          ? { ...(raw.extensions as Record<string, unknown>) }
          : {},
    };
    idx++;
  }

  return {
    name: String(rawJson.name ?? fallbackName),
    description: String(rawJson.description ?? ""),
    scanDepth: typeof rawJson.scanDepth === "number" ? rawJson.scanDepth : 4,
    tokenBudget: typeof rawJson.tokenBudget === "number" ? rawJson.tokenBudget : 1024,
    recursiveScanning:
      rawJson.recursiveScanning !== undefined ? Boolean(rawJson.recursiveScanning) : true,
    entries: normalizedEntries,
    extensions:
      typeof rawJson.extensions === "object" && rawJson.extensions !== null
        ? { ...(rawJson.extensions as Record<string, unknown>) }
        : {},
  };
}

/**
 * Exports a Lorebook to 100% SillyTavern-compatible JSON string (preserving `extensions`).
 */
export function exportSillyTavernLorebook(book: SillyTavernLorebook): string {
  return JSON.stringify(book, null, 2);
}

/**
 * Tests whether a single SillyTavern key (supporting `/regex/flags` or whole-word / substring)
 * matches `haystack`.
 */
export function matchLorebookKey(
  rawKey: string,
  haystack: string,
  caseSensitive = false,
  matchWholeWords = true
): boolean {
  const key = rawKey.trim();
  if (!key) return false;

  // Check for JS regex key `/pattern/flags`
  const regexMatch = key.match(/^\/(.+)\/([gimsuy]*)$/);
  if (regexMatch) {
    try {
      const flags = regexMatch[2].includes("i") || caseSensitive ? regexMatch[2] : regexMatch[2] + "i";
      const re = new RegExp(regexMatch[1], flags);
      return re.test(haystack);
    } catch {
      return false;
    }
  }

  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (matchWholeWords) {
    const flags = caseSensitive ? "" : "i";
    const re = new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`, flags);
    return re.test(haystack);
  }

  return caseSensitive
    ? haystack.includes(key)
    : haystack.toLowerCase().includes(key.toLowerCase());
}

/**
 * Evaluates SillyTavern Secondary Key Selective Logic:
 * 0 = AND ANY, 1 = NOT ALL, 2 = NOT ANY, 3 = AND ALL
 */
function checkSecondaryKeys(entry: SillyTavernLorebookEntry, haystack: string): boolean {
  if (!entry.selective || !entry.keysecondary || entry.keysecondary.length === 0) {
    return true;
  }
  const activeSecondary = entry.keysecondary.map((s) => s.trim()).filter(Boolean);
  if (activeSecondary.length === 0) return true;

  const matches = activeSecondary.map((k) =>
    matchLorebookKey(k, haystack, entry.caseSensitive, entry.matchWholeWords)
  );

  switch (entry.selectiveLogic) {
    case 0: // AND ANY
      return matches.some(Boolean);
    case 1: // NOT ALL
      return !matches.every(Boolean);
    case 2: // NOT ANY
      return !matches.some(Boolean);
    case 3: // AND ALL
      return matches.every(Boolean);
    default:
      return true;
  }
}

/**
 * Evaluates all active Lorebooks against the scan buffer (recent messages + current input),
 * supporting Constant (🔵), Keyword (🟢), Secondary Selective Logic, Recursion (up to `maxRecursionSteps`),
 * Inclusion Groups, and Token Budget caps.
 */
export function evaluateLorebooksForTurn(params: {
  lorebooks: SillyTavernLorebook[];
  recentMessages: string[];
  currentInput: string;
  currentTurnCount?: number;
  maxRecursionSteps?: number;
}): {
  activated: ActivatedLorebookEntry[];
  beforeCharBlock: string;
  afterCharBlock: string;
  authorsNoteTopBlock: string;
  authorsNoteBottomBlock: string;
  atDepthBlock: string;
} {
  const {
    lorebooks,
    recentMessages,
    currentInput,
    currentTurnCount = 1,
    maxRecursionSteps = 2,
  } = params;

  const activatedMap = new Map<string, ActivatedLorebookEntry>();

  for (const book of lorebooks) {
    const defaultDepth = book.scanDepth ?? 4;
    const entries = Object.values(book.entries).filter((e) => !e.disable && e.content.trim());

    // Step 1: Constant entries (🔵) + Direct Keyword Scan (🟢)
    for (const entry of entries) {
      const uniqueId = `${book.name ?? "book"}::${entry.uid}`;
      if (entry.delay > 0 && currentTurnCount < entry.delay) continue;

      if (entry.constant) {
        const posLabels: Record<number, string> = {
          0: "Before World/Char Defs (Slot [2])",
          1: "After World/Char Defs (Slot [2])",
          2: "Top of Author's Note",
          3: "Bottom of Author's Note",
          4: `In-Chat @ Depth ${entry.depth ?? 4}`,
          5: "Top of Examples",
          6: "Bottom of Examples",
        };
        activatedMap.set(uniqueId, {
          bookName: book.name ?? "Lorebook",
          entry,
          matchedKey: "[🔵 Constant — Always Active]",
          matchedSecondaryKeys: [],
          triggerType: "constant",
          triggerContextExcerpt: "Constant entry (always active regardless of keywords)",
          insertionPositionLabel: posLabels[entry.position] || "After World Defs",
          triggeredByRecursion: false,
          estimatedTokens: Math.ceil(entry.content.length / 4),
        });
        continue;
      }

      if (entry.delayUntilRecursion) continue;

      const depth = entry.scanDepth ?? defaultDepth;
      const scanWindow = [...recentMessages.slice(-depth), currentInput].join("\n");

      const matchedPrimary = entry.key.find((k) =>
        matchLorebookKey(k, scanWindow, entry.caseSensitive, entry.matchWholeWords)
      );

      if (matchedPrimary && checkSecondaryKeys(entry, scanWindow)) {
        if (entry.useProbability && entry.probability < 100) {
          if (Math.random() * 100 > entry.probability) continue;
        }
        const matchedSec = (entry.keysecondary || []).filter((k) =>
          matchLorebookKey(k, scanWindow, entry.caseSensitive, entry.matchWholeWords)
        );
        const idx = scanWindow.toLowerCase().indexOf(matchedPrimary.replace(/^\/|\/[a-z]*$/g, "").toLowerCase());
        const excerpt =
          idx >= 0
            ? `...${scanWindow.slice(Math.max(0, idx - 35), Math.min(scanWindow.length, idx + matchedPrimary.length + 45)).replace(/\s+/g, " ")}...`
            : `Matched "${matchedPrimary}" in recent ${depth} messages / input`;
        const posLabels: Record<number, string> = {
          0: "Before World/Char Defs (Slot [2])",
          1: "After World/Char Defs (Slot [2])",
          2: "Top of Author's Note",
          3: "Bottom of Author's Note",
          4: `In-Chat @ Depth ${entry.depth ?? 4}`,
          5: "Top of Examples",
          6: "Bottom of Examples",
        };
        activatedMap.set(uniqueId, {
          bookName: book.name ?? "Lorebook",
          entry,
          matchedKey: matchedSec.length
            ? `${matchedPrimary} + [${matchedSec.join(", ")}]`
            : matchedPrimary,
          matchedSecondaryKeys: matchedSec,
          triggerType: matchedSec.length ? "selective" : "keyword",
          triggerContextExcerpt: excerpt,
          insertionPositionLabel: posLabels[entry.position] || "After World Defs",
          triggeredByRecursion: false,
          estimatedTokens: Math.ceil(entry.content.length / 4),
        });
      }
    }

    // Step 2: Recursive Scanning (up to maxRecursionSteps)
    if (book.recursiveScanning) {
      for (let step = 0; step < maxRecursionSteps; step++) {
        const recursiveCorpus = Array.from(activatedMap.values())
          .filter((a) => !a.entry.preventRecursion)
          .map((a) => a.entry.content)
          .join("\n");

        if (!recursiveCorpus.trim()) break;
        let addedAny = false;

        for (const entry of entries) {
          const uniqueId = `${book.name ?? "book"}::${entry.uid}`;
          if (activatedMap.has(uniqueId) || entry.excludeRecursion) continue;

          const matchedPrimary = entry.key.find((k) =>
            matchLorebookKey(k, recursiveCorpus, entry.caseSensitive, entry.matchWholeWords)
          );

          if (matchedPrimary && checkSecondaryKeys(entry, recursiveCorpus)) {
            activatedMap.set(uniqueId, {
              bookName: book.name ?? "Lorebook",
              entry,
              matchedKey: `${matchedPrimary} (🔗 recursion)`,
              matchedSecondaryKeys: [],
              triggerType: "recursive",
              triggerContextExcerpt: `Triggered recursively by keyword "${matchedPrimary}" inside another activated Lorebook entry`,
              insertionPositionLabel: `Position ${entry.position}`,
              triggeredByRecursion: true,
              estimatedTokens: Math.ceil(entry.content.length / 4),
            });
            addedAny = true;
          }
        }
        if (!addedAny) break;
      }
    }
  }

  // Step 3: Inclusion Group Resolution (highest order wins within a named group)
  const groupWinners = new Map<string, ActivatedLorebookEntry>();
  const ungrouped: ActivatedLorebookEntry[] = [];

  for (const item of activatedMap.values()) {
    const grp = item.entry.group?.trim();
    if (!grp) {
      ungrouped.push(item);
      continue;
    }
    const existing = groupWinners.get(grp);
    if (!existing || item.entry.order >= existing.entry.order) {
      groupWinners.set(grp, item);
    }
  }

  // Step 4: Sort Constant-first, then by Insertion Order ascending (higher order = closer to generation)
  const candidates = [...ungrouped, ...groupWinners.values()].sort((a, b) => {
    if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1;
    return a.entry.order - b.entry.order;
  });

  // Step 5: Enforce Token Budget (sum of active books' budgets, default 1024 per book)
  const totalBudget = lorebooks.reduce((acc, b) => acc + (b.tokenBudget ?? 1024), 0) || 1024;
  let usedTokens = 0;
  const finalActivated: ActivatedLorebookEntry[] = [];

  for (const cand of candidates) {
    if (usedTokens + cand.estimatedTokens <= totalBudget || cand.entry.constant) {
      finalActivated.push(cand);
      usedTokens += cand.estimatedTokens;
    }
  }

  // Step 6: Bucket by SillyTavern Insertion Position
  const byPos = (positions: number[]) =>
    finalActivated
      .filter((a) => positions.includes(a.entry.position))
      .map((a) => a.entry.content.trim())
      .join("\n\n");

  return {
    activated: finalActivated,
    beforeCharBlock: byPos([0]),
    afterCharBlock: byPos([1, 5, 6]),
    authorsNoteTopBlock: byPos([2]),
    authorsNoteBottomBlock: byPos([3]),
    atDepthBlock: byPos([4]),
  };
}
