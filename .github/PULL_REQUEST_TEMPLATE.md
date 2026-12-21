<!-- Keep PRs small and single-purpose. Branch naming: feat/<slug>, fix/<slug>, chore/<slug>. -->

## What & why

<!-- One or two lines: what this changes and the reason. Link issues: "Closes #123, closes #124" (repeat the keyword per issue). -->

## Changes

-

## Checklist

- [ ] Tests pass (`npm test -- --no-coverage`) and lint is clean (`npm run lint`)
- [ ] Types check (`npx tsc --noEmit`) for component/action changes
- [ ] PR title follows Conventional Commits (`feat:`, `fix:`, …) — it becomes the CHANGELOG entry
- [ ] Schema change? migration committed (`prisma migrate dev`) + client regenerated
- [ ] **Migration?** safe to roll back: the previous app version still works against the new schema (additive / expand-then-contract), and the rollback path is noted below
- [ ] Role checks enforced at **both** page and action for any new mutation
- [ ] **Feature?** docs page added/updated in `website/src/content/docs/docs/` (what, who, config) — see the **Wiki check** job summary (docs coverage)
- [ ] **Feature or behaviour change?** README feature/stack summary still accurate (update it in this PR if the change makes a README claim stale)
- [ ] No secrets, member PII, or real credentials in the diff
- [ ] **Bugfix?** a failing-first regression test ships in this PR (guardrail ladder L3)
- [ ] **Class bitten twice?** promoted to a guardrail — `.semgrep/rules.yml` rule or CI gate (L4–5), not just a note

## Notes for reviewer

<!-- Anything to focus on, known gaps, or follow-ups filed as issues. -->
