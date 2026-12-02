-- NULL is legacy/unknown. New reservations record 0 before any allocation.
ALTER TABLE isolated_reviewer_runs ADD COLUMN allocation_attempted INTEGER CHECK (allocation_attempted IN (0, 1));
ALTER TABLE isolated_reviewer_runs ADD COLUMN operation_diagnostic TEXT;
