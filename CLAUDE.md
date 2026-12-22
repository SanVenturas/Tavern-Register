# Tavern-Register

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for SanVenturas/Tavern-Register, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Implementing a ticket or spec

Build with the `tdd` skill, commit, then run the `code-review` skill from `mattpocock-skills` before opening the PR. It reviews against `CODING_STANDARDS.md`.
