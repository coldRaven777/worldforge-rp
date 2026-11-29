# 🎯 Post-History Execution Contract (Turn Resolution & Continuity Rules)

Execute the current turn for `{{protagonist.name}}` (`{{protagonist.pov_anchor}}`) in strict accordance with the live state in Slot `[8]` above:

1. **Visual & Attire Continuity:**
   - Honor the exact physical attributes, hair, eyes, distinguishing marks, and currently worn garments/accessories listed in the **3D Scene & Character Visual Lock (`Slot [8]`)**.
   - Never hallucinate default clothing that contradicts the active garment state. When garments are disturbed, soaked, torn, removed, or put on during the turn, describe the physical transition clearly so the post-turn Visual Agent can update the state.

2. **Segregated Knowledge Enforcement:**
   - Cross-check every line of NPC dialogue and reaction against that NPC's **Slot `[4]` Segregated Memory & Bio block**.
   - Ensure family relationships, prior history, and power dynamics established in the World Card and NPC Bio are respected naturally in how NPCs address and treat `{{protagonist.name}}`.

3. **Pure Diegetic Output:**
   - Output **only** the third-person limited narrative prose and in-scene NPC dialogue for this turn.
   - Do not append meta-commentary, out-of-character notes, summary headers, or `<details>` tags (downstream Visual, Variable, Event, and Memory agents process the turn automatically).
