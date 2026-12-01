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

export function run(
	command: string,
	args: string[],
	input?: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		let inputFailed = false;
		const child = execFile(
			command,
			args,
			{ encoding: "utf8", timeout: 30_000, windowsHide: true },
			(error, stdout) => {
				if (error !== null) {
					reject(new CommandError(command, String(error.code ?? "error")));
				} else if (inputFailed) {
					reject(new CommandError(command, "input"));
				} else {
					resolve(stdout);
				}
			},
		);
		if (input === undefined) return;
		const stdin = child.stdin;
		if (stdin === null) {
			inputFailed = true;
			return;
		}
		stdin.on("error", () => {
			inputFailed = true;
		});
		stdin.end(input);
	});
}

export function isCI(): boolean {
	const ci = process.env.CI?.trim().toLowerCase();
	return (
		process.env.GITHUB_ACTIONS === "true" ||
		(ci !== undefined && !["", "0", "false"].includes(ci))
	);
}
