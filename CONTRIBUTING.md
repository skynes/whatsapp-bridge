# Contributing

Write all documentation, API descriptions and examples in English.

Start with a small issue describing the missing behavior, not a real conversation.
Check that it is not a provider restriction or a permission denial. For security
reports use [SECURITY.md](SECURITY.md), never a public issue.

1. Fork the repository and use a branch in your fork. Review changes to dependencies and scripts before running code.
2. Use Linux, Node.js 22 and a fresh local filesystem. Run `npm ci --ignore-scripts`, `npm test` and `npm audit --omit=dev`.
3. Add a synthetic regression test, including a denied case for new capabilities. Update the README and any affected API contract.
4. Open a focused PR describing user impact, test results, permissions, network destinations and stored data. Review the diff for secrets first.

Humans and agents follow the same rules. Use only code you may contribute.
Never include account details, real chat links, QR codes, session state, production
logs or private host integrations. Do not auto-publish a user request or merge it.
