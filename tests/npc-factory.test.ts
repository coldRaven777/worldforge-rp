import assert from "node:assert/strict";
import { buildNpcCardFromRawLlmObject } from "../src/engine/npc-factory.ts";

const npc = buildNpcCardFromRawLlmObject(
  { name: "Sofia", age: 16, gender: "female" },
  "North Hall",
  true
);

assert.equal(npc.name, "Sofia");
assert.equal(npc.location_state.current_location, "North Hall");
assert.equal(npc.location_state.is_present, true);
assert.equal(npc.is_minor, true);
assert.match(npc.faceclaim, /\(younger\)$/);
assert.equal(npc.diary_entries?.length, 0);
assert.equal(npc.memories.length, 0);

const hyphenatedName = buildNpcCardFromRawLlmObject({ name: "Anne-Marie" }, "Hall", true);
const spacedName = buildNpcCardFromRawLlmObject(
  { name: "Anne Marie" },
  "Hall",
  true,
  [hyphenatedName.id]
);
assert.notEqual(spacedName.id, hyphenatedName.id, "A colliding normalized ID gets a unique suffix");

console.log("✅ NPC factory tests passed");
