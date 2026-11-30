# workbench-board

workbench-board is a Model Context Protocol (MCP) server that lets dev-team agents work a GitHub Projects board. It runs on your own machine over stdio, so there is no hosted server to deploy.

This release is the scaffold. The server answers the MCP handshake and lists no tools yet.

## Run the server locally

You need Node.js 22 or later.

Add the server to an MCP client, such as Claude Code:

```sh
claude mcp add workbench-board -- npx -y workbench-board
```

Or start it by hand. It reads MCP messages on stdin and writes them on stdout:

```sh
npx -y workbench-board
```

To run it from a clone of this repository instead:

```sh
npm ci
npm run build
node dist/cli.js
```

## Develop

```sh
npm ci
npm run typecheck
npm run lint
npm test
```

`npm test` builds the server first, then starts the built CLI and talks to it over stdio.

## License

MIT. See [LICENSE](LICENSE).
