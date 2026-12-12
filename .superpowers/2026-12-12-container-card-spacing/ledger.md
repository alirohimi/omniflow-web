# Ledger — container-card-spacing (Approach A)
BASE: 6e414c4 (main)

Ruling: Tasks 2+3 land as one commit (e119d02) — both edit the InvestmentsView banner; splitting needs partial staging for no review value. — costs: slightly larger atomic diff in one commit.
Task 1: f19c788 committed. Task 2+3: e119d02 committed.

## Task 4 — visual spot-check (Playwright)
QA script: .superpowers/qa-final.mjs (kept alongside screenshots for the record).
Screenshots: .superpowers/2026-12-12-container-card-spacing/shots/1-dashboard.png … 6-mobile-settings.png

### Numerical gap results (fresh vault, no data)
- Dashboard flex cols: card-to-card gap = 20px, 20px ✅
- Settings left col (5 cards): 20,20,20,20 ✅
- Settings right col (3 cards): 20,20 ✅
- Mobile Settings: 20px within each column; 16px cross-column seam = .card padding shrinks to 16px at ≤480px (pre-existing, intentional) ✅
- Tools tab (.grid-2 > div > .card): container gap:16px; section-title margins are the pinned 28px/0px contract (expenses-layout.test.ts) — not card spacing ✅
- Add-tab (.grid-2 > .disclosure): left column taller (align-items:start); horizontal grid gap = 16px ✅
- FIRE empty state: single .card (no .fire-panel until portfolio exists); .fire-panel gap:16px structurally proven ✅

### Notes
- Local Supabase + dev server had to be restarted mid-run (both were down).
- The pre-existing store-extended test failure (localStorage.removeItem) is node-env, not CSS.
- .section-title margin: 28px 2px 12px is pinned by tests/expenses-layout.test.ts and is a section-overline contract, not card spacing — left untouched.
