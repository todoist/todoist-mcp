# MCP Registry listing

[`server.json`](../server.json) describes the hosted Todoist server in the [Official MCP Registry](https://registry.modelcontextprotocol.io/). Keep the name `net.todoist/mcp` so clients and directories can find the listing. Clients discover OAuth at the server endpoint.

## Update the listing

Edit the metadata in `server.json` and leave the version to the release process. Each npm release sets the listing to the same version as `package.json`. [Publish to MCP Registry](../.github/workflows/publish-mcp-registry.yml) validates and publishes the manifest from the tagged commit.

## Publish from main or retry a release

To publish the current version before the next release, go to **Actions → Publish to MCP Registry → Run workflow** and select `main`. To retry a specific release, rerun the failed job in that release's workflow.

Check the [latest entry](https://registry.modelcontextprotocol.io/v0.1/servers/net.todoist%2Fmcp/versions/latest). Confirm the version, repository URL, and `streamable-http` endpoint at `https://ai.todoist.net/mcp`.

Published versions are immutable. A retry succeeds if the registry already has an identical active entry. If the metadata differs, publish the change with the next release.

## Rotate the signing key

Only the login step reads `MCP_PRIVATE_KEY`. Store it in the `mcp-registry` GitHub environment and restrict deployments to the `main` branch.

1. Follow the [DNS authentication guide](https://modelcontextprotocol.io/registry/authentication) to generate an ECDSA P-384 key. Save the PEM in the team's password manager.
2. Replace the `v=MCPv1` TXT value at `todoist.net` with the new public key. Preserve the other TXT values.
3. Once DNS propagates, test the login with the new key as shown below. Update the environment secret with the 96-character hexadecimal private key and run `mcp-publisher logout`.

## Publish from a local checkout

If GitHub Actions is unavailable, check out the release tag and install [`mcp-publisher`](https://modelcontextprotocol.io/registry/quickstart) v1.8.33 or later. With the signing key at `~/mcpregistrykey.pem`, run these commands from the repository root.

```sh
mcp-publisher validate server.json
MCP_PRIVATE_KEY="$(openssl ec -in ~/mcpregistrykey.pem -noout -text | sed -n '/priv:/,/pub:/p' | sed '1d;$d' | tr -d ' :\n')" \
  mcp-publisher login dns --algorithm ecdsap384 --domain todoist.net
```

After a successful login, publish the listing and sign out.

```sh
mcp-publisher publish --skip-existing server.json
mcp-publisher logout
```
