#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { init } from "./init/command.js";
import { createServer } from "./server.js";

if (process.argv[2] === "init") {
	process.exitCode = await init(process.argv.slice(3));
} else {
	serveStdio(createServer);
}
