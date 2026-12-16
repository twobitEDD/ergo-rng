// Ported from twobitEDD/ergo-vrf-oracle (ergo-vrf-oracle-standalone/src/oracle.ts).
// Adaptation for co2t-ts: rounds are keyed by roundId so concurrent draw requests
// each get their own round instead of a single global active round.
import { createHash } from "node:crypto";

export interface OperatorProfile {
  id: string;
  rewardAddress: string;
  stakeAmount: bigint;
  reputationScore?: number;
  isWhitelisted?: boolean;
}

export interface EntropyContribution {
  operatorId: string;
  entropyHex: string;
  submittedAtEpochMs: number;
}

export interface FinalizedRound {
  roundId: string;
  entropyDomainTag: string;
  finalSeedHex: string;
  validOperatorIds: string[];
  contributions: EntropyContribution[];
  finalizedAtEpochMs: number;
}

export interface RoundConfig {
  roundId: string;
  entropyDomainTag: string;
  maxSubmissions: number;
}

interface RoundState {
  config: RoundConfig;
  submissions: Map<string, EntropyContribution>;
  startedAtEpochMs: number;
}

function assertHex32(entropyHex: string): void {
  if (!/^[0-9a-fA-F]{64}$/.test(entropyHex)) {
    throw new Error("entropyHex must be a 32-byte hex string");
  }
}

/**
 * Deterministic seed mixing, identical to the ergo-vrf-oracle finalization scheme:
 * sha256(domainTag || roundId || (operatorId || entropyHex) sorted by operatorId).
 * Anyone holding the contributions can recompute and verify the final seed.
 */
export function mixFinalSeedHex(
  entropyDomainTag: string,
  roundId: string,
  contributions: Array<{ operatorId: string; entropyHex: string }>
): string {
  const ordered = [...contributions].sort((a, b) => a.operatorId.localeCompare(b.operatorId));
  const hash = createHash("sha256");
  hash.update(entropyDomainTag);
  hash.update(roundId);
  for (const item of ordered) {
    hash.update(item.operatorId);
    hash.update(item.entropyHex.toLowerCase());
  }
  return hash.digest("hex");
}

export class OracleCoordinator {
  private operators = new Map<string, OperatorProfile>();
  private rounds = new Map<string, RoundState>();

  registerOperator(profile: OperatorProfile): OperatorProfile {
    if (this.operators.has(profile.id)) {
      throw new Error(`operator already exists: ${profile.id}`);
    }
    this.operators.set(profile.id, profile);
    return profile;
  }

  ensureOperator(profile: OperatorProfile): OperatorProfile {
    const existing = this.operators.get(profile.id);
    if (existing) {
      return existing;
    }
    return this.registerOperator(profile);
  }

  listOperators(): OperatorProfile[] {
    return [...this.operators.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  startRound(config: RoundConfig): void {
    if (this.rounds.has(config.roundId)) {
      throw new Error(`round already exists: ${config.roundId}`);
    }
    if (config.maxSubmissions <= 0) {
      throw new Error("maxSubmissions must be positive");
    }
    this.rounds.set(config.roundId, {
      config,
      submissions: new Map(),
      startedAtEpochMs: Date.now()
    });
  }

  submitEntropy(roundId: string, operatorId: string, entropyHex: string): EntropyContribution {
    const round = this.rounds.get(roundId);
    if (!round) {
      throw new Error(`unknown round: ${roundId}`);
    }
    const operator = this.operators.get(operatorId);
    if (!operator) {
      throw new Error(`unknown operator: ${operatorId}`);
    }
    if (round.submissions.has(operatorId)) {
      throw new Error(`operator already submitted this round: ${operatorId}`);
    }
    if (round.submissions.size >= round.config.maxSubmissions) {
      throw new Error("round submission limit reached");
    }
    assertHex32(entropyHex);
    const contribution: EntropyContribution = {
      operatorId,
      entropyHex: entropyHex.toLowerCase(),
      submittedAtEpochMs: Date.now()
    };
    round.submissions.set(operatorId, contribution);
    return contribution;
  }

  finalizeRound(roundId: string): FinalizedRound {
    const round = this.rounds.get(roundId);
    if (!round) {
      throw new Error(`unknown round: ${roundId}`);
    }
    if (round.submissions.size === 0) {
      throw new Error("cannot finalize empty round");
    }
    const ordered = [...round.submissions.values()].sort((a, b) =>
      a.operatorId.localeCompare(b.operatorId)
    );
    const finalSeedHex = mixFinalSeedHex(
      round.config.entropyDomainTag,
      round.config.roundId,
      ordered
    );
    this.rounds.delete(roundId);
    return {
      roundId: round.config.roundId,
      entropyDomainTag: round.config.entropyDomainTag,
      finalSeedHex,
      validOperatorIds: ordered.map((it) => it.operatorId),
      contributions: ordered,
      finalizedAtEpochMs: Date.now()
    };
  }
}
