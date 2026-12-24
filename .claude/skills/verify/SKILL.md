---
name: verify
description: Prove a change to the engine works, end to end. Use after changing anything in src/, tests/ or migrations, and before saying a task is done, committing a billing change or opening a PR.
---

# Verify the engine

```bash
.claude/skills/verify/verify.sh          # everything CI runs, then a live smoke test
.claude/skills/verify/verify.sh --quick  # skip the build and full suite; smoke test only
```

It needs Docker running. It creates a throwaway `railswitch_verify` database, uses Redis index 9 and port 3999, runs the mock Nomba client, and cleans up after itself. Your dev data is not touched. The engine log is printed if the smoke test fails.

The smoke test (`smoke.mjs`) starts the real server and follows one failed renewal to recovery: `retrying` → transfer account → `va_fallback` → signed Nomba webhook → `active`. It also checks that a bad key, another merchant's key, an unsigned or forged webhook and a replayed webhook change nothing.

## After it passes

1. If you changed behaviour the smoke test doesn't reach, exercise that path too: add a step to `smoke.mjs`, or a test in `tests/`.
2. For a bug fix, show the new test failing without the fix.
3. Report what ran and what didn't. "Tests pass" doesn't cover a path no test reaches.

## Watch out

- `.env` can hold real Nomba credentials. If you start the engine by hand for testing, set `NOMBA_CLIENT_ID=` so it uses the mock client.
- Never point this at a deployed database or the live Fly app.
