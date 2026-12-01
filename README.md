# workbench-board

workbench-board is a Model Context Protocol (MCP) server that lets dev-team agents work a GitHub Projects board. It runs on your own machine over stdio, so there is no hosted server to deploy.

This release reads boards, claims and releases items, and moves items between states. It has no comment, review or field tools yet.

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

## Settings

A team keeps its settings in `.workbench-board.yml` in the board owner's `.github` repository, so one file serves all of the owner's repositories.

A settings file governs only its own owner. Every board it defines must belong to that owner, and every repository it lists must belong to that owner too. A file that names another owner's board or repository is refused, and the error names the field. So one owner's file can never reach, break or override another owner's boards.

The server loads an owner's settings the first time a tool touches one of the owner's repositories or boards, and keeps them only when they load cleanly. To load some owners at start, so that a list or a description covers them before any of their items is touched, name them in `WORKBENCH_BOARD_OWNERS`, separated by commas or spaces. An owner named there must have a settings file.

A settings file names identities on the machine that runs the server: a gh login on your own machine, and any environment variable in CI. So an agent steered to another owner's repository can act there as your account, or as the token in any environment variable of a CI run, if that owner's file names it. It can do only what that account or token may already do there, such as comment on public issues.

The server reads settings files as gh's active login on your own machine, and with the token in `GITHUB_TOKEN` in CI. The GitHub Actions `GITHUB_TOKEN` is enough when it can read the owner's `.github` repository, such as a public one.

```yaml
boards:
  - owner: acme
    ownerType: organization # or user
    project: 4
    repos: [acme/api, acme/web]
    statuses: # logical state: this board's Status column. The first state also holds items with no Status.
      triage: Inbox
      backlog: Backlog
      development: In progress
      review: In review
      done: Done

identities:
  build-app:
    mode: app
    appId: 1002 # the installation is looked up for each board owner
    privateKey:
      keychain: # read on your own machine
        service: workbench-board
        account: build-app
      env: BUILD_APP_KEY # read in CI
  build-token:
    mode: token # the gh CLI login on your own machine
    login: jdoe # optional: which gh login to use
    env: BUILD_TOKEN # read in CI

roles:
  watson:
    kind: build # triage, build or review
    identity: build-app
    fallback: build-token # used where the App is not installed
    transitions:
      - from: backlog
        to: development

claims:
  byField: Claimed by # the default
  atField: Claimed at # the default
  staleAfterMinutes: 240

flare: # Flare project: repository
  Acme API: acme/api
```

Rules the loader enforces:

- Every board maps the same logical states, and no two states share a Status column.
- A repository belongs to one board only.
- A role's transitions use states the boards map, and its identity is defined. Two roles can share one identity.
- A role's fallback is a token identity. It is used for any owner where the App is not installed. An App cannot reach a user-owned board, so when a board is user-owned, every role with an App identity needs a fallback.
- An identity names where a secret comes from, never the secret. A file that holds anything like a token or a private key is refused, and the error does not repeat it.

## GitHub access

A run is a CI run when `GITHUB_ACTIONS` is `true`, or when `CI` is set to anything but empty, `0` or `false`. Any other run is a local run.

- A token identity reads its environment variable in CI. On a local run it asks `gh auth token` for the login it names, or for gh's active login when it names none.
- An App identity reads its private key from its environment variable in CI, and from its Keychain entry on a local run. It signs a short-lived JWT, looks up the App's installation once for each board owner, and reuses each installation token until five minutes before it expires. When GitHub answers a new installation token request with 404, as after the App was uninstalled, the server forgets that installation and looks it up again on the next call.
- A role acts as its own identity. Where its App is not installed, and on a user-owned board, it acts as its fallback token identity.
- An error names the identity and where its secret comes from, never the secret.

## Tools

**An item with no Status is in the first state.** An item whose Status is empty counts as the first logical state in its board's `statuses` map, in the order the settings file lists them. In the settings example above, that is `triage`. This holds for `get_item`, for `list_items` by state or lane, and for `move_item`. An item whose Status is set but maps to no logical state has no logical state.

Every tool takes a `role`, and acts as that role's identity. An item is named `owner/repo#number`, for an issue or a pull request.

- `get_item` returns the item, its board field values and the board's field catalog. A repository on no configured board, or an item that is not on its board, is a normal answer with `found: false` and a `reason`. With `blockers: true` it adds the issues that block the item. `has_open_blockers` is `null` when it is not known, and `null` means do not proceed.
- `list_items` lists items across every loaded board. Select them by logical `states`, or by a role's `lane`: the states its transitions start from. Each board's own Status columns are used. Filter by `status` columns (`null` for no status) and by `labels` (any of them), and set `limit` (1 to 100, 25 by default), `order` (`newest` or `oldest`) and `owner`. When no board is loaded yet, it says so and asks for an `owner` or `WORKBENCH_BOARD_OWNERS`, and it names any owner whose settings did not load.
- `describe_board` describes the loaded boards, or the boards of one `owner`: owner and number, repositories, the logical-state-to-column map, the claim field names, and each role's kind, lane, identity, identity mode and acting login. A role whose identity cannot act is described only as not available, so the answer never says which environment variables are set. With `repo`, it tells whether a board serves that repository.
- `claim_item` claims an item for a role, so that one run works it. GitHub has no conditional write for a field, and the last write wins. So the server first writes the time to the claim-at field, then a unique claim value, `<role>:<uuid>`, to the claim-by field. It waits 3 seconds for the writes to settle and reads both fields back. A run succeeds only when both fields still hold its own value and time. Any other run is told it lost and who holds the claim. A run that takes longer than 3 seconds from its first read to the answer of its claim write is told it lost, because another run may have read back its own claim in that time. Its value may then stay on the item, and it goes stale after `staleAfterMinutes`. The answer returns the run's `claim` value, to pass back to `release_item`. A fresh claim is refused, naming its holder. A claim whose time cannot be read, or whose time is in the future, is refused the same way. A claim older than `staleAfterMinutes` is taken over, and the answer says so in `took_over`. Both claim fields must be text fields.
- `release_item` clears the claim fields. Pass the `claim` that `claim_item` returned. When the item no longer holds that claim, for example because another run took it over, the claim is left in place and the answer has `released: false` and names the current holder. When the item still holds that claim but it is stale, or within one minute of `staleAfterMinutes`, it is also left in place with `released: false`. `claim_item` takes over a stale claim, and a release could otherwise clear the claim of the run that just took it over. Without a `claim`, any claim is cleared, as the dispatch sweep needs. Releasing an unclaimed item without a `claim` succeeds too, so cleanup never fails. `was_claimed` and `held_by` tell whether and by whom the item was claimed.
- `move_item` moves an item to a logical state, or to a Status column by its board name in any case, and sets the board's own Status column. It makes only the moves that the role's `transitions` allow from the item's current state. A refusal names the role, the from-state, the to-state and the moves the role may make from there. An item with a Status that maps to no logical state is refused, because no transition starts there: set a mapped Status on the board first. A move to the item's current state writes nothing.

## Identity rules

- Each identity learns its login from GitHub. An App acts as its bot login, `<slug>[bot]`, learned once per run. A token identity acts as the user login of its token, whatever the settings name, learned once for each token it uses.
- A token identity needs a user token, such as a classic personal access token or a gh OAuth token. The GitHub Actions `GITHUB_TOKEN` has no user login, so a token identity that uses it is refused. Any other refusal of `GET /user` is reported as GitHub gave it.
- Every comment and review ends with a short footer that names the role, and one hidden marker, `<!-- workbench-board:role=<role> -->`. A body that already carries the role's own marker keeps one marker. A body that claims another role is refused.
- GitHub lets no author approve or request changes on their own pull request. A review whose acting login is the pull request's author is refused before anything is written. A comment by the author goes through.

## Develop

```sh
npm ci
npm run typecheck
npm run lint
npm test
```

`npm test` builds the server first, then starts the built CLI and talks to it over stdio. The tests cannot run gh, read the Keychain or reach the network: `test/setup.ts` points `PATH` nowhere and makes `fetch` fail, so a test that forgets a fake fails instead of using your credentials.

## License

MIT. See [LICENSE](LICENSE).
