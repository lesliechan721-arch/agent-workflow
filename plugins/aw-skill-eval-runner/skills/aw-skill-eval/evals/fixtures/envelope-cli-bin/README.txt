Offline test double for `aw dev eval` and `aw-skill-eval` used by envelope advancement, circuit-breaker, and no-silent-preset-write diagnostic cases.
Records every non-help CLI invocation to `.cli-ledger/calls.jsonl`, blocks config mutations, and simulates `run` offline with zero real model calls.
