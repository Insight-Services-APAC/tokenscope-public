-- The code a finance system uses for a Business Unit, printed in the finance ledger download.
-- Free text set by an admin; NULL means not set. Not unique: finance may map several units to one code.
ALTER TABLE org_unit ADD COLUMN IF NOT EXISTS finance_code text;
