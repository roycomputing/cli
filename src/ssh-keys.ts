import { createReadStream } from "node:fs";
import { InvalidArgumentError, Option, type Command } from "commander";
import { computerHelp, computerTarget } from "./target.js";
import { api, mutate } from "./client.js";
import { json } from "./http.js";
import { computerId, workspaceName, example, output, table, timeAgo } from "./output.js";
import { sshFingerprint } from "./ssh-fingerprint.js";
import { sshKeys } from "./schemas.js";

const keyFileHelp = "OpenSSH public key file, or - for stdin";

async function publicKey(file: string): Promise<{ key: string; comment: string }> {
  if (file === "-" && process.stdin.isTTY) {
    throw new Error("Pipe an OpenSSH public key to stdin or use --key-file <path>.");
  }
  const input = file === "-" ? process.stdin : createReadStream(file);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    if (!Buffer.isBuffer(chunk)) {
      throw new TypeError("Expected a public key file.");
    }
    size += chunk.length;
    if (size > 8194) {
      throw new Error("Public key exceeds 8192 bytes.");
    }
    chunks.push(chunk);
  }
  const line = Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/u, "");
  const fields = /^((?:ssh-|ecdsa-|sk-)[\w@.-]+)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t]+(.*))?$/u.exec(
    line,
  );
  const [, type, blob, comment = ""] = fields ?? [];
  if (!type || !blob || line.includes("\0")) {
    throw new Error("Expected one OpenSSH public key. Use the .pub file.");
  }
  const canonical = Buffer.from(blob, "base64").toString("base64");
  if (blob !== canonical && blob !== canonical.replace(/=+$/u, "")) {
    throw new Error("Invalid OpenSSH public key encoding.");
  }
  return { key: type + " " + canonical, comment };
}

function fingerprintArgument(value: string): string {
  if (!/^SHA256:[A-Za-z0-9+/]{43}(?![\s\S])/u.test(value)) {
    throw new InvalidArgumentError("Use the full SHA256: fingerprint from the key listing.");
  }
  return value;
}

export interface KeyOptions {
  keyFile?: string;
  fingerprint?: string;
  comment?: string;
}

export function keySelector(cmd: Command): Command {
  return cmd
    .option("--key-file <path>", keyFileHelp)
    .addOption(
      new Option("--fingerprint <fingerprint>", "full SHA256 fingerprint from the key listing")
        .argParser(fingerprintArgument)
        .conflicts("keyFile"),
    );
}

export async function readSelector(
  cmd: Command,
  options: KeyOptions,
): Promise<{ key: string; comment: string } | { fingerprint: string }> {
  if (options.keyFile !== undefined) {
    return publicKey(options.keyFile);
  }
  if (options.fingerprint === undefined) {
    cmd.error("Specify --fingerprint <fingerprint> or --key-file <path>.");
  }
  return { fingerprint: options.fingerprint };
}

const characters = new Intl.Segmenter("en", { granularity: "grapheme" });

export function shortComment(comment: string): string {
  const parts = Array.from(characters.segment(comment), (part) => part.segment);
  return parts.length > 30 ? parts.slice(0, 29).join("") + "…" : comment;
}

export function withFingerprint<T extends { key: string }>(entry: T) {
  return Object.assign(entry, { fingerprint: sshFingerprint(entry.key) });
}

async function listKeys(path: string, token: string, hint?: string) {
  const data = await json(await api(path, { token, hint }), sshKeys);
  return { ...data, keys: data.keys.map((entry) => withFingerprint(entry)) };
}

export function matchingKey(
  keys: { key: string; fingerprint: string | null }[],
  fingerprint: string,
  inspect: string,
): string {
  const matches = new Set(
    keys.filter((entry) => entry.fingerprint === fingerprint).map((entry) => entry.key),
  );
  if (matches.size > 1) {
    throw new Error(`Different keys share ${fingerprint}. Use --key-file to select the exact key.`);
  }
  const key = matches.values().next().value;
  if (!key) {
    throw new Error(`No SSH key matches ${fingerprint}. Check the fingerprints with ${inspect}.`);
  }
  return key;
}

export function targetKeyPath(computer: string, workspace?: string): string {
  const base = `computers/${computer}`;
  return workspace
    ? `${base}/workspaces/${encodeURIComponent(workspace)}/ssh-keys`
    : `${base}/ssh-keys`;
}

export async function changeTargetKey(
  path: string,
  add: boolean,
  key: string,
  comment: string | undefined,
  token: string,
  hint?: string,
): Promise<void> {
  await mutate(path, add ? "POST" : "DELETE", 204, add ? { key, comment } : { key }, hint, token);
}

export function registerTargetKeys(parent: Command, scope: "computers" | "workspaces"): void {
  const workspace = scope === "workspaces";
  const group = parent
    .command("ssh-keys")
    .description(
      workspace ? "Manage SSH keys on one workspace" : "Manage SSH keys on one computer",
    );
  for (const verb of ["list", "add", "remove"]) {
    const cmd = group
      .command(verb)
      .description(`${verb} SSH public keys on this ${workspace ? "workspace" : "computer"}`);
    if (workspace) {
      cmd
        .argument("<name>", "workspace name", workspaceName)
        .option("--computer <id>", computerHelp, computerId);
    } else {
      cmd.argument("[id]", computerHelp, computerId);
    }
    if (verb === "remove") {
      keySelector(cmd);
    } else if (verb === "add") {
      cmd
        .requiredOption("--key-file <path>", keyFileHelp)
        .option("--comment <text>", "override the public key comment");
    }
    example(
      cmd,
      `${scope} ssh-keys ${verb}${workspace ? " website" : ""}${verb === "list" ? "" : " --key-file ~/.ssh/id_ed25519.pub"}`,
    ).action(async (target: string | undefined, options: KeyOptions & { computer?: string }) => {
      const selector = verb === "list" ? undefined : await readSelector(cmd, options);
      const { id: computer, token } = await computerTarget(
        workspace ? options.computer : target,
        workspace ? "--computer <id>" : "<id>",
      );
      const name = workspace ? target : undefined;
      const path = targetKeyPath(computer, name);
      const hint = name ? `Inspect with: roy workspaces list --computer ${computer}` : undefined;
      if (!selector) {
        const data = await listKeys(path, token, hint);
        let text = table(
          ["FINGERPRINT", "COMMENT"],
          data.keys.map((k) => [
            k.fingerprint ?? "Fingerprint unavailable",
            shortComment(k.comment),
          ]),
          "No SSH keys.",
        );
        if (data.lastModifiedAt) {
          text = `Last modified ${timeAgo(data.lastModifiedAt)}\n${text}`;
        }
        const invalid = data.invalidLineNumbers ?? [];
        if (invalid.length > 0) {
          text += `\nInvalid key lines: ${invalid.join(", ")}`;
        }
        output(cmd, data, text);
        return;
      }
      const inspect = name
        ? `roy workspaces ssh-keys list ${name} --computer ${computer}`
        : `roy computers ssh-keys list ${computer}`;
      const key =
        "key" in selector
          ? selector.key
          : matchingKey((await listKeys(path, token, hint)).keys, selector.fingerprint, inspect);
      const add = verb === "add";
      await changeTargetKey(
        path,
        add,
        key,
        options.comment ?? ("comment" in selector ? selector.comment : undefined),
        token,
        `Inspect keys with: ${inspect}. ${hint ?? ""}`.trimEnd(),
      );
      const status = add ? "present" : "absent";
      output(
        cmd,
        { computer, workspace: name, status },
        `SSH public key is ${status} on ${name ?? "the computer"}.`,
      );
    });
  }
}
