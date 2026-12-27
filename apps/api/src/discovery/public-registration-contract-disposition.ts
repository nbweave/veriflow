/**
 * Finalize only conclusions that a GET-only contract audit has already
 * established as permanent for the current candidate state. Transient browser
 * errors and optimistic-lock races must stay in the queue for a later wave.
 */
export interface PublicRegistrationContractAuditOutcome {
  reason: string | null;
  exactContractProved: boolean;
  persisted: number;
  transient: boolean;
  finalFailure: boolean;
}

export interface PublicRegistrationContractRetirement {
  candidateId: string;
  reason: string;
}

export interface PublicRegistrationContractDisposition {
  retirements: PublicRegistrationContractRetirement[];
  retryable: number;
  exactContracts: number;
}

export function planPublicRegistrationContractDisposition(
  outcomes: Record<string, PublicRegistrationContractAuditOutcome>
): PublicRegistrationContractDisposition {
  const retirements: PublicRegistrationContractRetirement[] = [];
  let retryable = 0;
  let exactContracts = 0;

  for (const [candidateId, outcome] of Object.entries(outcomes)) {
    if (!candidateId.trim()) continue;
    if (outcome.exactContractProved) {
      exactContracts += 1;
      continue;
    }
    if (outcome.finalFailure) {
      retirements.push({
        candidateId,
        reason: `Excluded from public-registration pool: exact GET-only contract audit found ${safeReason(outcome.reason)}.`
      });
    } else {
      retryable += 1;
    }
  }

  return { retirements, retryable, exactContracts };
}

function safeReason(value: string | null) {
  const normalized = value?.replace(/\s+/g, " ").trim().slice(0, 160);
  return normalized || "no executable public-registration contract";
}
