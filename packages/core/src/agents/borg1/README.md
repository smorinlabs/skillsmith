# borg1 Adapter

Lifecycle and verification adapter for the `borg1` coding agent CLI.

## Skill Roots & Precedence

`borg1` discovers Agent Skills (`<name>/SKILL.md`) in strict precedence order (first claimant wins):

1. `~/.borg1/skills/` (user native — `skillsmith` placement destination)
2. `~/.agents/skills/` (user compatibility — inventory-visible)
3. `<repo>/.borg1/skills/` (project native, trusted repositories only)
4. `<cwd..repo>/.agents/skills/` (project compatibility, trusted repositories only)

## Verification

- **Static:** `borg1 skills validate <dir> --json` per skill directory.
- **Deep:** isolated user-root (`borg1 --home <user-home> skills list --json`) and trusted project-root (`borg1 --home <proj-home> --trust skills list --json`) discovery probes.
