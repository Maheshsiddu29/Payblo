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
