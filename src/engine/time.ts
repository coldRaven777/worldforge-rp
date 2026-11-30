export interface ActionCost {
  beats: string[];
  elapsedMinutes: number;
  ateFood: boolean;
  usedToilet: boolean;
  bathed: boolean;
  slept: boolean;
  exercisedOrWalked: boolean;
}

const DAYS_OF_WEEK = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export function advanceIngameDatetime(
  currentStr: string,
  currentDayOfWeek: string,
  minutesToAdd: number
): { datetime: string; dayOfWeek: string; dayRolledOver: boolean; periodOfDay: string } {
  const [datePart, timePart] = currentStr.split(",").map((part) => part.trim());
  const [dd, mm, yyyy] = (datePart || "21-12-2010").split("-").map(Number);
  const [hh, min] = (timePart || "14:20").split(":").map(Number);

  const date = new Date(
    Date.UTC(
      Number.isFinite(yyyy) ? yyyy : 2010,
      (Number.isFinite(mm) ? mm : 12) - 1,
      Number.isFinite(dd) ? dd : 21,
      Number.isFinite(hh) ? hh : 14,
      Number.isFinite(min) ? min : 20
    )
  );
  const previousDay = date.getUTCDate();
  date.setUTCMinutes(date.getUTCMinutes() + minutesToAdd);

  const pad = (value: number) => String(value).padStart(2, "0");
  const datetime = `${pad(date.getUTCDate())}-${pad(date.getUTCMonth() + 1)}-${date.getUTCFullYear()}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
  const hour = date.getUTCHours();
  const periodOfDay =
    hour < 6 ? "night" : hour < 12 ? "morning" : hour < 18 ? "afternoon" : hour < 22 ? "evening" : "night";

  return {
    datetime,
    dayOfWeek: DAYS_OF_WEEK[date.getUTCDay()] ?? currentDayOfWeek,
    dayRolledOver: date.getUTCDate() !== previousDay,
    periodOfDay,
  };
}

const ACTION_VERBS = "ask|speak|talk|tell|say|discuss|question|chat|eat|drink|walk|go|head|drive|take off|remove|shower|sleep|nap|use|visit|enter|leave|run|study|work";
const ACTION_SEPARATOR = new RegExp(
  String.raw`(?:,\s*(?:and\s+)?(?=(?:i\s+)?(?:${ACTION_VERBS})\b)|;\s*|\s+(?:and\s+then|then)\s+|\s+and\s+(?=(?:i\s+)?(?:${ACTION_VERBS})\b)|\.\s+)`,
  "i"
);

export function calculateRealisticActionCost(userInput: string): ActionCost {
  const rawBeats = userInput
    .split(ACTION_SEPARATOR)
    .map((beat) => beat.trim().replace(/^and\s+/i, ""))
    .filter(Boolean);
  const beats = rawBeats.length > 0 ? rawBeats : [userInput.trim()];

  let elapsedMinutes = 0;
  let ateFood = false;
  let usedToilet = false;
  let bathed = false;
  let slept = false;
  let exercisedOrWalked = false;

  for (const beat of beats) {
    const lowerBeat = beat.toLowerCase();
    if (/\b(sleep|go to bed|slept all night)\b/.test(lowerBeat)) {
      elapsedMinutes += 480;
      slept = true;
    } else if (/\b(nap|rest for an hour)\b/.test(lowerBeat)) {
      elapsedMinutes += 60;
      slept = true;
    } else if (/\b(eat|breakfast|lunch|dinner|feast|snack|drink tea|drink coffee|bifana)\b/.test(lowerBeat)) {
      elapsedMinutes += 15;
      ateFood = true;
    } else if (/\b(piss|pee|urinate|toilet|bathroom|restroom|relieve)\b/.test(lowerBeat)) {
      elapsedMinutes += 4;
      usedToilet = true;
    } else if (/\b(shower|bath|bathe|wash up)\b/.test(lowerBeat)) {
      elapsedMinutes += 15;
      bathed = true;
    } else if (/\b(ask|speak|talk|tell|say|discuss|question|chat)\b/.test(lowerBeat)) {
      elapsedMinutes += 5;
    } else if (/\b(class|study|code|compile|build|assemble|work|library)\b/.test(lowerBeat)) {
      elapsedMinutes += 30;
    } else if (/\b(walk|go to|head to|drive|ferry|corridor|great hall|docks|apartment)\b/.test(lowerBeat)) {
      elapsedMinutes += 4;
      exercisedOrWalked = true;
    } else {
      elapsedMinutes += 2;
    }
  }

  return {
    beats,
    elapsedMinutes: Math.max(1, Math.min(480, elapsedMinutes)),
    ateFood,
    usedToilet,
    bathed,
    slept,
    exercisedOrWalked,
  };
}

export function stepLadder<const T extends readonly string[]>(
  current: T[number],
  ladder: T,
  delta: number
): T[number] {
  const index = Math.max(0, ladder.indexOf(current));
  const nextIndex = Math.min(ladder.length - 1, Math.max(0, index + delta));
  return ladder[nextIndex];
}
