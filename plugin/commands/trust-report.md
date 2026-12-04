---
description: Show Trust Gate's recent scoring decisions and check its hash chain
allowed-tools: Bash(node:*)
---
Run `node "${CLAUDE_PLUGIN_ROOT}/dist/trust-gate.mjs" --report $ARGUMENTS` and show the output to the user as is. Then, in one or two sentences, point out any entry that was sent back or let through with low scores, and whether the chain is intact.
