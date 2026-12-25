## What & why

<!-- What does this change and why. Link any issue. -->

## Checklist

- [ ] Focused change, branched off `main`
- [ ] Tests added/updated; `npm run test:unit` (+ integration if relevant) pass
- [ ] `npm run typecheck` and `npm run lint` pass
- [ ] Docs updated if behaviour/config/deploy changed
- [ ] Maintainers: screen or user-facing API changed → the rows of `docs/design/FEATURE-MAP.md` it touches are named here and kept current; after the deploy, a comment gives each row pass, fail or not checked, with a link to the screenshots
- [ ] A database change that removes or renames something → say here that the release before it can't be gone back to
- [ ] Plugin code changed → plugin versions bumped (CI enforces)
- [ ] §A (usage) and §B (billing) stay separate — no conflation
