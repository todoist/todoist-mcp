<!--
Write this for a teammate who has never worked on this part of Todoist MCP.
Explain it the way you would if they sat next to you: plain words, short
sentences, and any project term explained the first time you use it.

The diff already shows how the code changed, so don't repeat it. In TL;DR, Why
and What changes, don't name files, functions, schemas or modules. Explain why
the PR exists and what changes in behavior: what the tools, their parameters and
their results do for the models and clients that call them. Tool and parameter
names are what callers see, so name them when they help. A refactor may name the
symbol it moves or renames when that is the point of the PR.

If the description doesn't fit on one screen, cut it or link to the issue.
Omit sections that don't apply, with their headings and placeholders.
Remove all instructional HTML comments from the final PR description.
-->

# Pull Request

Closes #...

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
Describe what changes in behavior, not in the code. For a change to a flow, a
before/after example or a Mermaid diagram often says more than paragraphs.

Add only if relevant, one sentence each: a trade-off, a known gap, and any detail
reviewers should keep in mind.

If the PR is part of a stack, describe only what it adds on top of the PR below it.
-->

## PR Checklist

Feel free to leave unchecked or remove the lines that are not applicable.

- [ ] Added tests for bugs / new features
- [ ] Updated docs (README, etc.)
- [ ] New tools added to `getMcpServer` AND exported in `src/index.ts`.

<!--
_Note:_ versioning is handled by [semantic-release](https://github.com/semantic-release/semantic-release), based on the PR title.
-->
