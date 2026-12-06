-- ---------------------------------------------------------------------------
-- chain_cursors
-- ---------------------------------------------------------------------------
-- How far the observer has read one vault's logs. Without this the observer
-- would rescan from the first block on every run, which gets slower forever
-- and would re-read logs the chain_receipts table then has to reject one at a
-- time.
--
-- The cursor is advanced only after every log in a range has been applied in
-- the same transaction, so a crash mid-range leaves the cursor behind rather
-- than ahead. Re-reading a log is harmless because chain_receipts makes
-- application idempotent; skipping one would lose an order.
--
-- last_scanned_block is the highest block whose logs are fully applied. It is
-- inclusive, so the next scan starts at last_scanned_block + 1.

CREATE TABLE chain_cursors (
  chain_id           uint256     NOT NULL,
  vault_address      address_hex NOT NULL,
  last_scanned_block uint256     NOT NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, vault_address)
);
