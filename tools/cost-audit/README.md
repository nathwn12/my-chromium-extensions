# cost-audit — what the extensions actually cost a page

Zero-dependency, network-free browser harness. It loads the unpacked
extensions into one throwaway profile and measures what each one does to a
page, instead of asserting that it does nothing.

```sh
node tools/cost-audit/run.mjs --json tools/cost-audit/last-report.json
node tools/cost-audit/run.mjs --assert          # exit 1 on any violation
node tools/cost-audit/run.mjs --silent-check    # prove every launch is muted
node tools/cost-audit/run.mjs --package slowed-reverb   # one extension only
node --test tools/cost-audit/test/              # unit tests, no browser
```

Exit codes: `0` clean, `1` an assertion failed (only with `--assert`), `2`
the harness could not run. Verdicts are `pass`, `fail` (a vacuous assertion
counts as a failure), or `limit` (the environment cannot reach the question).

Every launch is muted (`--mute-audio` in both headless and fallback headed
paths); `--silent-check` asserts both argv forms. Scenarios cover a control
host, enabled and excluded hosts, subdomain exclusion, restored and
never-configured records, a seen-but-off reservation, and coexistence of the
two audio engines on YouTube Music. Full scenario detail lives in
`lib/probe.mjs` and `lib/report.mjs`.
