import { CommandError, run } from "../github/runtime.js";

export class InitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InitError";
	}
}

const missing = (error: unknown) =>
	error instanceof CommandError && error.code === "ENOENT";

export async function keychainHas(
	service: string,
	account: string,
): Promise<boolean> {
	try {
		await run("security", [
			"find-generic-password",
			"-s",
			service,
			"-a",
			account,
		]);
		return true;
	} catch (error) {
		if (error instanceof CommandError && error.code === "44") return false;
		throw new InitError(
			missing(error)
				? "the macOS Keychain is not available on this machine"
				: "the Keychain could not be searched",
		);
	}
}

export async function storeInKeychain(
	service: string,
	account: string,
	pem: string,
): Promise<void> {
	const hex = Buffer.from(pem, "utf8").toString("hex");
	try {
		await run(
			"security",
			["-i"],
			`add-generic-password -s ${service} -a ${account} -w ${hex}\n`,
		);
		const stored = await run("security", [
			"find-generic-password",
			"-s",
			service,
			"-a",
			account,
			"-w",
		]);
		if (stored.trim() !== hex) throw new InitError("mismatch");
	} catch {
		throw new InitError(
			`the private key could not be stored in the Keychain entry with service "${service}" and account "${account}"`,
		);
	}
}

export async function hasGh(): Promise<boolean> {
	try {
		await run("gh", ["--version"]);
		return true;
	} catch {
		return false;
	}
}

export interface SecretTarget {
	label: string;
	args: string[];
}

export function secretTargets(
	org: string,
	orgRepos: string[],
	repos: string[],
): SecretTarget[] {
	return [
		...(orgRepos.length === 0
			? []
			: [
					{
						label: `the organization ${org}, for the repositories ${orgRepos.join(", ")}`,
						args: [
							"--org",
							org,
							"--visibility",
							"selected",
							"--repos",
							orgRepos.join(","),
						],
					},
				]),
		...repos.map((repo) => ({
			label: `the repository ${org}/${repo}`,
			args: ["--repo", `${org}/${repo}`],
		})),
	];
}
