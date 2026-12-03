#!/usr/bin/env node
import { Command, CommanderError, Help } from "commander";
import {
  accessToken,
  backgroundCliPing,
  currentUser,
  logout,
  readLogin,
  saveLogin,
} from "./credentials.js";
import { registerComputers, registerOrders } from "./computers.js";
import { registerWorkspaces } from "./workspaces.js";
import { apiOrigin, plain, productionOrigin } from "./http.js";
import { deviceLogin, sendCliPing } from "./oauth.js";
import { example, output, usesJson } from "./output.js";
import { refreshProfile, userLabel } from "./profile.js";
import { registerKeys } from "./account-ssh-keys.js";
import {
  installedVersion,
  latestVersion,
  releaseSource,
  updateCheckUrl,
  updateCommand,
  updateNotice,
} from "./updates.js";

const program = new Command()
  .name("roy")
  .configureHelp({
    showGlobalOptions: true,
    visibleGlobalOptions(this: Help, cmd) {
      return Help.prototype.visibleGlobalOptions
        .call(this, cmd)
        .filter((option) => option.long !== "--version");
    },
  })
  .description("Manage RoyComputing computers and workspaces")
  .version(installedVersion)
  .option("--json", "write one JSON result on success")
  .showHelpAfterError()
  .exitOverride();
if (process.argv.length === 2) {
  program.options.find((option) => option.long === "--version")?.hideHelp();
}
program.addHelpText(
  "after",
  "\nStart with roy auth login, then roy computers list.\nUse roy <command> <subcommand> --help for arguments and examples.",
);
let noticeMode: "daily" | "cached" = "cached";
const auth = program
  .command("auth")
  .description("Sign in and inspect the active user and organization");
const login = example(
  auth
    .command("login")
    .description("Sign in using a browser on any device")
    .action(async (_, cmd: Command) => {
      if (process.env.ROYCOMPUTING_TOKEN) {
        throw new Error("Unset ROYCOMPUTING_TOKEN to use browser login.");
      }
      const previous = await readLogin().catch(() => null);
      if (previous) {
        const user = previous.profile;
        const notice = user
          ? `Currently signed in as ${userLabel(user)} in ${plain(user.orgName ?? user.orgId)}.`
          : "You have a saved sign-in.";
        process.stderr.write(`${notice} Completing this login will replace that sign-in.\n`);
      }
      const credentials = await deviceLogin();
      const user = await refreshProfile(credentials.accessToken);
      await saveLogin({ ...credentials, profile: user, profileAttemptAt: Date.now() });
      if (!(await sendCliPing(credentials.accessToken, 3))) {
        process.stderr.write("Credentials saved, but the CLI ping could not be recorded.\n");
      }
      output(
        cmd,
        { ...user, api: apiOrigin() },
        `Signed in as ${userLabel(user)} in ${plain(user.orgName ?? user.orgId)}.`,
      );
    }),
  "auth login",
);
const status = auth
  .command("status")
  .description("Verify your login and show the active user and organization")
  .action(async (_, cmd: Command) => {
    const token = await accessToken();
    const user = await currentUser(token, "verify");
    const api = apiOrigin();
    const apiLine = api === productionOrigin ? "" : `\nAPI: ${api}`;
    output(
      cmd,
      { ...user, api },
      `User: ${userLabel(user)}\nOrganization: ${plain(user.orgName ?? user.orgId)}${apiLine}`,
    );
    await sendCliPing(token, 1);
  });
example(
  auth
    .command("logout")
    .description("Remove your saved login")
    .action(async (_, cmd: Command) => {
      if (process.env.ROYCOMPUTING_TOKEN) {
        throw new Error("Unset ROYCOMPUTING_TOKEN to stop using the environment credential.");
      }
      await logout();
      const api = apiOrigin();
      output(
        cmd,
        { api, signedIn: false },
        api === productionOrigin ? "Signed out." : `Signed out of ${api}.`,
      );
    }),
  "auth logout",
);
registerOrders(program);
const computers = registerComputers(program);
const workspaces = registerWorkspaces(program);
registerKeys(program, computers, workspaces);
const version = program
  .command("version")
  .description("Show the installed version or check for an update")
  .option("--check", "check for the latest published version now")
  .action(async (options: { check?: boolean }, cmd: Command) => {
    noticeMode = "cached";
    process.stderr.write(`Install type: ${releaseSource}\n`);
    if (!options.check) {
      output(cmd, { installed: installedVersion }, installedVersion);
      return;
    }
    process.stderr.write(`Update check URL: ${updateCheckUrl}\n`);
    const latest = await latestVersion("force");
    const command = updateCommand(latest);
    output(
      cmd,
      {
        installed: installedVersion,
        latest,
        updateAvailable: Boolean(command),
        updateCommand: command,
      },
      command ? updateNotice(latest, command) : `Installed: ${installedVersion}\nLatest: ${latest}`,
    );
  });

function configureGroupHelp(parent: Command): void {
  for (const group of parent.commands) {
    if (group.commands.length === 0) {
      continue;
    }
    group.usage("<command>").configureHelp({
      visibleOptions: () => [],
      visibleCommands(this: Help, cmd) {
        return Help.prototype.visibleCommands
          .call(this, cmd)
          .filter((sub) => cmd.commands.includes(sub));
      },
      subcommandTerm: (sub) => sub.name(),
    });
    const usage = group.createHelp().commandUsage(group);
    group.addHelpText("after", `\nRun ${usage} --help for options and examples.`);
    configureGroupHelp(group);
  }
}
configureGroupHelp(program);

let backgroundPing: Promise<void> | undefined;
program.hook("preAction", (_, command) => {
  backgroundPing =
    command === login || command === status ? Promise.resolve() : backgroundCliPing();
  if (process.stdout.isTTY && process.stderr.isTTY && !usesJson(command)) {
    noticeMode = "daily";
  }
});

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode === 0 ? 0 : 2;
  } else {
    process.stderr.write(
      `roy: ${plain(error instanceof Error ? error.message : "Command failed")}\n`,
    );
    process.exitCode = 1;
  }
}

// Help and version flags can finish parsing without running an action.
backgroundPing ??= backgroundCliPing();
if (!version.opts<{ check?: boolean }>().check || Number(process.exitCode ?? 0) !== 0) {
  // Update service or cache failures must never change the command's result.
  const latest = await latestVersion(noticeMode).catch(() => null);
  const command = latest && updateCommand(latest);
  if (latest && command) {
    process.stderr.write(`${updateNotice(latest, command)}\n`);
  }
}
await backgroundPing;
