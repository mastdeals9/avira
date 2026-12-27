# Avira ERP — Stabilization & Rectification Checklist

**Branch:** `fix/stabilization-rectification-20261227`  
**Base commit:** `e86241fd` (`origin/main`)  
**Scope:** Certified Finance V1.1.2 & Inventory V1 remain **frozen and untouched** (read-only audit only). `IMPORT_OUTBOX_ALLOW_SEND=false`.

## Progress Checklist

- [x] Synchronized with latest `origin/main` (`e86241fd`) and created dedicated stabilization branch
- [x] Read-only live production baseline verified (`dkrtsqienlhpouohmfki`):
  - All 5 import shipments (`SHP-26-EVEREST`, `SHP-26-LACTOSE`, `SHP-26-MIX`, `SHP-26-PARACETAMOL`, `SHP-26-UNIVERSAL`)
  - Document Bank integrity (`907` docs, `907` versions, `0` broken `current_version_id`, `0` broken requirement links, `100` shared SHA-256 groups across legacy multi-record uploads)
  - OCR queue by `extraction_method` (`26 openai_ocr_ai`, `13 pdf_stream_fallback (native_pdf)`, `5 pdf_stream_fallback (null)`, `9 queued_for_extraction`)
  - Historical Finance refs read-only: `EXP/26/430` (`settlement_amount = 8,837,837`, `bank_charges = 2,500`, `paid_amount = 8,840,337`), `JE2609-0023` (`15,273,502`, already audit-tagged), `JE2612-0062` (`275,547,063`), `tax_periods` (`0` filed rows missing timestamps)
- [x] **Category A Fix:** Canonical import document labels (`src/utils/importDocumentChecklist.ts`):
  - `formatShortDocLabel()` no longer collapses `COO`/`FORM E` → `Form A1` or `BL INSTRUCTIONS`/`DRAFT BL`/`FINAL BL`/`SEA WAYBILL` → `BL`.
  - Fixes `SHP-26-LACTOSE` (`COO`, `BL Instructions`, `Final BL`) and `SHP-26-PARACETAMOL` (`Form E`) across tracker, drawers, reconciliation, and partner portal.
- [x] Unit & regression tests for `formatShortDocLabel()` added to `tests/import-master-documentation-engine.test.mjs`
- [x] Production build peak RSS memory measured via `/usr/bin/time -l npm run build`
- [ ] **Category B / Deployment (Bolt):** Redeploy `import-gmail-sync-worker` & `import-partner-portal-api` from approved release and drain the 9 remaining `queued_for_extraction` OCR records one file at a time (smallest first)
- [ ] **Category B / Deployment (Bolt):** Publish frontend from approved release
- [ ] **Category C / Human Approval:** Pharmacist review of 16 `under_review` rows in `import_regulatory_rules` and 5 Mix `2025-12-31` Product Master docs
- [ ] **Category C / Owner Decision:** Confirm supplier follow-up for Paracetamol `FORM E`, Everest `FREE SALE CERTIFICATE`/`PHYTOSANITARY`, and Lactose `GMP`/`FREE SALE CERTIFICATE`/`FINAL BL`
- [ ] **Category D / Future:** Dedicated Kunal Pricing side-by-side comparison enhancements & cross-thread Gmail confirmation UI (keep CRM separated from transactional orders)
