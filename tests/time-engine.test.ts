import assert from "node:assert/strict";
import { advanceIngameDatetime, calculateRealisticActionCost, stepLadder } from "../src/engine/time.ts";

const rollover = advanceIngameDatetime("31-12-2025, 23:50", "Wednesday", 20);
assert.deepEqual(rollover, {
  datetime: "01-01-2026, 00:10",
  dayOfWeek: "Thursday",
  dayRolledOver: true,
  periodOfDay: "night",
});

const action = calculateRealisticActionCost("I eat breakfast then I walk to the docks.");
assert.deepEqual(action, {
  beats: ["I eat breakfast", "I walk to the docks."],
  elapsedMinutes: 19,
  ateFood: true,
  usedToilet: false,
  bathed: false,
  slept: false,
  exercisedOrWalked: true,
});

const multiAction = calculateRealisticActionCost(
  "I eat a hot meal, take off my black leather jacket, and ask Daphne Greengrass about the third-floor corridor."
);
assert.equal(multiAction.beats.length, 3, "Comma- and conjunction-separated actions remain distinct");
assert.ok(multiAction.elapsedMinutes >= 20, "Sequential meal, clothing, and dialogue beats all cost time");
assert.equal(multiAction.ateFood, true);
const singleMeal = calculateRealisticActionCost("I eat breakfast, fruit, and tea.");
assert.equal(singleMeal.beats.length, 1, "List punctuation inside one action does not create extra beats");
assert.equal(singleMeal.elapsedMinutes, 15);

assert.equal(stepLadder("Full", ["Sated", "Full", "Peckish", "Hungry"] as const, 1), "Peckish");
assert.equal(stepLadder("Full", ["Sated", "Full", "Peckish", "Hungry"] as const, 99), "Hungry");
assert.equal(stepLadder("Full", ["Sated", "Full", "Peckish", "Hungry"] as const, -99), "Sated");

console.log("✅ Time engine tests passed");
