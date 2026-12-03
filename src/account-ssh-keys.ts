import { Option, type Command } from "commander";
import { applySshKey } from "./apply-ssh-key.js";
import { get, mutate } from "./client.js";
import { accessToken } from "./credentials.js";
import { example, output, table, usesJson } from "./output.js";
import { savedSshKeys, type SavedKeyUse } from "./schemas.js";
import { sshFingerprint } from "./ssh-fingerprint.js";
import {
  registerTargetKeys,
  keySelector,
  matchingKey,
  readSelector,
  shortComment,
  withFingerprint,
  type KeyOptions,
} from "./ssh-keys.js";

const path = "me/saved-ssh-keys";
const uses = {
  both: "both-computers-and-workspaces",
  computers: "computers-only",
  workspaces: "workspaces-only",
} satisfies Record<string, SavedKeyUse>;

const applyDescriptions: Record<SavedKeyUse, string> = {
  "both-computers-and-workspaces": "Adding the key to reachable computers and workspaces.",
  "computers-only":
    "Adding the key to reachable computers and removing it from reachable workspaces.",
  "workspaces-only":
    "Adding the key to reachable workspaces and removing it from reachable computers.",
};

async function accountKeys(token: string) {
  const { keys } = await get(path, savedSshKeys, token);
  return keys.map((entry) => withFingerprint(entry));
}

interface AccountOptions extends KeyOptions {
  use?: keyof typeof uses;
  accountOnly?: boolean;
}

async function changeAccountKey(cmd: Command, options: AccountOptions, save: boolean) {
  const selector = await readSelector(cmd, options);
  const stream = usesJson(cmd) ? process.stderr : process.stdout;
  const report = (line: string) => {
    stream.write(line + "\n");
  };
  const token = await accessToken();
  let keys: Awaited<ReturnType<typeof accountKeys>> = [];
  if (save || "fingerprint" in selector) {
    report("Looking up saved account keys…");
    keys = await accountKeys(token);
  }
  const key =
    "key" in selector ? selector.key : matchingKey(keys, selector.fingerprint, "roy ssh-keys list");
  const existing = keys.find((entry) => entry.key === key);
  const use = options.use ? uses[options.use] : (existing?.use ?? uses.both);
  const comment =
    options.comment ?? existing?.comment ?? ("comment" in selector ? selector.comment : "");
  const fingerprint = sshFingerprint(key);
  report(save ? "Saving the key to your account…" : "Removing the key from your account…");
  await mutate(
    path,
    save ? "POST" : "DELETE",
    204,
    save ? { key, comment, use } : { key },
    undefined,
    token,
  );
  const account = save ? "saved" : "removed";
  const data = { account, fingerprint, use: save ? use : undefined };
  const accountMessage = `Account key ${account}.`;
  if (options.accountOnly) {
    output(cmd, data, accountMessage);
    return;
  }
  report(accountMessage);
  report(
    save ? applyDescriptions[use] : "Removing the key from reachable computers and workspaces.",
  );
  const applied = await applySshKey(key, comment, save ? use : undefined, token, report);
  const failed = applied.targets.filter((entry) => entry.error !== undefined).length;
  const discoveryFailures = applied.discoveryErrors.length;
  let summary = `Targets confirmed: ${applied.targets.length - failed}. Failed: ${failed}.`;
  if (discoveryFailures > 0) {
    summary += ` Incomplete discoveries: ${discoveryFailures}.`;
  }
  if (failed + discoveryFailures > 0) {
    process.exitCode = 1;
    const retry =
      save && fingerprint
        ? `save --fingerprint ${fingerprint}`
        : `${save ? "save" : "remove"} --key-file <public-key-file>`;
    report(`After resolving the failures, retry with roy ssh-keys ${retry}.`);
  }
  output(cmd, { ...data, ...applied }, summary);
}

export function registerKeys(program: Command, computers: Command, workspaces: Command): void {
  registerTargetKeys(computers, "computers");
  registerTargetKeys(workspaces, "workspaces");
  const group = program.command("ssh-keys").description("Manage your account SSH keys");
  example(
    group.command("list").description("List your saved account SSH keys"),
    "ssh-keys list",
  ).action(async (_, cmd: Command) => {
    const keys = await accountKeys(await accessToken());
    output(
      cmd,
      { keys },
      table(
        ["FINGERPRINT", "USE", "COMMENT"],
        keys.map((entry) => [
          entry.fingerprint ?? "Fingerprint unavailable",
          entry.use === uses.both ? "both" : entry.use.replace("-only", ""),
          shortComment(entry.comment),
        ]),
        "No saved SSH keys.",
      ),
    );
  });
  for (const verb of ["save", "remove"]) {
    const save = verb === "save";
    const cmd = keySelector(
      group
        .command(verb)
        .description(
          save
            ? "Save a key and apply it to reachable computers and workspaces"
            : "Remove a saved key and its copies on reachable computers and workspaces",
        ),
    ).option("--account-only", "change only your account settings for future provisioning");
    if (save) {
      cmd
        .option("--comment <text>", "set the saved comment")
        .addOption(
          new Option(
            "--use <scope>",
            "apply to these targets and remove from the others (new keys default to both)",
          ).choices(Object.keys(uses)),
        );
    }
    example(cmd, `ssh-keys ${verb} --key-file ~/.ssh/id_ed25519.pub`).action(
      (options: AccountOptions) => changeAccountKey(cmd, options, save),
    );
  }
}
