-- Run once in Supabase SQL Editor (safe to re-run)

-- The CSV's own evidence for each purchase's SIP / lumpsum classification,
-- kept as exported by Coin: the raw `tag` and the raw `ordered_at` text
-- (e.g. "03:16 AM"). Null on rows imported before this, on manual entries,
-- on positions netted against sells, and (order_tag only) when Coin's tag
-- was blank.
alter table mf_holdings
  add column if not exists order_tag text,
  add column if not exists ordered_at text;

alter table mf_transactions
  add column if not exists order_tag text,
  add column if not exists ordered_at text;
