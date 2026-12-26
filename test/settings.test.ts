import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type Document, parseDocument } from "yaml";
import {
	type GitHubFileReader,
	loadSettingsFromGitHub,
	parseSettings,
	SettingsError,
} from "../src/settings/load.js";

const fixture = fileURLToPath(
	new URL("fixtures/settings.yml", import.meta.url),
);
const valid = readFileSync(fixture, "utf8");

function edited(change: (doc: Document) => void): string {
	const doc = parseDocument(valid);
	change(doc);
	return doc.toString();
}

function errorOf(text: string): SettingsError {
	try {
		parseSettings(text);
	} catch (error) {
		expect(error).toBeInstanceOf(SettingsError);
		return error as SettingsError;
	}
	throw new Error("the settings were accepted");
}

function problemsOf(text: string): string[] {
	return errorOf(text).problems;
}

const tokenBody = "Zq9Xw7Vt5R".repeat(4);
const githubToken = `ghp_${tokenBody}`;
const fineGrainedToken = `github_pat_11${"ZqXw9Vt5R7".repeat(3)}`;
const pemHeader = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
const keyData = "MIIEowIBAAKCAQEAzq9Xw7Vt5RzQ8w";
const jwt = "eyJhbGciOiJSUzI1.eyJpYXQiOjE3MDA.c2lnbmF0dXJlZGF0YQ";
const hexToken = "0123456789abcdef0123456789abcdef01234567";

function expectRefused(text: string, kind: string, ...hidden: string[]) {
	const error = errorOf(text);

	expect(error.problems).toContainEqual(
		expect.stringContaining(`: holds what looks like ${kind}. `),
	);
	for (const problem of error.problems) {
		expect(problem).toMatch(
			/: holds what looks like [A-Za-z0-9 -]+\. Remove it/,
		);
	}
	for (const value of hidden) {
		expect(error.message).not.toContain(value);
		expect(JSON.stringify(error)).not.toContain(value);
	}
	return error;
}

function withColumn(column: string): string {
	return edited((doc) => {
		doc.setIn(["boards", 0, "statuses", "done"], column);
	});
}

describe("parseSettings with a valid file", () => {
	it("loads two boards in different orgs with their own column names", () => {
		const settings = parseSettings(valid);

		expect(settings.boards).toEqual([
			{
				owner: "acme",
				ownerType: "organization",
				project: 4,
				repos: ["acme/api", "acme/web"],
				statuses: {
					triage: "Inbox",
					backlog: "Backlog",
					development: "In progress",
					review: "In review",
					done: "Done",
				},
			},
			{
				owner: "globex",
				ownerType: "organization",
				project: 12,
				repos: ["globex/portal"],
				statuses: {
					triage: "New",
					backlog: "Ready",
					development: "Doing",
					review: "Code review",
					done: "Shipped",
				},
			},
		]);
		expect(settings.flare).toEqual({ "Acme API": "acme/api" });
	});

	it("fills the default claim field names", () => {
		expect(parseSettings(valid).claims).toEqual({
			byField: "Claimed by",
			atField: "Claimed at",
			staleAfterMinutes: 240,
		});
	});

	it("keeps claim field names the file sets", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(["claims", "byField"], "Owner");
				doc.setIn(["claims", "atField"], "Owned since");
			}),
		);

		expect(settings.claims.byField).toBe("Owner");
		expect(settings.claims.atField).toBe("Owned since");
	});

	it("defaults the Flare map to empty", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.deleteIn(["flare"]);
			}),
		);

		expect(settings.flare).toEqual({});
	});

	it("fits three Apps, one per role, each with a token fallback", () => {
		const settings = parseSettings(valid);

		expect(settings.identities["triage-app"]).toEqual({
			mode: "app",
			appId: 1001,
			privateKey: {
				keychain: { service: "workbench-board", account: "triage-app" },
				env: "TRIAGE_APP_KEY",
			},
		});
		expect(settings.identities["review-token"]).toEqual({
			mode: "token",
			env: "REVIEW_TOKEN",
			login: "jdoe-review",
		});
		expect(settings.roles.holmes).toEqual({
			kind: "review",
			identity: "review-app",
			fallback: "review-token",
			transitions: [
				{ from: "review", to: "done" },
				{ from: "review", to: "development" },
			],
		});
	});

	it("takes org boards on Apps beside a user-owned board when every App role has a token fallback", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.addIn(["boards"], {
					owner: "jdoe",
					ownerType: "user",
					project: 3,
					repos: ["jdoe/notes"],
					statuses: {
						triage: "Inbox",
						backlog: "Todo",
						development: "Doing",
						review: "Review",
						done: "Done",
					},
				});
			}),
		);

		expect(settings.boards.map((board) => board.ownerType)).toEqual([
			"organization",
			"organization",
			"user",
		]);
		expect(settings.roles.watson).toMatchObject({
			identity: "build-app",
			fallback: "build-token",
		});
	});

	it("lets roles without a fallback use Apps when no board is user-owned", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.deleteIn(["roles", "watson", "fallback"]);
			}),
		);

		expect(settings.roles.watson?.fallback).toBeUndefined();
	});

	it("takes a role's lane of mapped states and leaves it out when the file does", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(["roles", "watson", "lane"], ["backlog", "development"]);
			}),
		);

		expect(settings.roles.watson?.lane).toEqual(["backlog", "development"]);
		expect(settings.roles.holmes).not.toHaveProperty("lane");
	});

	it("takes a board's fields map and leaves it out when the file does", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(["boards", 0, "fields"], {
					priority: "WSJF",
					business_value: "Business Value",
					time_criticality: "Time Sensitive",
					risk_reduction: "Risk Reduction",
					job_size: "Size",
				});
			}),
		);

		expect(settings.boards[0]?.fields).toEqual({
			priority: "WSJF",
			business_value: "Business Value",
			time_criticality: "Time Sensitive",
			risk_reduction: "Risk Reduction",
			job_size: "Size",
		});
		expect(settings.boards[1]).not.toHaveProperty("fields");
	});

	it("takes a fields map that leaves the priority out", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(["boards", 0, "fields"], { job_size: "Size" });
			}),
		);

		expect(settings.boards[0]?.fields).toEqual({ job_size: "Size" });
	});

	it("makes the token login optional", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.deleteIn(["identities", "build-token", "login"]);
			}),
		);

		expect(settings.identities["build-token"]).toEqual({
			mode: "token",
			env: "BUILD_TOKEN",
		});
	});

	it("lets two roles share one identity", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.deleteIn(["identities", "triage-app"]);
				doc.setIn(["roles", "lestrade", "identity"], "build-app");
			}),
		);

		expect(settings.roles.lestrade?.identity).toBe("build-app");
		expect(settings.roles.watson?.identity).toBe("build-app");
	});

	it("takes a user-owned board when every role uses a token identity", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(
					["boards"],
					[
						{
							owner: "jdoe",
							ownerType: "user",
							project: 3,
							repos: ["jdoe/notes"],
							statuses: { backlog: "Todo", done: "Done" },
						},
					],
				);
				doc.setIn(["identities"], {
					builder: { mode: "token", env: "GH_TOKEN" },
					reviewer: { mode: "token", env: "REVIEW_TOKEN" },
				});
				doc.setIn(["roles"], {
					watson: {
						kind: "build",
						identity: "builder",
						transitions: [{ from: "backlog", to: "done" }],
					},
					holmes: { kind: "review", identity: "reviewer", transitions: [] },
				});
				doc.setIn(["flare"], {});
			}),
		);

		expect(settings.boards[0]?.ownerType).toBe("user");
		expect(settings.identities.builder).toEqual({
			mode: "token",
			env: "GH_TOKEN",
		});
	});
});

describe("parseSettings with an invalid file", () => {
	it("names the field of every shape problem at once", () => {
		const problems = problemsOf(
			edited((doc) => {
				doc.setIn(["boards", 1, "project"], "twelve");
				doc.setIn(["boards", 0, "ownerType"], "team");
				doc.setIn(["claims", "staleAfterMinutes"], 0);
				doc.setIn(["roles", "watson", "kind"], "deploy");
				doc.setIn(["boards", 0, "columns"], {});
			}),
		);

		expect(problems).toHaveLength(5);
		expect(problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^boards\[1\]\.project: /),
				expect.stringMatching(/^boards\[0\]\.ownerType: /),
				expect.stringMatching(/^claims\.staleAfterMinutes: /),
				expect.stringMatching(/^roles\.watson\.kind: /),
				expect.stringMatching(/^boards\[0\]: .*columns/),
			]),
		);
	});

	it("refuses missing required sections", () => {
		expect(problemsOf("boards: []\n")).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^boards: /),
				expect.stringMatching(/^identities: /),
				expect.stringMatching(/^roles: /),
				expect.stringMatching(/^claims: /),
			]),
		);
	});

	it("refuses an empty file", () => {
		expect(problemsOf("")).toEqual([expect.stringMatching(/^settings: /)]);
	});

	it("refuses YAML it cannot parse, naming the line", () => {
		const problems = problemsOf("boards:\n  - owner: acme\n  owner: [\n");

		expect(problems.length).toBeGreaterThan(0);
		for (const problem of problems) {
			expect(problem).toMatch(/^line \d+: not valid YAML \([A-Z_]+\)$/);
		}
	});

	it("refuses a YAML warning such as an unresolved tag, naming the line", () => {
		expect(problemsOf("boards: []\nclaims: !foo bar\n")).toEqual([
			"line 2: not valid YAML (TAG_RESOLVE_FAILED)",
		]);
	});

	it("refuses YAML whose aliases expand past the limit", () => {
		const levels = ["a: &a [x, x, x, x, x, x, x, x, x, x]"];
		for (const [previous, next] of ["ab", "bc", "cd", "de", "ef"]) {
			levels.push(
				`${next}: &${next} [${Array(10).fill(`*${previous}`).join(", ")}]`,
			);
		}

		expect(problemsOf(`${levels.join("\n")}\n`)).toEqual([
			"the YAML could not be read",
		]);
	});

	it("keeps Flare keys that differ only by trailing spaces", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(["flare", "Acme API "], "acme/web");
			}),
		);

		expect(settings.flare).toEqual({
			"Acme API": "acme/api",
			"Acme API ": "acme/web",
		});
	});

	it("refuses a blank Flare key", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["flare", "  "], "acme/web");
				}),
			),
		).toEqual([expect.stringMatching(/^flare\." {2}": /)]);
	});

	it("refuses the repository names . and ..", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(
						["boards", 0, "repos"],
						["acme/.", "acme/..", "acme/.github"],
					);
				}),
			),
		).toEqual([
			"boards[0].repos[0]: expected a repository as owner/name",
			"boards[0].repos[1]: expected a repository as owner/name",
		]);
	});

	it("does not print an unknown key longer than 64 characters", () => {
		const key = `sk_live_${"Zq9Xw7Vt5R-".repeat(6)}`;
		const error = errorOf(
			edited((doc) => {
				doc.setIn(["boards", 0, key], "x");
			}),
		);

		expect(error.problems).toEqual([
			"boards[0]: unknown key (not shown, entry 6)",
		]);
		expect(error.message).not.toContain(key);
	});

	it("names a Flare entry with punctuation in its key", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["flare", "acme.com"], "acme/other");
				}),
			),
		).toEqual(['flare."acme.com": no board serves this repository']);
	});

	it("names two Flare entries with punctuation apart", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["flare", "acme.com"], "acme/other");
					doc.setIn(["flare", "Web (prod)"], "acme/other");
				}),
			),
		).toEqual([
			'flare."acme.com": no board serves this repository',
			'flare."Web (prod)": no board serves this repository',
		]);
	});

	it("hides long keys in a field name but keeps their entries apart", () => {
		const first = `Acme customer portal ${"production web app ".repeat(3)}`;
		const second = `Acme partner portal ${"production web app ".repeat(3)}`;
		const error = errorOf(
			edited((doc) => {
				doc.setIn(["flare", first], "acme/other");
				doc.setIn(["flare", second], "acme/other");
			}),
		);

		expect(error.problems).toEqual([
			"flare.(a key not shown, entry 2): no board serves this repository",
			"flare.(a key not shown, entry 3): no board serves this repository",
		]);
		expect(error.message).not.toContain(first);
		expect(error.message).not.toContain(second);
	});

	it("loads upper-case names that only look like key data once spaces are removed", () => {
		const name = "MIGRATION SERVICE API GATEWAY";
		const long = "ACME PLATFORM ".repeat(6).trim();
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(["boards", 0, "statuses", "done"], name);
				doc.setIn(["boards", 1, "statuses", "done"], long);
				doc.setIn(["flare", name], "acme/web");
				doc.setIn(["flare", long], "globex/portal");
			}),
		);

		expect(settings.boards[0]?.statuses.done).toBe(name);
		expect(settings.boards[1]?.statuses.done).toBe(long);
		expect(settings.flare[name]).toBe("acme/web");
		expect(settings.flare[long]).toBe("globex/portal");
	});

	it("refuses a duplicate key", () => {
		expect(problemsOf("claims: {}\nclaims: {}\n")).toEqual([
			"line 2: not valid YAML (DUPLICATE_KEY)",
		]);
	});

	it("refuses bad names, repos and environment variables", () => {
		const problems = problemsOf(
			edited((doc) => {
				doc.setIn(["boards", 0, "owner"], "acme corp");
				doc.setIn(["boards", 0, "repos"], ["api"]);
				doc.setIn(["boards", 0, "statuses"], { Triage: "Inbox" });
				doc.setIn(
					["identities", "build-app", "privateKey", "env"],
					"BUILD-KEY",
				);
			}),
		);

		expect(problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^boards\[0\]\.owner: expected a GitHub/),
				expect.stringMatching(
					/^boards\[0\]\.repos\[0\]: expected a repository/,
				),
				expect.stringMatching(/^boards\[0\]\.statuses\.Triage: /),
				expect.stringMatching(
					/^identities\.build-app\.privateKey\.env: expected an environment/,
				),
			]),
		);
	});

	it("refuses an empty board list, status map, role map and column name", () => {
		const problems = problemsOf(
			edited((doc) => {
				doc.setIn(["boards", 0, "statuses"], {});
				doc.setIn(["boards", 1, "statuses", "done"], "  ");
			}),
		);

		expect(problems).toEqual([
			expect.stringMatching(/^boards\[0\]\.statuses: map at least one state/),
			expect.stringMatching(/^boards\[1\]\.statuses\.done: /),
		]);
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards"], []);
				}),
			),
		).toEqual([expect.stringMatching(/^boards: /)]);
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["roles"], {});
				}),
			),
		).toEqual(["roles: define at least one role"]);
	});
});

describe("parseSettings with identities", () => {
	it("refuses an unknown mode", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["identities", "build-app"], { mode: "oauth" });
				}),
			),
		).toEqual([expect.stringMatching(/^identities\.build-app(\.mode)?: /)]);
	});

	it("refuses a token identity without its environment variable", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["identities", "build-app"], { mode: "token" });
				}),
			),
		).toEqual([expect.stringMatching(/^identities\.build-app\.env: /)]);
	});

	it("refuses an App identity that names an installation", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["identities", "build-app", "installation"], { id: 5 });
				}),
			),
		).toEqual(["identities.build-app: unknown key installation"]);
	});

	it("refuses a token login that is not a GitHub login", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["identities", "build-token", "login"], "j doe");
				}),
			),
		).toEqual([
			"identities.build-token.login: expected a GitHub user or organization login",
		]);
	});

	it("refuses an App without a keychain entry or environment variable for its key", () => {
		const problems = problemsOf(
			edited((doc) => {
				doc.deleteIn(["identities", "build-app", "privateKey", "env"]);
				doc.deleteIn(["identities", "review-app", "privateKey", "keychain"]);
				doc.setIn(
					["identities", "triage-app", "privateKey", "keychain", "account"],
					"",
				);
			}),
		);

		expect(problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^identities\.build-app\.privateKey\.env: /),
				expect.stringMatching(
					/^identities\.review-app\.privateKey\.keychain: /,
				),
				expect.stringMatching(
					/^identities\.triage-app\.privateKey\.keychain\.account: /,
				),
			]),
		);
		expect(problems).toHaveLength(3);
	});

	it.each([
		["another service", "gh:github.com"],
		["the service in another case", "Workbench-Board"],
	])(
		"refuses a Keychain entry with %s, naming the cause and the next step",
		(_, service) => {
			const error = errorOf(
				edited((doc) => {
					doc.setIn(
						["identities", "build-app", "privateKey", "keychain", "service"],
						service,
					);
				}),
			);

			expect(error.problems).toEqual([
				'identities.build-app.privateKey.keychain.service: workbench-board reads App keys only from the Keychain service "workbench-board". Store the App\'s key there, as init does, and name that service',
			]);
			expect(error.message).not.toContain(service);
		},
	);

	it.each([
		["an older shared account", "build-app"],
		["an owner's own account", "acme/build-app"],
	])("accepts %s under the workbench-board service", (_, account) => {
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(
					["identities", "build-app", "privateKey", "keychain", "account"],
					account,
				);
			}),
		);

		expect(settings.identities["build-app"]).toMatchObject({
			privateKey: { keychain: { service: "workbench-board", account } },
		});
	});

	it.each([
		["a shell command", "build-app; true"],
		["an owner in uppercase", "Acme/build-app"],
		["a second slash", "acme/x/build-app"],
		["a space", "build app"],
		["a trailing slash", "acme/"],
	])("refuses an account with %s", (_, account) => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(
						["identities", "build-app", "privateKey", "keychain", "account"],
						account,
					);
				}),
			),
		).toEqual([
			"identities.build-app.privateKey.keychain.account: expected an account such as <owner>/build-app, with the owner in lowercase, or an older shared account such as build-app",
		]);
	});

	it("refuses a role whose identity names an object built-in", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["roles", "holmes", "identity"], "constructor");
				}),
			),
		).toEqual(["roles.holmes.identity: no identity has this name"]);
	});

	it("refuses a role whose identity is not defined", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["roles", "holmes", "identity"], "reviewer");
				}),
			),
		).toEqual(["roles.holmes.identity: no identity has this name"]);
	});

	it("refuses an App role with no fallback when a board is user-owned", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 1, "ownerType"], "user");
					doc.deleteIn(["roles", "watson", "fallback"]);
				}),
			),
		).toEqual([
			"roles.watson.fallback: name a token identity, because an App cannot reach a user-owned board",
		]);
	});

	it("refuses a fallback that is undefined or not a token identity", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["roles", "watson", "fallback"], "constructor");
					doc.setIn(["roles", "holmes", "fallback"], "build-app");
				}),
			),
		).toEqual([
			"roles.watson.fallback: no identity has this name",
			"roles.holmes.fallback: a fallback must be a token identity",
		]);
	});

	it("refuses a fallback on a role whose identity is a token", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["roles", "holmes", "identity"], "review-token");
				}),
			),
		).toEqual([
			"roles.holmes.fallback: a role with a token identity needs no fallback",
		]);
	});
});

describe("parseSettings across boards and roles", () => {
	it("refuses a board that maps a different set of states", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.deleteIn(["boards", 1, "statuses", "review"]);
					doc.setIn(["boards", 1, "statuses", "blocked"], "Blocked");
				}),
			),
		).toEqual([
			'boards[0].statuses: map the state "blocked", which another board maps',
			'boards[1].statuses: map the state "review", which another board maps',
		]);
	});

	it("refuses a board missing a state named like an object built-in", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 0, "statuses", "constructor"], "Parked");
				}),
			),
		).toEqual([
			'boards[1].statuses: map the state "constructor", which another board maps',
		]);
	});

	it("reports cross-field problems only once the shape is valid", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["claims", "staleAfterMinutes"], -5);
					doc.setIn(["roles", "holmes", "identity"], "reviewer");
				}),
			),
		).toEqual([expect.stringMatching(/^claims\.staleAfterMinutes: /)]);
	});

	it("refuses two states on one Status column", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 0, "statuses", "done"], "in review");
				}),
			),
		).toEqual([
			"boards[0].statuses.done: another state already uses this Status column",
		]);
	});

	it("refuses a board listed twice and a repository two boards serve", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 1, "owner"], "ACME");
					doc.setIn(["boards", 1, "project"], 4);
					doc.setIn(["boards", 1, "repos"], ["Acme/Web"]);
				}),
			),
		).toEqual([
			"boards[1]: this board is already listed",
			"boards[1].repos[0]: another board already serves this repository",
		]);
	});

	it("refuses a transition to or from a state no board maps", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["roles", "watson", "transitions", 1], {
						from: "doing",
						to: "qa",
					});
				}),
			),
		).toEqual([
			"roles.watson.transitions[1].from: no board maps this state",
			"roles.watson.transitions[1].to: no board maps this state",
		]);
	});

	it("refuses a lane state no board maps", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["roles", "watson", "lane"], ["backlog", "approved"]);
				}),
			),
		).toEqual(["roles.watson.lane[1]: no board maps this state"]);
	});

	it("refuses a lane state that one board maps and another does not", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 0, "statuses", "approved"], "Approved");
					doc.setIn(["roles", "watson", "lane"], ["approved"]);
				}),
			),
		).toEqual([
			'boards[1].statuses: map the state "approved", which another board maps',
		]);
	});

	it("refuses an empty lane", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["roles", "watson", "lane"], []);
				}),
			),
		).toEqual([
			"roles.watson.lane: name at least one state, or leave lane out",
		]);
	});

	it("refuses an unknown logical field and a blank or non-text field name", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 0, "fields"], {
						priority: " ",
						job_size: 3,
						wsjf: "WSJF",
					});
				}),
			),
		).toEqual([
			"boards[0].fields.priority: Too small: expected string to have >=1 characters",
			"boards[0].fields.job_size: Invalid input: expected string, received number",
			"boards[0].fields: unknown key wsjf",
		]);
	});

	it("refuses a fields map that is not a map", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 0, "fields"], ["Priority"]);
				}),
			),
		).toEqual([
			"boards[0].fields: Invalid input: expected object, received array",
		]);
	});

	it("refuses two logical fields that name one board field in any case", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 0, "fields"], {
						priority: "WSJF",
						business_value: "wsjf",
					});
				}),
			),
		).toEqual([
			"boards[0].fields.business_value: another logical field already names this board field",
		]);
	});

	it("refuses a logical field that names the default priority field when the map leaves priority out", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 0, "fields"], { job_size: "Priority" });
				}),
			),
		).toEqual([
			"boards[0].fields.job_size: another logical field already names this board field",
		]);
	});

	it("lets a logical field name Priority when the map names another priority field", () => {
		const settings = parseSettings(
			edited((doc) => {
				doc.setIn(["boards", 0, "fields"], {
					priority: "WSJF",
					job_size: "Priority",
				});
			}),
		);

		expect(settings.boards[0]?.fields).toEqual({
			priority: "WSJF",
			job_size: "Priority",
		});
	});

	it("refuses a logical field that names the Status field or a claim field", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["boards", 0, "fields"], {
						priority: "status",
						job_size: "claimed BY",
						risk_reduction: "Claimed at",
					});
				}),
			),
		).toEqual([
			"boards[0].fields.priority: this is the Status field, which move_item sets",
			"boards[0].fields.risk_reduction: this is a claim field, which only the claim tools write",
			"boards[0].fields.job_size: this is a claim field, which only the claim tools write",
		]);
	});

	it("refuses a Flare project mapped to a repository no board serves", () => {
		expect(
			problemsOf(
				edited((doc) => {
					doc.setIn(["flare", "Other App"], "acme/other");
				}),
			),
		).toEqual(['flare."Other App": no board serves this repository']);
	});
});

describe("parseSettings with secrets", () => {
	const cases: [string, string, string][] = [
		["a classic GitHub token", githubToken, "a GitHub token"],
		["a fine-grained GitHub token", fineGrainedToken, "a GitHub token"],
		["a private key header", pemHeader, "a private key"],
		[
			"a PGP private key header",
			["-----BEGIN", "PGP PRIVATE KEY BLOCK-----"].join(" "),
			"a private key",
		],
		[
			"a base64-wrapped PEM",
			"LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQo",
			"an encoded private key",
		],
		["RSA key data", keyData, "private key data"],
		["EC key data", "MHcCAQEEIBz9Xw7Vt5RzQ8wLmN2pK", "private key data"],
		[
			"PKCS8 EC key data",
			"MIGHAgEAMBMGByqGSM49AgEGCCqGSM49",
			"private key data",
		],
		[
			"Ed25519 key data",
			"MC4CAQAwBQYDK2VwBCIEIGzq9Xw7Vt5R",
			"private key data",
		],
		["OpenSSH key data", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU", "private key data"],
		["a JSON Web Token", jwt, "a JSON Web Token"],
		["a 40-character hex token", hexToken, "a 40-character hex token"],
		["a long encoded value", "Zq9Xw7Vt5R".repeat(7), "a long encoded value"],
	];

	for (const [label, secret, kind] of cases) {
		it(`refuses ${label} in a free-text field without repeating it`, () => {
			expectRefused(withColumn(secret), kind, secret);
		});

		it(`refuses ${label} right after a word without repeating it`, () => {
			expectRefused(withColumn(`MY_${secret}`), kind, secret);
		});
	}

	it("refuses a token in a fields map entry without repeating it", () => {
		const error = expectRefused(
			edited((doc) => {
				doc.setIn(["boards", 0, "fields"], { priority: githubToken });
			}),
			"a GitHub token",
			githubToken,
		);

		expect(error.problems).toEqual([
			"line 13: holds what looks like a GitHub token. Remove it, and name where the secret comes from instead.",
		]);
	});

	it("refuses a token split across lines of a plain scalar", () => {
		const text = valid.replace(
			"done: Done",
			`done: ghp_Zq9Xw7Vt5R\n        ${tokenBody.slice(10)}`,
		);
		const error = expectRefused(text, "a GitHub token", githubToken);

		expect(error.problems).toEqual([
			"boards[0].statuses.done: holds what looks like a GitHub token. Remove it, and name where the secret comes from instead.",
		]);
		expect(error.message).not.toContain(tokenBody.slice(10));
	});

	it("refuses a token split across lines of a folded scalar", () => {
		const text = valid.replace(
			"done: Done",
			`done: >-\n        ghp_Zq9Xw7Vt5R\n        ${tokenBody.slice(10)}`,
		);
		const error = expectRefused(text, "a GitHub token", githubToken);

		expect(error.problems).toEqual([
			"boards[0].statuses.done: holds what looks like a GitHub token. Remove it, and name where the secret comes from instead.",
		]);
	});

	it("refuses a private key block without repeating it", () => {
		const text = `${valid}\nkey: |\n  ${pemHeader}\n  ${keyData}\n`;
		const error = errorOf(text);

		expect(error.problems).toEqual([
			expect.stringMatching(/: holds what looks like a private key\. /),
			expect.stringMatching(/: holds what looks like private key data\. /),
		]);
		expect(error.message).not.toContain(pemHeader);
		expect(error.message).not.toContain(keyData);
	});

	it("refuses a token in a comment", () => {
		expect(problemsOf(`# ${githubToken}\n${valid}`)).toEqual([
			"line 1: holds what looks like a GitHub token. Remove it, and name where the secret comes from instead.",
		]);
	});

	it("refuses a token in a key", () => {
		const error = errorOf(
			edited((doc) => {
				doc.setIn(["flare", githubToken], "acme/api");
			}),
		);

		expect(error.problems).toHaveLength(1);
		expect(error.message).not.toContain(githubToken);
	});

	it("refuses a token that YAML escapes hide from the raw text", () => {
		const text = valid.replace(
			"env: BUILD_APP_KEY",
			`env: "${githubToken.replace("ghp_", "\\x67hp_")}"`,
		);
		const error = errorOf(text);

		expect(error.problems).toEqual([
			"identities.build-app.privateKey.env: holds what looks like a GitHub token. Remove it, and name where the secret comes from instead.",
		]);
		expect(error.message).not.toContain(githubToken);
	});

	it("checks for secrets before parsing YAML", () => {
		const error = errorOf(`boards: [\n  ${githubToken}: {\n`);

		expect(error.problems).toEqual([
			expect.stringMatching(/^line 2: holds what looks like a GitHub token/),
		]);
	});

	it("does not repeat the value of a field with the wrong type", () => {
		const error = errorOf(
			edited((doc) => {
				doc.setIn(
					["identities", "build-app", "privateKey"],
					"not-a-key-but-a-secret",
				);
			}),
		);

		expect(error.problems).toEqual([
			expect.stringMatching(/^identities\.build-app\.privateKey: /),
		]);
		expect(error.message).not.toContain("not-a-key-but-a-secret");
	});
});

describe("loadSettingsFromGitHub", () => {
	function readerOf(files: Record<string, string>) {
		const calls: string[] = [];
		const reader: GitHubFileReader = {
			async readFile(owner, repo, path, ref) {
				const file = `${owner}/${repo}/${path}${ref === undefined ? "" : `@${ref}`}`;
				calls.push(file);
				return files[file] ?? null;
			},
		};
		return { reader, calls };
	}

	const acmeOnly = edited((doc) => doc.deleteIn(["boards", 1]));

	it("reads the dot-file from the owner's .github repository", async () => {
		const { reader, calls } = readerOf({
			"acme/.github/.workbench-board.yml": acmeOnly,
		});

		expect(await loadSettingsFromGitHub("acme", reader)).toEqual(
			parseSettings(acmeOnly),
		);
		expect(calls).toEqual(["acme/.github/.workbench-board.yml"]);
	});

	it("matches the owner in any case", async () => {
		const { reader } = readerOf({
			"ACME/.github/.workbench-board.yml": acmeOnly,
		});

		expect(await loadSettingsFromGitHub("ACME", reader)).toEqual(
			parseSettings(acmeOnly),
		);
	});

	it("answers null for a missing dot-file", async () => {
		const { reader } = readerOf({});

		expect(await loadSettingsFromGitHub("acme", reader)).toBeNull();
	});

	it("refuses a board another owner owns, naming the field", async () => {
		const { reader } = readerOf({ "acme/.github/.workbench-board.yml": valid });

		await expect(loadSettingsFromGitHub("acme", reader)).rejects.toMatchObject({
			name: "SettingsError",
			source: "acme/.github/.workbench-board.yml",
			problems: [
				"boards[1].owner: the board must belong to acme, whose .github repository holds this file",
				"boards[1].repos[0]: the repository must belong to acme, whose .github repository holds this file",
			],
		});
	});

	it("refuses a Keychain account that names another owner, and takes the owner's own and the shared ones", async () => {
		const accounts = (build: string, review: string) =>
			edited((doc) => {
				doc.deleteIn(["boards", 1]);
				doc.setIn(
					["identities", "build-app", "privateKey", "keychain", "account"],
					build,
				);
				doc.setIn(
					["identities", "review-app", "privateKey", "keychain", "account"],
					review,
				);
			});
		const { reader } = readerOf({
			"acme/.github/.workbench-board.yml": accounts(
				"globex/build-app",
				"acme/review-app",
			),
			"ACME/.github/.workbench-board.yml": accounts(
				"acme/build-app",
				"review-app",
			),
		});

		await expect(loadSettingsFromGitHub("acme", reader)).rejects.toMatchObject({
			problems: [
				"identities.build-app.privateKey.keychain.account: an account that names an owner must name acme, whose .github repository holds this file, because another owner's Keychain entry holds that owner's App key. Use acme/<App name>, as init stores it",
			],
		});
		expect(
			(await loadSettingsFromGitHub("ACME", reader))?.identities,
		).toMatchObject({
			"build-app": { privateKey: { keychain: { account: "acme/build-app" } } },
			"review-app": { privateKey: { keychain: { account: "review-app" } } },
		});
	});

	it("refuses another owner's repository on the owner's own board", async () => {
		const { reader } = readerOf({
			"acme/.github/.workbench-board.yml": edited((doc) => {
				doc.deleteIn(["boards", 1]);
				doc.setIn(["boards", 0, "repos", 1], "globex/web");
			}),
		});

		await expect(loadSettingsFromGitHub("acme", reader)).rejects.toMatchObject({
			problems: [
				"boards[0].repos[1]: the repository must belong to acme, whose .github repository holds this file",
			],
		});
	});

	it("names the GitHub source when the dot-file is invalid", async () => {
		const { reader } = readerOf({
			"acme/.github/.workbench-board.yml": "boards: []\n",
		});

		await expect(loadSettingsFromGitHub("acme", reader)).rejects.toSatisfy(
			(error: SettingsError) =>
				error.source === "acme/.github/.workbench-board.yml" &&
				error.message.startsWith(
					"acme/.github/.workbench-board.yml is not valid settings:\n- boards: ",
				),
		);
	});

	it("reads the dot-file at a named ref, and only there", async () => {
		const { reader, calls } = readerOf({
			"acme/.github/.workbench-board.yml@preview/settings": acmeOnly,
		});

		expect(
			await loadSettingsFromGitHub("acme", reader, "preview/settings"),
		).toEqual(parseSettings(acmeOnly));
		expect(calls).toEqual([
			"acme/.github/.workbench-board.yml@preview/settings",
		]);
	});

	it.each([
		["a branch", "workbench-board/settings-e46369a189a2"],
		["a tag", "v1.2.0"],
		["a commit", "0123456789abcdef0123456789abcdef01234567"],
		["a SHA-256 commit", "0123456789abcdef".repeat(4)],
		["a ref of the longest length", `${"x-".repeat(127)}x`],
	])("accepts %s as the ref", async (_, ref) => {
		const { reader } = readerOf({
			[`acme/.github/.workbench-board.yml@${ref}`]: acmeOnly,
		});

		expect(await loadSettingsFromGitHub("acme", reader, ref)).toEqual(
			parseSettings(acmeOnly),
		);
	});

	it("refuses a missing dot-file at a named ref, naming the ref", async () => {
		const { reader } = readerOf({
			"acme/.github/.workbench-board.yml": acmeOnly,
		});

		await expect(
			loadSettingsFromGitHub("acme", reader, "preview"),
		).rejects.toMatchObject({
			name: "SettingsError",
			message:
				"acme/.github/.workbench-board.yml at ref preview is not valid settings:\n- the ref or the file does not exist",
		});
	});

	it("keeps a previewed file to its own owner, naming the ref", async () => {
		const { reader } = readerOf({
			"acme/.github/.workbench-board.yml@preview": valid,
		});

		await expect(
			loadSettingsFromGitHub("acme", reader, "preview"),
		).rejects.toMatchObject({
			source: "acme/.github/.workbench-board.yml at ref preview",
			problems: [
				"boards[1].owner: the board must belong to acme, whose .github repository holds this file",
				"boards[1].repos[0]: the repository must belong to acme, whose .github repository holds this file",
			],
		});
	});

	it.each([
		["", "expected a branch, tag or commit of a .github repository"],
		["a b", "expected a branch, tag or commit of a .github repository"],
		["main..dev", "expected a branch, tag or commit of a .github repository"],
		["main:x", "expected a branch, tag or commit of a .github repository"],
		["main@{1}", "expected a branch, tag or commit of a .github repository"],
		["a\u0007b", "expected a branch, tag or commit of a .github repository"],
		[
			`${"x-".repeat(128)}`,
			"expected a branch, tag or commit of a .github repository",
		],
		["a~b", "expected a branch, tag or commit of a .github repository"],
		["a^b", "expected a branch, tag or commit of a .github repository"],
		["a?b", "expected a branch, tag or commit of a .github repository"],
		["a*b", "expected a branch, tag or commit of a .github repository"],
		["a[b", "expected a branch, tag or commit of a .github repository"],
		["a\\b", "expected a branch, tag or commit of a .github repository"],
		["a\u202Eb", "expected a branch, tag or commit of a .github repository"],
		[`ghp_${"Q9".repeat(18)}`, "holds what looks like a GitHub token"],
		["Zq9Xw7Vt5R".repeat(7), "holds what looks like a long encoded value"],
	])(
		"refuses the ref %j without reading or repeating it",
		async (ref, problem) => {
			const { reader, calls } = readerOf({});

			await expect(
				loadSettingsFromGitHub("acme", reader, ref),
			).rejects.toMatchObject({
				message: `settings is not valid settings:\n- ref: ${problem}`,
			});
			expect(calls).toEqual([]);
		},
	);

	it("refuses an owner that is not a GitHub login without reading", async () => {
		const { reader, calls } = readerOf({});

		await expect(
			loadSettingsFromGitHub("../acme", reader),
		).rejects.toMatchObject({
			problems: ["owner: expected a GitHub user or organization login"],
		});
		expect(calls).toEqual([]);
	});
});
