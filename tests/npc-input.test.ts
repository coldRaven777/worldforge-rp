import assert from "node:assert/strict";
import { extractNewNpcName, inferNpcGender } from "../src/engine/npc-input.ts";

assert.equal(
  extractNewNpcName("I approach Inspector Sofia in the hall and ask for directions.", []),
  "Inspector Sofia"
);
assert.equal(
  extractNewNpcName("I ask Daphne Greengrass about the third-floor corridor.", ["Daphne Greengrass"]),
  null,
  "Known NPCs are not treated as new characters"
);
assert.equal(
  extractNewNpcName("I ask Daphne about the third-floor corridor.", ["Daphne Greengrass"]),
  null,
  "A known NPC is not duplicated when the player uses only a first name"
);
assert.equal(
  extractNewNpcName("I approach Inspector Sofia in the hall.", ["Sofia Moreau"]),
  null,
  "A known NPC remains matched when addressed by title and given name"
);
assert.equal(
  extractNewNpcName("I approach Dr. Sofia in the hall.", ["Sofia Moreau"]),
  null,
  "Abbreviated titles are preserved for known-NPC matching"
);
assert.equal(extractNewNpcName("I ask for directions in the hall.", []), null);
assert.equal(inferNpcGender("Marie Smith"), "female");
assert.equal(inferNpcGender("Inspector Sofia"), "female");
assert.equal(inferNpcGender("Dr. Sofia"), "female");
assert.equal(inferNpcGender("George Smith"), "male");

console.log("✅ NPC input tests passed");
