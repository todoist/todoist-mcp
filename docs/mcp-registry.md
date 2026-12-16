# MCP Registry listing

[`server.json`](../server.json) describes the hosted Todoist server in the [Official MCP Registry](https://registry.modelcontextprotocol.io/). Keep the name `net.todoist/mcp` so clients and directories can find the listing. Clients discover OAuth at the server endpoint.

## Update the listing

Edit the metadata in `server.json` and leave the version to the release process. Each npm release publishes the listing as that release's version. [Publish to MCP Registry](../.github/workflows/publish-mcp-registry.yml) calls mcp-core's shared workflow, whose [guide](https://github.com/todoist/mcp-core/blob/main/docs/mcp-registry.md) covers how a listing is published, rotating the signing key and publishing from a local checkout.

## Publish by hand

Use **Actions → Publish to MCP Registry → Run workflow** from `main` with a release tag, such as `v24.2.4`, for the first publication or to recover from a failed or skipped registry job.

If **Release** also failed, avoid **Re-run failed jobs**. GitHub reruns **Release** at the original push commit, finds no new tag and skips the registry job.

Check the [latest entry](https://registry.modelcontextprotocol.io/v0.1/servers/net.todoist%2Fmcp/versions/latest). Confirm the version, repository URL, and `streamable-http` endpoint at `https://ai.todoist.net/mcp`.

## Signing key

The `mcp-registry` environment holds `MCP_PRIVATE_KEY`, the key for `todoist.net`, and deploys only from `main`. Every repository that publishes a `net.todoist` listing uses the same key, so a rotation updates each of their `mcp-registry` environments.
