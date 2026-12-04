<!--
Write this for a teammate who has never worked on this part of Todoist MCP.
Explain it the way you would if they sat next to you: plain words, short
sentences, and any project term explained the first time you use it.

The diff already shows how the code changed, so don't repeat it. In TL;DR, Why
and What changes, don't name internal files, functions, types or modules.
Explain why the PR exists and what changes in behavior: what the tools, their
parameters and their results do for the models and clients that call them. Tool
and parameter names are what callers see, so name them when they help. A
refactor may name the symbol it moves or renames when that is the point of the
PR.

This repository is public. Don't link internal threads, documents or private
repositories, and don't paste real user data or tokens.

If the description doesn't fit on one screen, cut it or link to the issue. Omit
sections that don't apply, with their headings and placeholders. Remove all
instructional HTML comments from the final PR description.

The PR title becomes the squash commit and sets the release: `feat:` is a minor,
`fix:` and `perf:` a patch, and `!` (as in `feat!:`) a major. Other types don't
release.
-->

## ⚡ TL;DR

<!-- One or two sentences a reviewer can read in a few seconds. Don't repeat them in Why. -->

## 🤔 Why

<!--
What problem does this solve, or which feature is it part of? What happens today
without it? Ground it in the issue, the request or a measurement; don't invent a
problem. If a number helps, show it, and say how you measured it.
-->

## 🛠 What changes

<!--
Describe what changes in behavior, not in the code. A before/after example of a
tool call and its result often says more than paragraphs. For a change to a
flow, use a before/after Mermaid diagram.

If callers must change anything, such as a tool, a parameter or a result field,
say what they change and mark the title with `!`.

Add only if relevant, one sentence each: a trade-off, a known gap, and why the
tools' fixed token cost went up, if it did.

If the PR is part of a stack, describe only what it adds on top of the PR below it.
-->

## 🔗 Reference

<!-- GitHub issues (Closes #...) and related PRs. -->

## 🧪 Test plan

<!--
Steps a reviewer can run, with checkboxes for what to check. Call the changed
tool on a test account with `npm run tool -- <tool-name> '<json-args>'`, or
through the MCP inspector (`npm start`). Don't list `npm run verify` or other
checks CI runs.

End with a "Not verified:" line for anything you couldn't check, such as a real
MCP client or the real Todoist API. If manual testing doesn't apply, replace the
steps with a brief reason, e.g. "Not applicable: this PR only changes tests;
green CI is enough."

Example:
1. Run `npm run tool -- find-tasks '{"searchText":"milk"}'`.
    - [ ] The result includes the new field.
    - [ ] Calls without the new parameter behave as before.
-->

## ✅ Checklist

<!-- Tick what applies; remove the rest. -->

- [ ] Added tests for bugs and new features.
- [ ] Updated the README and tool descriptions where callers see a change.
- [ ] Registered any new tool in every place AGENTS.md lists.
