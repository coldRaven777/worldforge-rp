import type { ChatTurn, NPCCard, NPCMemory, TurnSnapshot, WorldCard, WorldEvent } from "../types/index.ts";

/**
 * Turn-Indexed Snapshot & Timeline Branch Manager.
 * Solves the #1 state-corruption bug in stateful roleplay frontends:
 * When a user Swipes (regenerates), Edits a past message, or Forks a Worldline (`branch_id`),
 * all variables, outfits, NPC states, events, and 2-event memories roll back deterministically.
 */
export class TurnSnapshotStore {
  private snapshots: Map<string, TurnSnapshot> = new Map();

  private key(branchId: string, turnId: number): string {
    return `${branchId}::${turnId}`;
  }

  /**
   * Saves a deep-cloned immutable snapshot at the end of `turnId` on `branchId`.
   */
  public saveSnapshot(params: {
    turnId: number;
    branchId: string;
    world: WorldCard;
    npcs: NPCCard[];
    macroStorySummary?: string;
    activeThreadsLedger?: string[];
  }): TurnSnapshot {
    const snapshot: TurnSnapshot = structuredClone({
      turn_id: params.turnId,
      branch_id: params.branchId,
      timestamp: Date.now(),
      protagonist: params.world.protagonist,
      tracked_variables: params.world.tracked_variables,
      npcs: params.npcs,
      macro_story_summary: params.macroStorySummary,
      active_threads_ledger: params.activeThreadsLedger,
    });

    this.snapshots.set(this.key(params.branchId, params.turnId), snapshot);
    return snapshot;
  }

  /**
   * Restores the exact world state, NPC state, events, and memories as of `targetTurnId`
   * (used right before Swiping/Regenerating turn `targetTurnId + 1`).
   */
  public rollbackToTurn(params: {
    targetTurnId: number;
    branchId: string;
    world: WorldCard;
    allEvents: WorldEvent[];
    chatHistory: ChatTurn[];
  }): {
    restoredWorld: WorldCard;
    restoredNpcs: NPCCard[];
    restoredEvents: WorldEvent[];
    restoredChatHistory: ChatTurn[];
  } {
    const { targetTurnId, branchId, world, allEvents, chatHistory } = params;
    const snap = this.snapshots.get(this.key(branchId, targetTurnId));
    if (!snap) {
      throw new Error(`No snapshot found for branch="${branchId}" at turn=${targetTurnId}`);
    }

    const clonedSnap = structuredClone(snap);
    const restoredWorld: WorldCard = {
      ...structuredClone(world),
      protagonist: clonedSnap.protagonist,
      tracked_variables: clonedSnap.tracked_variables,
    };

    // Prune any events and memories created after `targetTurnId` on this branch
    const restoredEvents = allEvents.filter(
      (ev) => ev.branch_id !== branchId || ev.turn_id <= targetTurnId
    );
    const restoredNpcs = clonedSnap.npcs.map((npc) => ({
      ...npc,
      memories: npc.memories.filter(
        (m: NPCMemory) => m.branch_id !== branchId || m.created_at_turn_id <= targetTurnId
      ),
    }));
    const restoredChatHistory = chatHistory.filter(
      (t) => t.branch_id !== branchId || t.turn_id <= targetTurnId
    );

    return {
      restoredWorld,
      restoredNpcs,
      restoredEvents,
      restoredChatHistory,
    };
  }

  /**
   * Forks a new timeline branch (`newBranchId`, e.g., a new Kerr divergence `worldline_z`)
   * from `fromTurnId` on `sourceBranchId`.
   */
  public forkBranch(params: {
    sourceBranchId: string;
    fromTurnId: number;
    newBranchId: string;
  }): TurnSnapshot {
    const baseSnap = this.snapshots.get(this.key(params.sourceBranchId, params.fromTurnId));
    if (!baseSnap) {
      throw new Error(
        `Cannot fork: missing snapshot ${params.sourceBranchId}::${params.fromTurnId}`
      );
    }
    const forked: TurnSnapshot = structuredClone({
      ...baseSnap,
      branch_id: params.newBranchId,
      timestamp: Date.now(),
    });
    this.snapshots.set(this.key(params.newBranchId, params.fromTurnId), forked);
    return forked;
  }
}
