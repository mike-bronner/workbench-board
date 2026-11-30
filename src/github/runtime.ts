import { execFile } from "node:child_process";

export class CommandError extends Error {
	constructor(
		readonly command: string,
		readonly code: string,
	) {
		super(`${command} failed (${code})`);
		this.name = "CommandError";
	}
}

export function run(command: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			args,
			{ encoding: "utf8", timeout: 30_000, windowsHide: true },
			(error, stdout) => {
				if (error === null) resolve(stdout);
				else reject(new CommandError(command, String(error.code ?? "error")));
			},
		);
	});
}

export function isCI(): boolean {
	const ci = process.env.CI?.trim().toLowerCase();
	return (
		process.env.GITHUB_ACTIONS === "true" ||
		(ci !== undefined && !["", "0", "false"].includes(ci))
	);
}
