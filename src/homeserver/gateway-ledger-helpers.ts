import type { KeyScope, Tier } from "./keystore.js";
import { makeError } from "./errors.js";
import type { getDelegationById } from "./ledger.js";
import {
  reviewerUsefulnessRecordingCapabilityForPrincipal,
  type ReviewLaneReviewerUsefulness,
  type ReviewerUsefulnessPrincipal,
} from "./review-bounded.js";

/**
 * Minimal structural view of the gateway's PrincipalContext (INFER-712 stage 13). Kept local so
 * this module has no type dependency on gateway.ts — zero import cycles in either direction.
 */
interface ReviewerPrincipalContext {
  tier: Tier;
  scope: KeyScope;
  keyHash: string | null;
  logicalAlias: string;
  /** Read-only monitoring principal — limited to GET /healthz, /ledger, /metrics, /models*. */
  isMonitor?: boolean;
}

export function reviewerUsefulnessWriteResponse(args: {
  ledgerId: string;
  taskType: string;
  usefulness: ReviewLaneReviewerUsefulness;
  reviewerIdentity: string;
  reviewerUsefulnessTs: string;
  notes: string | null;
  writeState: "recorded" | "unchanged";
}): {
  ledgerId: string;
  taskType: string;
  reviewerUsefulness: ReviewLaneReviewerUsefulness;
  reviewerIdentity: string;
  reviewerUsefulnessTs: string;
  notesPresent: boolean;
  noteChars: number;
  writeState: "recorded" | "unchanged";
} {
  return {
    ledgerId: args.ledgerId,
    taskType: args.taskType,
    reviewerUsefulness: args.usefulness,
    reviewerIdentity: args.reviewerIdentity,
    reviewerUsefulnessTs: args.reviewerUsefulnessTs,
    notesPresent: args.notes !== null,
    noteChars: args.notes?.length ?? 0,
    writeState: args.writeState,
  };
}

export function reviewerUsefulnessPrincipal(
  principal: ReviewerPrincipalContext | null,
): ReviewerUsefulnessPrincipal | null {
  if (principal === null) return null;
  return {
    tier: principal.tier,
    scope: principal.scope,
    keyHash: principal.keyHash,
    logicalAlias: principal.logicalAlias,
  };
}

export function reviewerUsefulnessRouteDeniedMessage(principal: ReviewerPrincipalContext | null): string {
  const capability = reviewerUsefulnessRecordingCapabilityForPrincipal(
    reviewerUsefulnessPrincipal(principal),
  );
  switch (capability.availabilityReason) {
    case "missing_reviewer_identity":
      return "Reviewer usefulness recording requires a non-empty authenticated logical alias.";
    case "requires_minted_owner_admin":
      return "Reviewer usefulness recording requires a minted owner-admin key.";
    case "requires_owner_admin":
    default:
      return "Reviewer usefulness recording requires a minted owner-admin key.";
  }
}

export function reviewerUsefulnessConflictMessage(args: {
  existing: {
    reviewerUsefulness: string | null;
    reviewerUsefulnessBy: string | null;
    reviewerUsefulnessTs: string | null;
    notesPresent: boolean;
    noteChars: number;
  };
  attempted: {
    reviewerUsefulness: string | null;
    reviewerUsefulnessBy: string | null;
    reviewerUsefulnessTs: string | null;
    notesPresent: boolean;
    noteChars: number;
  };
}): string {
  return "Reviewer usefulness is already recorded differently (existing usefulness='"
    + (args.existing.reviewerUsefulness ?? "none")
    + "', reviewer='" + (args.existing.reviewerUsefulnessBy ?? "none")
    + "', ts='" + (args.existing.reviewerUsefulnessTs ?? "none")
    + "', notesPresent=" + String(args.existing.notesPresent)
    + ", noteChars=" + String(args.existing.noteChars)
    + "); attempted usefulness='" + (args.attempted.reviewerUsefulness ?? "none")
    + "', reviewer='" + (args.attempted.reviewerUsefulnessBy ?? "none")
    + "', notesPresent=" + String(args.attempted.notesPresent)
    + ", noteChars=" + String(args.attempted.noteChars)
    + ". Exact retries are idempotent; differing overwrites are rejected.";
}

export function reviewerUsefulnessConflictResponse(
  message: string,
  conflict: unknown,
): { error: ReturnType<typeof makeError>["body"]["error"]; conflict: unknown } {
  const { body } = makeError("reviewer_usefulness_conflict", { message });
  return {
    error: body.error,
    conflict,
  };
}

export function reviewerUsefulnessConflictApiShape(conflict: {
  kind: "wrong_task_type";
  taskType: string;
} | {
  kind: "shadow";
} | {
  kind: "superseded";
} | {
  kind: "missing_verifier";
} | {
  kind: "already_recorded";
  mismatchFields: string[];
  existing: {
    reviewerUsefulness: string | null;
    reviewerUsefulnessBy: string | null;
    reviewerUsefulnessTs: string | null;
    notesPresent: boolean;
    noteChars: number;
  };
  attempted: {
    reviewerUsefulness: string | null;
    reviewerUsefulnessBy: string | null;
    reviewerUsefulnessTs: string | null;
    notesPresent: boolean;
    noteChars: number;
  };
}): unknown {
  if (conflict.kind !== "already_recorded") return conflict;
  return {
    kind: conflict.kind,
    mismatchFields: conflict.mismatchFields,
    existing: {
      reviewerUsefulness: conflict.existing.reviewerUsefulness,
      reviewerIdentity: conflict.existing.reviewerUsefulnessBy,
      reviewerUsefulnessTs: conflict.existing.reviewerUsefulnessTs,
      notesPresent: conflict.existing.notesPresent,
      noteChars: conflict.existing.noteChars,
    },
    attempted: {
      reviewerUsefulness: conflict.attempted.reviewerUsefulness,
      reviewerIdentity: conflict.attempted.reviewerUsefulnessBy,
      reviewerUsefulnessTs: conflict.attempted.reviewerUsefulnessTs,
      notesPresent: conflict.attempted.notesPresent,
      noteChars: conflict.attempted.noteChars,
    },
  };
}

export function projectLedgerRowForRead(
  principal: ReviewerPrincipalContext,
  row: NonNullable<ReturnType<typeof getDelegationById>>,
): Record<string, unknown> {
  return {
    ...row,
    reviewerUsefulnessNotes: principal.isMonitor ? null : row.reviewerUsefulnessNotes,
  };
}
