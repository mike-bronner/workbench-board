import { parseArgs } from "node:util";
import {
	KeychainError,
	keychainEntry,
	keychainText,
	parseKey,
} from "../github/credentials.js";
import { keychainAccount, keychainService, login } from "../settings/schema.js";

const usage =
	"Usage: npx -y github:mike-bronner/workbench-board#<tag> check-key --owner <owner> --account <owner>/<name>";
const noSecret = "Set no Actions secret from it until check-key passes.";

const say = (line: string) => process.stdout.write(`${line}\n`);
const warn = (line: string) =>
	process.stderr.write(`workbench-board check-key: ${line}\n`);

function inputs(args: string[]): { owner?: string; account?: string } | null {
	try {
		const { values, positionals } = parseArgs({
			args,
			allowPositionals: true,
			strict: true,
			options: { owner: { type: "string" }, account: { type: "string" } },
		});
		return positionals.length === 0 ? values : null;
	} catch {
		return null;
	}
}

function refusal(args: string[]): string | { owner: string; account: string } {
	const given = inputs(args);
	if (given === null)
		return `check-key takes only --owner and --account. ${usage}`;
	const { owner, account } = given;
	if (owner === undefined || !login.safeParse(owner).success) {
		return `name the board owner's GitHub login with --owner. ${usage}`;
	}
	const own = owner.toLowerCase();
	if (account === undefined || !keychainAccount.test(account)) {
		return `name the account with --account, as ${own}/<name>, such as ${own}/build-app. ${usage}`;
	}
	const [prefix, name] = account.split("/");
	if (name === undefined) {
		return `the account ${account} is an older shared account that belongs to no owner, so check-key passes no key from it for ${owner}. The agent sets no Actions secret from it. When ${owner} has lost that secret, the person sets it in their own terminal, as the README's step 9 says.`;
	}
	if (prefix !== own) {
		return `the account ${account} belongs to the owner ${prefix}, not to ${owner}, and another owner's entry holds that owner's App key. Set no Actions secret from it. Use the account ${own}/${name}, as init stores it for ${owner}.`;
	}
	return { owner, account };
}

export async function checkKey(args: string[]): Promise<number> {
	const checked = refusal(args);
	if (typeof checked === "string") {
		warn(checked);
		return 1;
	}
	const entry = keychainEntry(keychainService, checked.account);
	let text: string;
	try {
		text = await keychainText(keychainService, checked.account);
	} catch (error) {
		const reason = error instanceof KeychainError ? error.reason : "unreadable";
		warn(
			{
				unavailable: `the macOS Keychain is not available on this machine, so ${entry} could not be checked. Run check-key on the Mac that holds the App's key. ${noSecret}`,
				missing: `${entry} does not exist. Create the App and its key with init, or run check-key on the Mac that holds the key. ${noSecret}`,
				unreadable: `${entry} could not be read, so its key could not be checked. Unlock the login Keychain, allow the access when macOS asks, then check it again. ${noSecret}`,
			}[reason],
		);
		return 1;
	}
	if (parseKey(text) === undefined) {
		warn(
			`${entry} does not hold exactly one RSA private key with nothing beside it. ${noSecret} Store only the App's private key in that entry, as init does, then check it again.`,
		);
		return 1;
	}
	say(
		`${entry} holds one App private key and nothing else. It can be set as an Actions secret of ${checked.owner}.`,
	);
	return 0;
}
