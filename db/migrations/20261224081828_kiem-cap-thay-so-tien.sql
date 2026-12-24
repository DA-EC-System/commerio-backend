-- Migration kế bỏ `finance.ledger_entries.replaces_entry_id`: cặp thay phải đã nằm ở `ledger_replacements` (#231).
-- Còn dòng thiếu cặp thì dừng, không tự chép (spec chuẩn hoá CSDL mục 5.2).
DO $$
DECLARE missing bigint;
BEGIN
  SELECT count(*) INTO missing
  FROM finance.ledger_entries e
  WHERE e.replaces_entry_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM finance.ledger_replacements r
      WHERE r.actual_id = e.id AND r.estimate_id = e.replaces_entry_id
    );
  IF missing > 0 THEN
    RAISE EXCEPTION 'Còn % dòng ledger_entries.replaces_entry_id chưa có cặp trong ledger_replacements', missing;
  END IF;
END $$;
