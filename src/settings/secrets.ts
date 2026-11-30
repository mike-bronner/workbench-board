const distinctPatterns: [string, RegExp][] = [
	["a GitHub token", /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}/],
	["an encoded private key", /LS0tLS1CRUdJTi/],
	["private key data", /b3BlbnNzaC1rZXktdjE/],
	["a JSON Web Token", /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/],
];

const loosePatterns: [string, RegExp][] = [
	["a private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/],
	["private key data", /(?:MII|MIG|MHc|MC4C)[A-Za-z0-9+/]{20,}/],
	[
		"a 40-character hex token",
		/(?<![0-9a-fA-F])[0-9a-fA-F]{40}(?![0-9a-fA-F])/,
	],
	["a long encoded value", /[A-Za-z0-9+/]{64,}/],
];

function kindsFound(patterns: [string, RegExp][], text: string): string[] {
	return patterns
		.filter(([, pattern]) => pattern.test(text))
		.map(([kind]) => kind);
}

export function secretKinds(text: string): string[] {
	return [
		...new Set([
			...kindsFound([...distinctPatterns, ...loosePatterns], text),
			...kindsFound(distinctPatterns, text.replace(/\s+/g, "")),
		]),
	];
}
