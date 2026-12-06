-- Payblo persistence for EX03.
--
-- The chain is the source of truth for order state. Tables here record the
-- customer intent, the durable job that must happen before any external
-- effect, and a projection of what has been observed on chain or at the
-- payout provider. Nothing in this schema authorizes a payment on its own.
--
-- Money is an integer. Settlement-asset amounts are native token units and
-- INR amounts are paise, both held in the uint256 domain so a value that is
-- valid on chain is also valid here. The driver returns NUMERIC as a string,
-- which is parsed into a bigint, so no amount passes through a float.
--
-- Raw recipient identifiers are never stored in cleartext. The commitment is
-- the on-chain binding; the ciphertext exists only so the payout worker can
-- reach the provider, and the salt is needed to reopen the commitment.

-- Unconstrained NUMERIC on purpose. NUMERIC(78, 0) would round the value to
-- zero decimal places before the CHECK ran, so 1.5 would be stored as 2
-- instead of being rejected, and it would also admit 78-digit values that are
-- larger than a uint256. Bare NUMERIC keeps the scale the caller supplied, so
-- scale(VALUE) = 0 can reject a fraction, and the upper bound is exact.
CREATE DOMAIN uint256 AS NUMERIC
  CHECK (
    VALUE >= 0
    AND VALUE <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
    AND scale(VALUE) = 0
  );

COMMENT ON DOMAIN uint256 IS
  'Non-negative integer that fits a Solidity uint256. A fraction is rejected, never rounded.';

-- 32-byte and 20-byte hex, stored lowercase to match parseBytes32 and
-- parseAddress in packages/shared.
CREATE DOMAIN bytes32_hex AS TEXT
  CHECK (VALUE ~ '^0x[0-9a-f]{64}$');

CREATE DOMAIN address_hex AS TEXT
  CHECK (VALUE ~ '^0x[0-9a-f]{40}$');

-- ---------------------------------------------------------------------------
-- intents
-- ---------------------------------------------------------------------------
-- One authenticated customer authorization. The unique owner/idempotency pair
-- is what makes POST /intents safe to retry: a replay returns the first row
-- instead of authorizing a second payout.

CREATE TABLE intents (
  intent_id            bytes32_hex PRIMARY KEY,
  owner_id             TEXT        NOT NULL,
  owner_address        address_hex NOT NULL,
  idempotency_key      TEXT        NOT NULL,
  -- Digest of the canonical request body. The same key with a different body
  -- is a conflict, not a replay.
  request_digest       bytes32_hex NOT NULL,
  -- Commitment over the normalized recipient, bound to intent_id rather than
  -- order_id. SettlementVault.createAndLockOrder derives the order id from a
  -- private nonce and returns it, so no order id exists when the customer has
  -- to supply this value. intent_id is one-to-one with the order, so the
  -- binding is still unique. See docs/PROTOCOL.md's recipient-commitment note.
  recipient_commitment bytes32_hex NOT NULL,
  -- AES-256-GCM over the normalized recipient identifier. Key lives in the
  -- environment, never in this table.
  recipient_ciphertext BYTEA       NOT NULL,
  recipient_iv         BYTEA       NOT NULL,
  recipient_tag        BYTEA       NOT NULL,
  -- Needed to reopen recipient_commitment. Non-zero by protocol rule.
  recipient_salt       bytes32_hex NOT NULL,
  settlement_asset     address_hex NOT NULL,
  max_debit_usdc       uint256     NOT NULL CHECK (max_debit_usdc > 0),
  max_fee_usdc         uint256     NOT NULL,
  min_inr_paise        uint256     NOT NULL CHECK (min_inr_paise > 0),
  risk_preference      TEXT        NOT NULL
    CHECK (risk_preference IN ('CONSERVATIVE', 'BALANCED', 'AGGRESSIVE')),
  deadline_seconds     uint256     NOT NULL CHECK (deadline_seconds > 0),
  state                TEXT        NOT NULL DEFAULT 'RECEIVED'
    CHECK (state IN ('RECEIVED', 'ORDER_OPEN', 'REJECTED')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT intents_owner_idempotency_key UNIQUE (owner_id, idempotency_key)
);

-- Daily spend is summed per owner over a UTC day boundary.
CREATE INDEX intents_owner_created_at ON intents (owner_id, created_at);

-- ---------------------------------------------------------------------------
-- orders
-- ---------------------------------------------------------------------------
-- A projection of vault state. Rows are written only from an observed chain
-- receipt, so this table never invents an order the vault does not hold.

CREATE TABLE orders (
  order_id          bytes32_hex PRIMARY KEY,
  intent_id         bytes32_hex NOT NULL REFERENCES intents (intent_id),
  owner_address     address_hex NOT NULL,
  state             TEXT        NOT NULL
    CHECK (state IN ('LOCKED', 'ASSIGNED', 'PAYING', 'RECONCILING',
                     'FINAL_FAILED', 'SETTLED', 'CANCELLED')),
  attempt           uint256     NOT NULL DEFAULT 0,
  settler_address   address_hex,
  provider_ref_hash bytes32_hex,
  provider_status   TEXT        NOT NULL DEFAULT 'NONE'
    CHECK (provider_status IN ('NONE', 'INITIATED', 'PENDING', 'UNKNOWN',
                               'SUCCESS', 'FINAL_FAILURE')),
  terminal_failure_verified BOOLEAN NOT NULL DEFAULT FALSE,
  chain_id          uint256     NOT NULL,
  vault_address     address_hex NOT NULL,
  -- When chain state was last read into this row. Staleness is visible to the
  -- API rather than hidden.
  observed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT orders_one_per_intent UNIQUE (intent_id)
);

-- ---------------------------------------------------------------------------
-- attempts
-- ---------------------------------------------------------------------------
-- One row per settlement attempt. The unique attempt number per order is the
-- database half of assertNextAttempt, and the unique provider reference stops
-- the same transfer id being reused for a second attempt.

CREATE TABLE attempts (
  order_id          bytes32_hex NOT NULL REFERENCES orders (order_id),
  attempt_number    uint256     NOT NULL CHECK (attempt_number > 0),
  settler_address   address_hex NOT NULL,
  provider_ref_hash bytes32_hex,
  provider_status   TEXT        NOT NULL DEFAULT 'NONE'
    CHECK (provider_status IN ('NONE', 'INITIATED', 'PENDING', 'UNKNOWN',
                               'SUCCESS', 'FINAL_FAILURE')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, attempt_number)
);

CREATE UNIQUE INDEX attempts_provider_ref_hash
  ON attempts (provider_ref_hash)
  WHERE provider_ref_hash IS NOT NULL;

-- ---------------------------------------------------------------------------
-- quotes
-- ---------------------------------------------------------------------------
-- Signed offers seen for an order. Stored for evidence; the signature is
-- re-verified against packages/shared before it is ever acted on. The digest
-- is unique so the same signed quote is not recorded twice.

CREATE TABLE quotes (
  quote_digest     bytes32_hex PRIMARY KEY,
  order_id         bytes32_hex NOT NULL REFERENCES orders (order_id),
  attempt_number   uint256     NOT NULL,
  settler_address  address_hex NOT NULL,
  principal_usdc   uint256     NOT NULL,
  fee_usdc         uint256     NOT NULL,
  amount_inr_paise uint256     NOT NULL,
  expiry_seconds   uint256     NOT NULL,
  nonce            uint256     NOT NULL,
  signature        TEXT        NOT NULL CHECK (signature ~ '^0x[0-9a-f]{130}$'),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT quotes_settler_nonce UNIQUE (settler_address, nonce)
);

CREATE INDEX quotes_order_attempt ON quotes (order_id, attempt_number);

-- ---------------------------------------------------------------------------
-- provider_events
-- ---------------------------------------------------------------------------
-- Payout provider callbacks and status reads. EX04 writes these. The unique
-- event id makes a duplicate or out-of-order webhook a no-op. Only a digest
-- of the payload is kept, so no raw recipient identifier is persisted.

CREATE TABLE provider_events (
  provider          TEXT        NOT NULL,
  provider_event_id TEXT        NOT NULL,
  provider_ref_hash bytes32_hex NOT NULL,
  provider_status   TEXT        NOT NULL
    CHECK (provider_status IN ('NONE', 'INITIATED', 'PENDING', 'UNKNOWN',
                               'SUCCESS', 'FINAL_FAILURE')),
  payload_digest    bytes32_hex NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_event_id)
);

CREATE INDEX provider_events_ref ON provider_events (provider_ref_hash);

-- ---------------------------------------------------------------------------
-- chain_receipts
-- ---------------------------------------------------------------------------
-- Observed chain effects. Unique on chain, transaction and log index so the
-- same log cannot be counted twice when the indexer re-reads a block.

CREATE TABLE chain_receipts (
  chain_id   uint256     NOT NULL,
  tx_hash    bytes32_hex NOT NULL,
  log_index  INTEGER     NOT NULL CHECK (log_index >= 0),
  order_id   bytes32_hex REFERENCES orders (order_id),
  kind       TEXT        NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, tx_hash, log_index)
);

CREATE INDEX chain_receipts_order ON chain_receipts (order_id);

-- ---------------------------------------------------------------------------
-- decisions
-- ---------------------------------------------------------------------------
-- Redacted decision receipts from the agent side. Unique receipt id so a
-- republished receipt does not duplicate. A decision never authorizes spend.

CREATE TABLE decisions (
  receipt_id        bytes32_hex PRIMARY KEY,
  order_id          bytes32_hex REFERENCES orders (order_id),
  attempt_number    uint256,
  selection_mode    TEXT        NOT NULL
    CHECK (selection_mode IN ('JEV_ASSISTED', 'DETERMINISTIC', 'ABSTAINED',
                              'FALLBACK')),
  input_state_hash  bytes32_hex NOT NULL,
  fresh_state_hash  bytes32_hex NOT NULL,
  selected_agent_id bytes32_hex,
  policy_version    TEXT        NOT NULL,
  model_latency_ms  uint256,
  execution_status  TEXT        NOT NULL DEFAULT 'NOT_EXECUTED'
    CHECK (execution_status IN ('NOT_EXECUTED', 'EXECUTED')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- jobs
-- ---------------------------------------------------------------------------
-- Durable work that must survive a restart.
--
-- The safety rule lives here. effect_started_at is set immediately before an
-- external effect is attempted. If a lease expires while that column is set,
-- the job may already have moved money, so it becomes NEEDS_RECONCILIATION
-- and is never handed back to a worker. A job whose effect never started is
-- safe to return to PENDING.
--
-- dedupe_key is the logical identity of the effect, so enqueueing the same
-- work twice cannot create two payouts.

CREATE TABLE jobs (
  job_id           BIGSERIAL   PRIMARY KEY,
  kind             TEXT        NOT NULL,
  dedupe_key       TEXT        NOT NULL UNIQUE,
  order_id         bytes32_hex REFERENCES orders (order_id),
  intent_id        bytes32_hex REFERENCES intents (intent_id),
  attempt_number   uint256,
  state            TEXT        NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING', 'CLAIMED', 'DONE', 'FAILED',
                     'NEEDS_RECONCILIATION')),
  attempts_made    INTEGER     NOT NULL DEFAULT 0 CHECK (attempts_made >= 0),
  max_attempts     INTEGER     NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  run_after        TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner      TEXT,
  lease_expires_at TIMESTAMPTZ,
  effect_started_at TIMESTAMPTZ,
  -- Redacted failure reason. Never a secret or a raw recipient identifier.
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A claimed job must hold a lease; an unclaimed job must not.
  CONSTRAINT jobs_lease_matches_state CHECK (
    (state = 'CLAIMED' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (state <> 'CLAIMED' AND lease_owner IS NULL AND lease_expires_at IS NULL)
  )
);

-- Claim scans only runnable rows.
CREATE INDEX jobs_runnable ON jobs (run_after, job_id) WHERE state = 'PENDING';
CREATE INDEX jobs_expiring_leases ON jobs (lease_expires_at) WHERE state = 'CLAIMED';

-- ---------------------------------------------------------------------------
-- outbox
-- ---------------------------------------------------------------------------
-- Messages to publish after an effect is confirmed, such as a redacted HCS
-- decision receipt. Publication retries on its own lane so a failed publish
-- never re-runs a payment.

CREATE TABLE outbox (
  outbox_id      BIGSERIAL   PRIMARY KEY,
  topic          TEXT        NOT NULL,
  receipt_id     bytes32_hex NOT NULL UNIQUE,
  payload        JSONB       NOT NULL,
  payload_digest bytes32_hex NOT NULL,
  state          TEXT        NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING', 'PUBLISHED', 'FAILED')),
  attempts_made  INTEGER     NOT NULL DEFAULT 0 CHECK (attempts_made >= 0),
  published_ref  TEXT,
  last_error     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX outbox_pending ON outbox (outbox_id) WHERE state = 'PENDING';
