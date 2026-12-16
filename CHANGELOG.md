# Changelog

Every notable change to `getclean-cli`, newest first. The format follows Keep a Changelog, and the version numbers follow semantic versioning. Each entry names the version of the getclean API contract that the commands were derived from.

## 0.1.0 - 2026-12-16

The first release of the command line of getclean, built against the getclean API contract 1.0.3.

### Added

- One command for each of the 22 operations of the API, under the operation's own name: `search`, `search-batch`, `get-search`, `list-datasources`, `get-datasource`, `fetch-contents`, `fetch-contents-batch`, `upload-contents`, `get-job`, `list-jobs`, `cancel-job`, `get-contents`, `get-section`, `list-blocks`, `list-links`, `list-contents`, `delete-contents`, `highlight-contents`, `fill-schema`, `summarize-contents`, `compare-contents` and `get-limits`.
- Each field of an operation as a flag under the field's own name, derived from the contract by a script: `max_characters` is `--max-characters`. A list is the flag once for each value, and a JSON value is written as text or read from a file with `@FILE`.
- A help text for each command, with `getclean --help` as the first screen and the topics `getclean help flags`, `getclean help exit-codes` and `getclean help environment`.
- Standard output has what was asked for: a source's text, a list as rows under its members' names, or one thing's members on lines. Standard error says what happened, and the cost comes last. `--json` prints the whole response as the API returned it.
- Exit codes that say what to do next: 0 delivered, 1 the service failed, 2 a wrong command or input, 3 the source failed, 4 refused, 5 partial, 6 a human is needed, 7 not finished, 8 the credential, 9 the account's owner has to act, and 129, 130 and 143 for a stop by a signal.
- A source's text is cleaned in the text view: the characters that no reader of the page can see and the comments in its markup are taken out, and a line says so. Each control character is written as an escape, in the text view and with `--json`, so that a source's text cannot act on a terminal.
- `getclean login`, which signs in through the browser with PKCE on a port of the machine alone, or with `--device-code` by a code that is typed on any device. The sign in is kept in a file that only its owner can read, and a command renews it under one lock between processes. `getclean logout` ends it at the sign in server and on the machine.
- The key of a charged call is kept in a file until the call's response has arrived. So a command that was ended before its response and is run again is charged once.
- `delete-contents` asks before it erases on a terminal, and needs `--yes` without one.
- The command line runs on Node 22 or later.
