# getclean-cli

This package is the command line of getclean, the data layer for research agents. A product of [Deterministic Labs](https://deterministiclabs.ai).

The data layer finds and reads sources and returns their exact words with the place of each passage, so each claim can be traced to its line. The command `getclean` is the whole API in a shell: one command searches the web and specialist datasources, fetches a page or a document, or reads one part of what is stored. An agent that has a shell learns each command from `getclean --help` and needs no other page.

## Install

The package needs Node 22 or later. This command installs the command `getclean`:

```sh
npm install --global getclean-cli
```

## Give it a credential

A command needs one of 2 credentials. On a machine without a human, set `GETCLEAN_API_KEY` to an API key from https://app.getclean.ai. At your own terminal you can sign in through the browser in place of a key:

```sh
getclean login
```

On a machine without a browser, `getclean login --device-code` prints an address and a code, and you approve in a browser on any device. `getclean logout` ends the sign in. If `GETCLEAN_API_KEY` is set, a command uses that key and not the sign in.

## Search, fetch, and read

This command searches for one question and prints each result with its URL, its date, the kind of its publisher, and an excerpt:

```sh
getclean search "EU AI Act article 50 marking obligations"
```

This command fetches one page and prints its main content as markdown, without the menus and advertising around it:

```sh
getclean fetch-contents https://example.com/q3
```

The fetch is stored, and its id is the first line on standard error, such as `cnt_3Fk9abaUhNX7t2eKkgfd3e delivered whole`. Each later read of what is stored is at no charge. This command prints the outline of the stored page, one row for each section:

```sh
getclean get-contents CONTENTS_ID --max-characters 0
```

This command checks a quote of a draft against the stored page. It finds the quote word for word, or it reports that the page does not have it. No model runs, and nothing is charged:

```sh
getclean highlight-contents CONTENTS_ID --highlights "Revenue rose 12%" --deterministic-only true --max-characters 0
```

Replace `CONTENTS_ID` with the id that the fetch printed.

## What a command prints

Standard output has what you asked for: the text of a source, or its rows. Standard error says what happened at the source, and the cost comes last. So this command writes the page's markdown into a file and nothing else:

```sh
getclean fetch-contents https://example.com/q3 > page.md
```

With `--json`, standard output has the whole response as the API returned it. The exit code says what to do next:

| Exit code | What it means |
|---|---|
| `0` | Delivered |
| `2` | The command or its input is wrong |
| `3` | The source failed |
| `4` | Refused: the same request will not work |
| `5` | Partial: a part was read |
| `6` | A human is needed |
| `7` | Not finished: a job still runs, or the rate limit asks for a wait |
| `8` | The credential is missing or was rejected |

`getclean help exit-codes` lists every exit code.

## The commands

Each command is one operation of the API under the operation's own name, and each flag is a field of the API under its own name: `--max-characters` is `max_characters`. `getclean <command> --help` lists a command's flags, and `getclean help flags` says how a value is written.

Find sources:

| Command | What it does |
|---|---|
| `search` | Searches the web and specialist datasources for one question. |
| `search-batch` | Runs 1 to 20 searches in one call. |
| `get-search` | Reads a stored search again: the results behind the first ones, and what ran. |
| `list-datasources` | Lists what `search` can search besides the web. |
| `get-datasource` | Reads one datasource's entry. |

Fetch a source:

| Command | What it does |
|---|---|
| `fetch-contents` | Fetches a web page or a document and prints its main content as markdown. |
| `fetch-contents-batch` | Fetches 1 to 20 pages or documents in one call. |
| `upload-contents` | Reads a file from this machine, or a long document at a URL, as a job if it is long. |
| `get-job` | Prints a job's state, and waits for the job with `--wait-seconds`. |
| `list-jobs` | Lists the account's jobs. |
| `cancel-job` | Asks a running job to stop. |

Read what is stored:

| Command | What it does |
|---|---|
| `get-contents` | Reads stored contents again: the text, or the outline. |
| `get-section` | Reads one section. |
| `list-blocks` | Lists blocks: the tables, the code, or blocks by their ids. |
| `list-links` | Lists the links. |
| `list-contents` | Lists what is stored. |
| `delete-contents` | Erases stored contents for good. |

Find the lines, and check:

| Command | What it does |
|---|---|
| `highlight-contents` | Finds the passages for up to 5 phrases or questions, each with its place. |
| `fill-schema` | Fills the fields of a JSON Schema, each value with the words it came from. |
| `summarize-contents` | Has a model write a summary. |
| `compare-contents` | Compares 2 stored versions block by block and cell by cell. |

The account:

| Command | What it does |
|---|---|
| `get-limits` | Prints the balance, the prices and the limits. |
| `login` | Signs in through the browser. |
| `logout` | Ends the sign in. |

## Documentation

The docs are at https://docs.getclean.ai. A change note for each version is in [CHANGELOG.md](CHANGELOG.md), and [SECURITY.md](SECURITY.md) says how to report a security problem.

## License

MIT. See [LICENSE](LICENSE).
