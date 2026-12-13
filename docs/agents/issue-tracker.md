# Issue tracker

Use GitHub Issues for issues and specs. Run `gh repo view --json nameWithOwner` before the first write and confirm the target is `dandenney/throughline`.

- Read tickets with `gh issue view <number> --json number,title,body,labels,comments`.
- List open tickets with `gh issue list --state open`. Filter by label as needed.
- Publish a spec or ticket as a GitHub issue. Pass multiline content to `gh issue create` with `--body-file`.
- Use GitHub sub-issues to link related work to its parent. Record blockers with GitHub issue dependencies.
- Apply the labels listed in [triage labels](triage-labels.md).

**PRs as a request surface: no.**

When using `wayfinder`, keep the map in an issue labeled `wayfinder:map` and its tickets in sub-issues labeled `wayfinder:<type>`.
