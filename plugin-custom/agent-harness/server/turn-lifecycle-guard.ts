import { ledgerToMetadata, type SessionStateLedger } from "../shared/session-state-ledger.js";
import type { HarnessActiveTurnSnapshot, HarnessAgentMetadata } from "../shared/types.js";

export interface PromptRouteState {
  seq: number;
  inFlight: boolean;
  completedAt: number;
}

export interface FinishPromptRouteInput {
  agentId: string;
  seq: number;
  failed: boolean;
  nowMs?: number;
}

export interface ConsumePromptRouteInput {
  agentId: string;
  ttlMs: number;
  nowMs?: number;
}

export interface SweepPromptRoutesInput {
  ttlMs: number;
  nowMs?: number;
}

export interface SweepAgentPromptRouteInput {
  agentId: string;
  ttlMs: number;
  nowMs?: number;
}

export interface StageActiveTurnInput {
  agentId: string;
  ledger: SessionStateLedger;
  nextFrozen: SessionStateLedger;
  hasExplicitPrompt: boolean;
  hasExplicitTurnId: boolean;
}

export interface TurnLifecycleGuard {
  withLock<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
  beginPromptRoute(agentId: string): number;
  finishPromptRoute(input: FinishPromptRouteInput): void;
  abortPromptRoute(agentId: string, seq: number): void;
  consumePromptRoute(input: ConsumePromptRouteInput): PromptRouteState | null;
  sweepExpiredPromptRoutes(input: SweepPromptRoutesInput): void;
  sweepAgentExpiredPromptRoute(input: SweepAgentPromptRouteInput): void;
  stageOrApplyActiveTurn(input: StageActiveTurnInput): HarnessAgentMetadata;
  rebindPendingTurnId(agentId: string, turnId: string): boolean;
  promotePendingActiveTurn(agentId: string, settledLedger: SessionStateLedger): SessionStateLedger;
  clearPromptRoute(agentId: string): void;
  evictAgent(agentId: string): void;
  clearAll(): void;
}

/**
 * Owns per-agent lifecycle serialization, prompt/turn hook deduplication,
 * and staging of pre-turn active snapshots across overlapping turn edges.
 */
export function createTurnLifecycleGuard(): TurnLifecycleGuard {
  const lifecycleLockByAgent = new Map<string, Promise<void>>();
  const pendingNextActiveTurnByAgent = new Map<string, HarnessActiveTurnSnapshot>();
  const recentPromptHookByAgent = new Map<string, PromptRouteState>();
  let promptHookSeq = 0;

  async function withLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const prev = lifecycleLockByAgent.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const currentTail = prev.then(
      () => gate,
      () => gate,
    );
    lifecycleLockByAgent.set(agentId, currentTail);
    try {
      await prev.catch(() => {});
      return await fn();
    } finally {
      release();
      if (lifecycleLockByAgent.get(agentId) === currentTail) {
        lifecycleLockByAgent.delete(agentId);
      }
    }
  }

  function beginPromptRoute(agentId: string): number {
    const seq = ++promptHookSeq;
    recentPromptHookByAgent.set(agentId, { seq, inFlight: true, completedAt: 0 });
    return seq;
  }

  function finishPromptRoute(input: FinishPromptRouteInput): void {
    const current = recentPromptHookByAgent.get(input.agentId);
    if (current?.seq !== input.seq) {
      return;
    }
    if (input.failed) {
      recentPromptHookByAgent.delete(input.agentId);
      return;
    }
    recentPromptHookByAgent.set(input.agentId, {
      seq: input.seq,
      inFlight: false,
      completedAt: input.nowMs ?? Date.now(),
    });
  }

  function abortPromptRoute(agentId: string, seq: number): void {
    if (recentPromptHookByAgent.get(agentId)?.seq === seq) {
      recentPromptHookByAgent.delete(agentId);
    }
  }

  function consumePromptRoute(input: ConsumePromptRouteInput): PromptRouteState | null {
    const state = recentPromptHookByAgent.get(input.agentId);
    if (!state) {
      return null;
    }
    recentPromptHookByAgent.delete(input.agentId);
    const nowMs = input.nowMs ?? Date.now();
    if (state.inFlight || nowMs - state.completedAt < input.ttlMs) {
      return state;
    }
    return null;
  }

  function sweepExpiredPromptRoutes(input: SweepPromptRoutesInput): void {
    const nowMs = input.nowMs ?? Date.now();
    for (const [agentId, state] of recentPromptHookByAgent.entries()) {
      if (!state.inFlight && nowMs - state.completedAt >= input.ttlMs) {
        recentPromptHookByAgent.delete(agentId);
      }
    }
  }

  function sweepAgentExpiredPromptRoute(input: SweepAgentPromptRouteInput): void {
    const state = recentPromptHookByAgent.get(input.agentId);
    if (!state || state.inFlight) {
      return;
    }
    const nowMs = input.nowMs ?? Date.now();
    if (nowMs - state.completedAt >= input.ttlMs) {
      recentPromptHookByAgent.delete(input.agentId);
    }
  }

  function stageOrApplyActiveTurn(input: StageActiveTurnInput): HarnessAgentMetadata {
    const hasUnsettledActiveTurn =
      input.hasExplicitPrompt &&
      !input.hasExplicitTurnId &&
      input.ledger.activeTurn !== null &&
      input.ledger.activeTurn.turnId !== input.ledger.lastProcessedTurnId;
    if (hasUnsettledActiveTurn && input.nextFrozen.activeTurn) {
      pendingNextActiveTurnByAgent.set(input.agentId, input.nextFrozen.activeTurn);
      return ledgerToMetadata(input.ledger);
    }
    pendingNextActiveTurnByAgent.delete(input.agentId);
    return ledgerToMetadata(input.nextFrozen);
  }

  function rebindPendingTurnId(agentId: string, turnId: string): boolean {
    const pendingNext = pendingNextActiveTurnByAgent.get(agentId);
    if (!pendingNext) {
      return false;
    }
    pendingNextActiveTurnByAgent.set(agentId, {
      ...pendingNext,
      turnId,
    });
    return true;
  }

  function promotePendingActiveTurn(
    agentId: string,
    settledLedger: SessionStateLedger,
  ): SessionStateLedger {
    const promoted = pendingNextActiveTurnByAgent.get(agentId);
    if (!promoted) {
      return settledLedger;
    }
    pendingNextActiveTurnByAgent.delete(agentId);
    return { ...settledLedger, activeTurn: promoted };
  }

  function clearPromptRoute(agentId: string): void {
    recentPromptHookByAgent.delete(agentId);
  }

  function evictAgent(agentId: string): void {
    pendingNextActiveTurnByAgent.delete(agentId);
    lifecycleLockByAgent.delete(agentId);
    recentPromptHookByAgent.delete(agentId);
  }

  function clearAll(): void {
    pendingNextActiveTurnByAgent.clear();
    lifecycleLockByAgent.clear();
    recentPromptHookByAgent.clear();
  }

  return {
    withLock,
    beginPromptRoute,
    finishPromptRoute,
    abortPromptRoute,
    consumePromptRoute,
    sweepExpiredPromptRoutes,
    sweepAgentExpiredPromptRoute,
    stageOrApplyActiveTurn,
    rebindPendingTurnId,
    promotePendingActiveTurn,
    clearPromptRoute,
    evictAgent,
    clearAll,
  };
}
