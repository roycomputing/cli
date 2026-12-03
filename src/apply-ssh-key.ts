import { get } from "./client.js";
import { plain } from "./http.js";
import { computers, workspaceNameSchema, type SavedKeyUse } from "./schemas.js";
import { changeTargetKey, targetKeyPath } from "./ssh-keys.js";
import { refreshWorkspaceState } from "./target.js";

interface TargetResult {
  computer: string;
  workspace?: string;
  action: "add" | "remove";
  error?: string;
}

interface ApplyResult {
  targets: TargetResult[];
  discoveryErrors: { computer?: string; error: string }[];
}

function errorMessage(error: unknown): string {
  return plain(error instanceof Error ? error.message : "Request failed.");
}

// An omitted use means remove this key from every target.
export async function applySshKey(
  key: string,
  comment: string,
  use: SavedKeyUse | undefined,
  token: string,
  report: (line: string) => void,
): Promise<ApplyResult> {
  const result: ApplyResult = { targets: [], discoveryErrors: [] };
  report(
    "Listing your assigned computers in the active organization (excluding installations in progress)…",
  );
  let assigned;
  try {
    assigned = (await get("computers?assigned=me&excludeInstalling=true", computers, token))
      .computers;
  } catch (error) {
    const message = errorMessage(error);
    report(`Computer listing failed: ${message}`);
    result.discoveryErrors.push({ error: message });
    return result;
  }
  report(`Eligible computers: ${assigned.length}.`);
  if (assigned.length === 50) {
    report("The API lists up to 50 computers. Applying to the 50 returned.");
  }
  for (const { id, prettyName } of assigned) {
    const label = `${plain(prettyName)} (${id})`;
    const names = new Set<string>();
    report(`Refreshing workspace state on ${label}…`);
    try {
      const { stateCache, refreshed } = await refreshWorkspaceState(id, token);
      const snapshot = stateCache?.snapshot;
      if (!snapshot) {
        throw new Error("No workspace snapshot is available.");
      }
      for (const { name } of snapshot.workspaces) {
        if (name && workspaceNameSchema.safeParse(name).success) {
          names.add(name);
        }
      }
      report(
        `${label}: workspaces found${refreshed ? "" : " in the cached snapshot"}: ${names.size}.`,
      );
      if (names.size !== snapshot.workspaces.length) {
        throw new Error("Some workspaces could not be uniquely identified.");
      }
    } catch (error) {
      const message = errorMessage(error);
      report(`${label}: workspace discovery failed: ${message}`);
      result.discoveryErrors.push({ computer: id, error: message });
    }
    for (const workspace of [undefined, ...names]) {
      const add =
        use !== undefined && (workspace ? use !== "computers-only" : use !== "workspaces-only");
      const target = workspace ? `${label} / ${workspace}` : `Computer ${label}`;
      const entry: TargetResult = { computer: id, workspace, action: add ? "add" : "remove" };
      report(`${target}: ${add ? "adding" : "removing"} key…`);
      try {
        await changeTargetKey(targetKeyPath(id, workspace), add, key, comment, token);
        report(`${target}: key ${add ? "present" : "absent"}.`);
      } catch (error) {
        entry.error = errorMessage(error);
        report(`${target}: failed: ${entry.error}`);
      }
      result.targets.push(entry);
    }
  }
  return result;
}
