-- ---------------------------------------------------------------------------
-- Claim fencing for jobs (EX03-01)
-- ---------------------------------------------------------------------------
-- A lease alone does not identify a claim. Before this, markEffectStarted,
-- completeJob and failJob matched on job_id and state = 'CLAIMED' only, so a
-- worker whose lease had expired and whose job had since been recovered and
-- re-claimed by another worker could still complete it, fail it, or be granted
-- permission to start an external effect. Each of those acts on a claim that
-- is no longer current, and the last one can mean a second payout.
--
-- claim_token is a fresh value per claim. Every call that acts on a claim must
-- present the token it was given, so a stale worker's writes match no row.
-- It exists exactly when the job is CLAIMED, which the extended constraint
-- enforces alongside the lease columns.
--
-- This migration requires a drained queue: no row may be CLAIMED when it
-- runs, whether or not its effect has started. A CLAIMED-but-not-started job
-- could not safely be guessed back to PENDING here, because a worker could be
-- about to call markEffectStarted at the exact moment of migration, a race
-- this statement cannot see; and an effect-started job must never be
-- auto-replayed, which rules out silently guessing it forward too. Requiring
-- zero CLAIMED rows avoids both: stop issuing new claims, let every
-- outstanding lease expire and be swept back to PENDING or
-- NEEDS_RECONCILIATION by the lease recovery already in place, and only then
-- run this migration. The check below fails loudly and before any schema
-- change if that has not happened, rather than letting the ADD CONSTRAINT at
-- the end fail with a bare constraint-violation message.
DO $$
DECLARE
  claimed_count INTEGER;
BEGIN
  SELECT count(*) INTO claimed_count FROM jobs WHERE state = 'CLAIMED';
  IF claimed_count > 0 THEN
    RAISE EXCEPTION
      'Migration 003_claim_fencing requires a drained queue: % job(s) are '
      'still CLAIMED. Stop all workers, wait for lease recovery to return or '
      'quarantine every claim, and re-run this migration once the jobs '
      'table has no CLAIMED row.', claimed_count;
  END IF;
END $$;

ALTER TABLE jobs ADD COLUMN claim_token UUID;

ALTER TABLE jobs DROP CONSTRAINT jobs_lease_matches_state;

-- A claimed job holds a lease and a claim token; an unclaimed job holds
-- neither. Keeping all three in one constraint means no state can exist where
-- a token outlives the claim it fenced.
ALTER TABLE jobs ADD CONSTRAINT jobs_lease_matches_state CHECK (
  (state = 'CLAIMED'
     AND lease_owner IS NOT NULL
     AND lease_expires_at IS NOT NULL
     AND claim_token IS NOT NULL)
  OR (state <> 'CLAIMED'
     AND lease_owner IS NULL
     AND lease_expires_at IS NULL
     AND claim_token IS NULL)
);

-- Lease recovery has to run while the queue is busy, not only at startup: a
-- job whose lease expired stays CLAIMED, and claimJob only ever selects
-- PENDING rows, so without recovery it is stranded for good. This partial
-- index keeps that sweep cheap enough to run on every worker pass.
CREATE INDEX jobs_expired_leases ON jobs (lease_expires_at) WHERE state = 'CLAIMED';
