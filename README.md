# RoyComputing CLI

[![npm version](https://img.shields.io/npm/v/@roycomputing/cli.svg)](https://www.npmjs.com/package/@roycomputing/cli)

Manage your computers, workspaces, orders and SSH keys from a terminal.

## Installation

**macOS and glibc-based Linux** (x64 or ARM64)

```sh
curl -fsSL https://roycomputing.com/install.sh | sh
```

**Windows** (x64 or ARM64)

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://roycomputing.com/install.ps1 | iex"
```

Run the same command again to update. The installer puts `roy` in `~/.local/bin` on macOS and Linux or `%LOCALAPPDATA%\RoyComputing\bin` on Windows. If your current terminal needs a PATH update, the installer prints the command to run.

With Node.js 22.12 or later, you can also use `npm install --global @roycomputing/cli`.

Run `roy version --check` to check for an update now. Standalone installations check GitHub Releases and npm installations check the npm registry. First use records the time locally for that installation type. An interactive command checks for updates once 24 hours have passed. Successful checks restart the 24-hour interval. If a check fails, automatic checks stay quiet and the next interactive command can retry after five minutes. Once a check finds a newer version, subsequent commands print the installation-specific update command to stderr until you update. Help, local version output, JSON mode and noninteractive commands can show the cached notice without contacting the release service.

## Getting started

```sh
roy auth login
roy ssh-keys save --key-file ~/.ssh/id_ed25519.pub
roy computers list
roy workspaces create website
roy workspaces list website --wait 120
```

Run the SSH command shown by `roy workspaces list`. If you have more than one assigned computer, pass `--computer <id>` to workspace commands.

### SSH keys

`roy ssh-keys list` shows the keys saved to your account across organizations. New keys default to both computers and workspaces. Provisioning installs saved keys according to their intended use when a computer is installed or reinstalled and when a workspace is created.

```sh
roy ssh-keys save --key-file ~/.ssh/id_ed25519.pub --use workspaces
roy ssh-keys save --fingerprint <fingerprint> --comment "Laptop"
roy ssh-keys remove --key-file ~/.ssh/id_ed25519.pub
```

Saving or removing a key also applies the change to reachable computers and workspaces assigned to you in the active organization. The CLI lists up to 50 computers, excluding installations in progress. For each computer it reports the workspace state refresh, then the action and result for the computer and each discovered workspace. `--use workspaces` adds the key to workspaces and removes matching copies from computers. `--use computers` does the reverse. `--use both` adds it to both. Removal covers both regardless of the key’s saved use. Add `--account-only` to change just the saved account record.

Use a public key file (or `--key-file -` for stdin) to save a new key. To edit, reapply, or remove a saved key, specify either its file or its full SHA256 fingerprint. Saving again preserves the saved comment and use unless you supply `--comment` or `--use`. If some targets fail, the CLI keeps the account change, continues with other targets, and exits with code 1. Rerun the save to reapply it. Retry removal with the public key file.

For a single environment, use the computer or workspace commands.

```sh
roy computers ssh-keys list <id>
roy workspaces ssh-keys add website --computer <id> --key-file ./deploy.pub
roy workspaces ssh-keys remove website --computer <id> --fingerprint <fingerprint>
```

Both groups support `list`, `add`, and `remove`. You can omit the computer ID when exactly one computer is assigned to you.

Run `roy --help` to explore commands. Add `--json` for machine-readable output. Account key changes stream progress to stdout in text mode. With `--json`, progress goes to stderr and stdout carries a single result, including per-target outcomes when applying a change. Exit codes are 0 for success, 1 for a failed operation and 2 for invalid arguments.

Browser login saves credentials in your user configuration directory. Use `roy auth status` to verify the active user and organization and `roy auth logout` to remove the login. For automation, supply an access token through `ROYCOMPUTING_TOKEN`.

A successful login or status check reports CLI activity. Other commands, including help and version, silently attempt an activity ping at most once every six hours when credentials are available. Login and status leave the six-hour interval unchanged.

## Releasing

Set the version in `package.json` and push a matching stable tag such as `v0.1.0` on that commit. GitHub Actions tests all six standalone binaries and the packed npm package. After the tests pass, separate jobs publish the binaries to GitHub Releases and the tested tarball to npm with the `latest` dist-tag. If one publish job fails, choose **Re-run failed jobs** on that workflow run.

The npm package uses trusted publishing. In the npm settings for `@roycomputing/cli`, configure a GitHub Actions trusted publisher for owner `roycomputing`, repository `cli`, and workflow filename `release.yml`. Leave the environment blank and allow direct publishing with `npm publish`. [npm trusted publishing guide](https://docs.npmjs.com/trusted-publishers/)
