import { setTimeout as sleep } from "node:timers/promises";
import { InvalidArgumentError, type Command } from "commander";
import { computerHelp, computerTarget } from "./target.js";
import { localTimezone } from "./timezone.js";
import { accessToken } from "./credentials.js";
import { connectionPort, workspaceTable, withSshCommand } from "./workspace-list.js";
import { api, mutate } from "./client.js";
import { json } from "./http.js";
import { computerId, workspaceName, example, output, timeAgo } from "./output.js";
import { detail, refresh } from "./schemas.js";

function waitSeconds(value: string): number {
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
    throw new InvalidArgumentError("Use a whole number of seconds between 1 and 3600.");
  }
  return seconds;
}

async function fetchWorkspaces(id: string, token: string, name: string | undefined, wait: number) {
  const signal = wait > 0 ? AbortSignal.timeout(wait * 1000) : undefined;
  const listCommand = `roy workspaces list --computer ${id}`;
  let timeoutMessage = "Workspace list unavailable.";
  let bearer = token;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const data = await json(
        await api(`computers/${id}/refresh-state`, { method: "POST", token: bearer, signal }),
        refresh,
      );
      const snapshot = data.stateCache?.snapshot;
      if (snapshot) {
        const selected = name
          ? snapshot.workspaces.filter((c) => c.name === name)
          : snapshot.workspaces;
        const ready = selected.some((c) => connectionPort(c) !== undefined);
        if (!signal || name === undefined || (selected.length === 1 && ready)) {
          timeoutMessage = "Timed out retrieving the computer’s SSH address.";
          const host = ready
            ? (await json(await api(`computers/${id}`, { token: bearer, signal }), detail)).computer
                .server.ipv4
            : undefined;
          const workspaces = selected.map((workspace) => withSshCommand(workspace, host));
          return { workspaces, updatedAt: snapshot.capturedAt };
        }
        timeoutMessage =
          selected.length === 0
            ? `No workspace named ${name} in the latest list.`
            : `No SSH address available for ${name} yet.`;
      }
      if (!signal) {
        throw new Error(
          `Workspace list unavailable. Retry ${listCommand} after ${data.retryAfterMs} ms.`,
        );
      }
      await sleep(Math.min(Math.max(data.retryAfterMs, 1000), wait * 1000), undefined, { signal });
      bearer = await accessToken();
    }
  } catch (error) {
    if (signal?.aborted) {
      throw new Error(`${timeoutMessage} Check with ${listCommand}`, { cause: error });
    }
    throw error;
  }
}

async function listWorkspaces(
  name: string | undefined,
  options: { computer?: string; wait?: number },
  cmd: Command,
): Promise<void> {
  if (options.wait !== undefined && name === undefined) {
    cmd.error("Specify the workspace to wait for: roy workspaces list <name> --wait <seconds>.");
  }
  const { id, token } = await computerTarget(options.computer);
  const data = await fetchWorkspaces(id, token, name, options.wait ?? 0);
  output(
    cmd,
    data,
    `Last updated ${timeAgo(data.updatedAt)}\n` +
      workspaceTable(data.workspaces, name ? `No workspace named ${name}.` : "No workspaces."),
  );
}

export function registerWorkspaces(program: Command): void {
  const group = program
    .command("workspaces")
    .description("Manage workspaces on an assigned computer");
  function command(verb: string, description: string) {
    return group
      .command(verb)
      .description(description)
      .option("--computer <id>", computerHelp, computerId);
  }
  example(
    command("list", "List workspaces and their SSH commands")
      .argument("[name]", "show only this workspace", workspaceName)
      .option("--wait <seconds>", "wait for the named workspace’s SSH address", waitSeconds)
      .action(listWorkspaces),
    "workspaces list website --wait 120",
  );
  const operations = {
    create: "Create a workspace",
    start: "Start a stopped workspace",
    stop: "Stop a running workspace",
    delete: "Delete a workspace and its data",
  };
  for (const [operation, description] of Object.entries(operations)) {
    const cmd = command(operation, description).argument("<name>", "workspace name", workspaceName);
    example(cmd, `workspaces ${operation} website`).action(
      async (name: string, options: { computer?: string }) => {
        const { id: computer, token } = await computerTarget(options.computer);
        const base = `computers/${computer}/workspaces`;
        const path =
          operation === "create"
            ? base
            : `${base}/${name}${operation === "delete" ? "" : `/${operation}`}`;
        const next = `roy workspaces list --computer ${computer}`;
        await mutate(
          path,
          operation === "delete" ? "DELETE" : "POST",
          202,
          operation === "create" ? { name, timezone: localTimezone() } : undefined,
          `Inspect with: ${next}`,
          token,
        );
        output(
          cmd,
          { status: "accepted", operation, computer, name },
          `Request accepted to ${operation} workspace ${name}. Check progress with: ${next}`,
        );
      },
    );
  }
}
