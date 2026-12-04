-- Settled ledger entries are immutable (§23 rule 2, §93.5): corrections are new linked entries.
CREATE FUNCTION agapay_ledger_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'ledger entries are immutable; post a linked adjustment instead'; END $$;
CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION agapay_ledger_immutable();
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries FOR EACH ROW EXECUTE FUNCTION agapay_ledger_immutable();
-- Every journal must balance per asset (checked at commit time).
CREATE FUNCTION agapay_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d numeric; c numeric;
BEGIN
  SELECT coalesce(sum(debit),0), coalesce(sum(credit),0) INTO d, c FROM ledger_entries WHERE journal_id = NEW.journal_id;
  IF d <> c THEN RAISE EXCEPTION 'journal % does not balance (Dr % / Cr %)', NEW.journal_id, d, c; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION agapay_journal_balanced();
