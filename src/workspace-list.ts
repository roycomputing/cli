import type { Workspace } from "./schemas.js";
import { table } from "./output.js";

export function connectionPort(workspace: Workspace): number | undefined {
  const ssh = workspace.devices?.ssh;
  if (
    workspace.status !== "Running" ||
    workspace.config?.["user.roycomputing.is-marked-as"] ||
    ssh?.type !== "proxy" ||
    ssh.bind !== "host" ||
    ssh.connect !== "tcp:127.0.0.1:22"
  ) {
    return undefined;
  }
  const match = /^tcp:0\.0\.0\.0:(\d{1,5})(?![\s\S])/u.exec(ssh.listen ?? "");
  const port = Number(match?.[1]);
  return port > 0 && port <= 65535 && port !== 2999 ? port : undefined;
}

export function withSshCommand(workspace: Workspace, host: string | undefined) {
  const port = connectionPort(workspace);
  return {
    ...workspace,
    sshCommand: host && port !== undefined ? `ssh -p ${port} roy@${host}` : null,
  };
}

export function workspaceTable(
  workspaces: ReturnType<typeof withSshCommand>[],
  empty = "No workspaces.",
): string {
  return table(
    ["NAME", "STATUS", "OPERATION", "SSH COMMAND"],
    workspaces.map((c) => [
      c.name ?? "—",
      c.status ?? "Unknown",
      c.config?.["user.roycomputing.is-marked-as"] ?? "—",
      c.sshCommand ?? "—",
    ]),
    empty,
  );
}
