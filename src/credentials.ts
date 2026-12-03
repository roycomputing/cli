import { rm } from "node:fs/promises";
import { apiOrigin, productionOrigin } from "./http.js";
import { refreshCredential, revoke, sendCliPing, type Credential } from "./oauth.js";
import { fetchIdentity, matchingProfile, refreshProfile } from "./profile.js";
import type { Identity } from "./schemas.js";
import { locked, read, store } from "./state.js";

const cacheLifetimeMs = 5 * 60_000;

export async function readLogin(file?: string) {
  const state = await read(file);
  return state && "accessToken" in state ? state : undefined;
}

export function saveLogin(value: Credential): Promise<void> {
  return locked(async (file) => {
    // A fresh login can also replace a damaged credential file.
    const previous = await read(file).catch(() => null);
    await store(file, {
      ...value,
      updateChecks: previous?.updateChecks,
      lastBackgroundPingAttemptAt: previous?.lastBackgroundPingAttemptAt,
    });
  });
}

export async function currentUser(
  token: string,
  mode: "display" | "verify" = "display",
): Promise<Identity> {
  if (process.env.ROYCOMPUTING_TOKEN) {
    return fetchIdentity(token);
  }
  return locked(async (file) => {
    const login = await readLogin(file);
    // Another process may have replaced the login since this command obtained its token.
    if (login?.accessToken !== token) {
      return fetchIdentity(token);
    }
    const now = Date.now();
    if (now - (login.profileAttemptAt ?? 0) >= cacheLifetimeMs) {
      login.profileAttemptAt = now;
      await store(file, login);
      const user = await refreshProfile(token, login.profile, mode === "verify");
      if (
        login.profile &&
        (user.orgId !== login.profile.orgId || user.userId !== login.profile.userId)
      ) {
        delete login.soleComputer;
      }
      login.profile = user;
      await store(file, login);
      return login.profile;
    }
    if (login.profile && mode !== "verify") {
      return login.profile;
    }
    const user = matchingProfile(await fetchIdentity(token), login.profile);
    if (user !== login.profile) {
      delete login.soleComputer;
      login.profile = user;
      await store(file, login);
    }
    return user;
  });
}

export async function soleComputer(token: string, lookup: () => Promise<string>): Promise<string> {
  if (process.env.ROYCOMPUTING_TOKEN) {
    return lookup();
  }
  return locked(async (file) => {
    const login = await readLogin(file);
    if (login?.accessToken !== token) {
      return lookup();
    }
    if (login.soleComputer && Date.now() - login.soleComputer.checkedAt < cacheLifetimeMs) {
      return login.soleComputer.id;
    }
    const id = await lookup();
    login.soleComputer = { id, checkedAt: Date.now() };
    await store(file, login);
    return id;
  });
}

function environmentToken(): string | undefined {
  const token = process.env.ROYCOMPUTING_TOKEN;
  if (token && (process.env.ROYCOMPUTING_TOKEN_ORIGIN ?? productionOrigin) !== apiOrigin()) {
    throw new Error(
      "ROYCOMPUTING_TOKEN belongs to another API. Unset it to use the saved login, or set ROYCOMPUTING_TOKEN_ORIGIN for a token issued for this origin.",
    );
  }
  return token;
}

export async function accessToken(signal?: AbortSignal): Promise<string> {
  const token = environmentToken();
  if (token) {
    return token;
  }
  return locked(async (file) => {
    const current = await readLogin(file);
    if (!current) {
      const api = apiOrigin();
      const message = api === productionOrigin ? "You are not signed in." : `No login for ${api}.`;
      throw new Error(`${message} Run roy auth login.`);
    }
    if (current.expiresAt > Date.now() + 30_000) {
      return current.accessToken;
    }
    const next = await refreshCredential(current, signal);
    await store(file, next);
    return next.accessToken;
  });
}

function backgroundPingDue(lastAttempt: number | undefined): boolean {
  return lastAttempt === undefined || Date.now() - lastAttempt >= 6 * 60 * 60_000;
}

export async function backgroundCliPing(): Promise<void> {
  try {
    const cached = await read();
    if (!backgroundPingDue(cached?.lastBackgroundPingAttemptAt)) {
      return;
    }
    let token = environmentToken();
    if (!token) {
      if (!cached || !("accessToken" in cached)) {
        return;
      }
      token =
        cached.expiresAt > Date.now()
          ? cached.accessToken
          : await accessToken(AbortSignal.timeout(5000));
    }
    const claimed = await locked(async (file) => {
      const state = await read(file);
      if (!backgroundPingDue(state?.lastBackgroundPingAttemptAt)) {
        return false;
      }
      await store(file, { ...state, lastBackgroundPingAttemptAt: Date.now() });
      return true;
    });
    if (claimed) {
      await sendCliPing(token, 1);
    }
  } catch {
    // Missing credentials, cache contention or a failed ping must not affect the command.
  }
}

export async function logout(): Promise<void> {
  await locked(async (file) => {
    const current = await read(file);
    try {
      if (current && "accessToken" in current) {
        await revoke(current);
      }
    } finally {
      if (current?.updateChecks || current?.lastBackgroundPingAttemptAt !== undefined) {
        // Logout must still remove the tokens if the cache cannot be rewritten.
        await store(file, {
          updateChecks: current.updateChecks,
          lastBackgroundPingAttemptAt: current.lastBackgroundPingAttemptAt,
        }).catch(() => rm(file, { force: true }));
      } else {
        await rm(file, { force: true });
      }
    }
  });
}
