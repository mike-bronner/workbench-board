import { describe, expect, it, vi } from "vitest";
import { CommandError, isCI, run } from "../src/github/runtime.js";

describe("isCI", () => {
	it.each([
		[{ GITHUB_ACTIONS: "true" }, true],
		[{ CI: "true" }, true],
		[{ CI: "1" }, true],
		[{ CI: "TRUE" }, true],
		[{}, false],
		[{ CI: "" }, false],
		[{ CI: "false" }, false],
		[{ CI: "0" }, false],
		[{ GITHUB_ACTIONS: "false" }, false],
	])("reads %j as CI %s", (env: Record<string, string>, expected) => {
		vi.stubEnv("CI", undefined);
		vi.stubEnv("GITHUB_ACTIONS", undefined);
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

		expect(isCI()).toBe(expected);
	});
});

describe("the test sandbox", () => {
	it("cannot reach the real Keychain or gh", async () => {
		for (const name of ["security", "gh"]) {
			await expect(run(name, ["--version"])).rejects.toMatchObject({
				name: "CommandError",
				code: "ENOENT",
			});
		}
	});

	it("cannot reach the network", async () => {
		await expect(fetch("https://api.github.com/")).rejects.toThrow(
			"tests must not reach the network",
		);
	});

	it("feeds input to the command on standard input", async () => {
		expect(
			await run(
				process.execPath,
				["-e", "process.stdin.pipe(process.stdout)"],
				"fed on standard input",
			),
		).toBe("fed on standard input");
	});

	it("fails a command that exits without reading all of its input", async () => {
		await expect(
			run(process.execPath, ["-e", ""], "x".repeat(8_000_000)),
		).rejects.toMatchObject({ name: "CommandError", code: "input" });
	});

	it("fails a missing command given input without crashing", async () => {
		await expect(run("security", ["-i"], "input")).rejects.toMatchObject({
			name: "CommandError",
			code: "ENOENT",
		});
	});

	it("reports a failed command by its name and code only", async () => {
		const error = await run(process.execPath, [
			"-e",
			"process.stdout.write('ghp_secretoutput'); process.exit(3)",
		]).catch((thrown: unknown) => thrown);

		expect(error).toBeInstanceOf(CommandError);
		expect((error as CommandError).code).toBe("3");
		expect(JSON.stringify(error)).not.toContain("secretoutput");
		expect(String(error)).toBe(`CommandError: ${process.execPath} failed (3)`);
	});
});
