# December quotation feedback

Source: 2026-12-17 supplied Word feedback (16 items, 15 figures). Local branch off 5745abc (draft #54). Original Cursor checkout read-only. No production, push, sending, migration or deployment.

## Contract
1–7. Recheck transport per box vs per shipment, the three optional customs concepts, percentage mode, Mexico-only VAT, undo, and final stamp. Keep the November naming and snapshot rules.
8. Allow explicit reusable factory destinations in system settings and fast selection in DELIVERY without silently harvesting customer data. Keep the address string in each quote. Preserve historical drafts and free input.
9–11. Replace collapsed per-row translations with visible English and Spanish choices, search codes/concepts against configured fees, and distinguish USD yellow, MXN green and CNY red with readable text. Keep customer PDFs free of internal codes.
12. The optional insurance clause uses 0.4% of cargo value plus the preexisting VAT condition. No automatic fee or change to tax math.
13. Remove only the pictured fixed charges introduction. Keep section labels and individual remarks.
14. The highlighted MV cell is the unit. Use BL for the MV filing template without renaming it, keeping manual amounts and unrelated container-based fees.
15. Add explicit at-cost language to container cleaning and customs inspection while retaining the indicative ranges and keeping them out of fixed totals.
16. Show selected FCL equipment and quantities in exported single quotes even when transport prices are blank. Never infer types from generic fee units. Preserve long-term columns.
For catalog updates, limit changes to known standard defaults. Preserve intentional edits, explicit empty settings and existing quote snapshots.

## Verification
Use synthetic isolated JSON storage with external services disabled. Verify normalization stability, admin and quote round trips, browser interactions, real PDFs, and scoped plus full regression. Roll back local code by returning to the base branch. No external operations.

## Results on 2026-12-17
- All 39 suites passed in an isolated local copy, including the December destination, editor, terms and PDF checks.
- A browser run verified address selection and editing, code lookup, translation controls, currency subtotals and draft reopening with synthetic data.
- Inspected the exported two-page single quote and four-page long-term quote. Each stamped export has one stamp beside the final notes. A separate unpriced FCL sample shows 1 × 20GP and 2 × 40HQ.
- The address list is shared across users of the quotation settings. No customer addresses were imported. Production storage and deployment were outside this local run.

## Follow-up verification on 2026-12-17
The follow-up authorizes a feature branch push after verification. Keep main and draft #54 untouched.
- Added checks for uncoded fee lookup, missing translations, archived insurance selections, and CNY tax wording in English, Chinese and Spanish.
- An explicitly cleared currency stays empty in a draft. The editor prompts for it and the server rejects PDF export of an active priced fee with a missing currency. The operator can correct the row without losing its price.
- Repeated the 39 suites with these checks, exercised the browser flows, and inspected the two-page PDF with synthetic data. No production writes or deployment.
