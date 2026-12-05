import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };

const entryPoint = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const id = "comp_aB3dE5gH7jK";
const target = ["--computer", id];
const publicKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB";
const observed = "2026-10-01T12:00:00.000Z";
const computer = {
  id,
  prettyName: "Example",
  assignedUserId: "user_fixture",
  createdAt: observed,
  updatedAt: observed,
  endedAt: null,
};
const snapshot = {
  capturedAt: observed,
  workspaces: [
    {
      name: "website",
      status: "Running",
      devices: {
        ssh: {
          type: "proxy",
          bind: "host",
          connect: "tcp:127.0.0.1:22",
          listen: "tcp:0.0.0.0:2345",
        },
      },
    },
  ],
};
const cache = {
  snapshot,
  lastUpdatedAt: observed,
  lastRefreshAttemptAt: observed,
  previousRefreshAttemptAt: null,
};
const server = {
  ipv4: "192.0.2.1",
  country: "Canada East",
  updatedAt: observed,
  installation: null,
  isMarkedAsInstalling: false,
  specs: {
    isBareMetal: true,
    cpu: { model: null, cores: null, threads: null, frequencyMhz: null },
    memoryGb: 16,
    isEccMemory: false,
    diskGb: 100,
    diskType: "ssd",
    diskInterface: "sata",
    publicBandwidthMbps: 1000,
  },
};

async function fixture(t, handler, onPing = () => [204]) {
  const directory = await mkdtemp(join(tmpdir(), "roy-cli-"));
  const requests = [];
  const pings = [];
  const http = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const call = {
        path: req.url,
        method: req.method,
        auth: req.headers.authorization,
        userAgent: req.headers["user-agent"],
        body,
      };
      const ping = call.path === "/v1/auth/hi-from-cli";
      (ping ? pings : requests).push(call);
      const [status, data] = await (ping ? onPing : handler)(call, origin);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (error) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${http.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => http.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  function run(
    args,
    { input = "", token = "fixture-access", tokenOrigin = origin, env = {} } = {},
  ) {
    const proc = spawn(
      process.env.ROY_TEST_BIN ?? process.execPath,
      process.env.ROY_TEST_BIN ? args : [entryPoint, ...args],
      {
        env: {
          ...process.env,
          TZ: "Asia/Taipei",
          XDG_CONFIG_HOME: directory,
          ROYCOMPUTING_API_URL: origin,
          ROYCOMPUTING_TOKEN: token,
          ROYCOMPUTING_TOKEN_ORIGIN: tokenOrigin,
          ...env,
        },
      },
    );
    proc.stdin.end(input);
    let out = "",
      err = "";
    proc.stdout.on("data", (part) => {
      out += part;
    });
    proc.stderr.on("data", (part) => {
      err += part;
    });
    return new Promise((resolve, reject) => {
      proc.on("error", reject);
      proc.on("close", (code) => resolve({ out, err, code }));
    });
  }
  return { run, requests, pings, origin, directory };
}

test("background pings share a six-hour interval across commands, even after failure", async (t) => {
  const { run, pings, origin, directory } = await fixture(
    t,
    ({ path }) =>
      path === "/v1/auth/status"
        ? [200, { userId: "user_fixture", orgId: "org_fixture" }]
        : [200, { orders: [] }],
    () => [503, {}],
  );
  const file = join(
    directory,
    "roycomputing",
    createHash("sha256").update(origin).digest("hex") + ".json",
  );
  const help = await run(["--help"], { token: "" });
  assert.equal(help.code, 0, help.err);
  assert.equal((await run(["--help"], { tokenOrigin: "https://other.example.test" })).code, 0);
  assert.equal(pings.length, 0);

  const commands = [["--help"], ["--version"], ["--json", "orders", "list"]];
  const results = await Promise.all(commands.map((args) => run(args)));
  for (const result of results) {
    assert.equal(result.code, 0, result.err);
    assert.equal(result.err, "");
  }
  assert.equal(results[0].out, help.out);
  assert.deepEqual(JSON.parse(results[2].out), { orders: [] });
  assert.equal(pings.length, 1);
  assert.equal(pings[0].method, "POST");
  assert.equal(pings[0].auth, "Bearer fixture-access");
  assert.equal(pings[0].body, "");

  const state = JSON.parse(await readFile(file, "utf8"));
  assert.ok(state.lastBackgroundPingAttemptAt > 0);
  const sixHours = 6 * 60 * 60_000;
  state.lastBackgroundPingAttemptAt = Date.now() - sixHours + 60_000;
  await writeFile(file, JSON.stringify(state));
  await run(["orders", "list"]);
  assert.equal(pings.length, 1);
  const status = await run(["auth", "status", "--json"]);
  assert.equal(status.code, 0, status.err);
  assert.equal(status.err, "");
  assert.equal(JSON.parse(status.out).userId, "user_fixture");
  assert.equal(pings.length, 2);
  assert.equal(
    JSON.parse(await readFile(file, "utf8")).lastBackgroundPingAttemptAt,
    state.lastBackgroundPingAttemptAt,
  );

  state.lastBackgroundPingAttemptAt = Date.now() - sixHours;
  await writeFile(file, JSON.stringify(state));
  await run(["help", "orders"]);
  assert.equal(pings.length, 3);
  await run(["--version"]);
  assert.equal(pings.length, 3);

  await writeFile(
    file,
    JSON.stringify({
      accessToken: "saved-token",
      refreshToken: "refresh",
      expiresAt: Date.now() + 3600_000,
      tokenEndpoint: origin + "/token",
      clientId: "public-client",
    }),
  );
  const logout = await run(["auth", "logout"], { token: "" });
  assert.equal(logout.code, 0, logout.err);
  assert.equal(pings.length, 4);
  assert.equal(pings.at(-1).auth, "Bearer saved-token");
  const afterLogout = JSON.parse(await readFile(file, "utf8"));
  assert.ok(afterLogout.lastBackgroundPingAttemptAt > 0);
  assert.equal(afterLogout.accessToken, undefined);
});

test("groups list commands and direct users to options on the selected command", async (t) => {
  const { run } = await fixture(t, () => [404, {}]);
  for (const group of [["ssh-keys"], ["computers", "ssh-keys"]]) {
    const usage = `roy ${group.join(" ")} <command>`;
    const help = await run([...group, "--help"]);
    assert.equal(help.code, 0, help.err);
    assert.ok(help.out.startsWith(`Usage: ${usage}\n`));
    assert.match(help.out, /Commands:\n +list\s/);
    assert.doesNotMatch(help.out, /Options:|\[options\]|--json|^ +help\s/m);
    assert.ok(help.out.includes(`Run ${usage} --help for options and examples.`));
    const bare = await run(group);
    assert.equal(bare.err, help.out);
  }
  const save = await run(["ssh-keys", "save", "--help"]);
  assert.match(save.out, /Usage: roy ssh-keys save \[options\]/);
  assert.match(save.out, /--key-file/);
  assert.match(save.out, /--json/);
  assert.doesNotMatch(save.out, /--version/);
  const bareRoot = await run([]);
  assert.doesNotMatch(bareRoot.err, /-V|--version/);
  const rootHelp = await run(["--help"]);
  assert.match(rootHelp.out, /-V, --version/);
  for (const text of [bareRoot.err, rootHelp.out]) {
    const commands = text.split("Commands:\n")[1].split("\n\n")[0];
    const names = Array.from(commands.matchAll(/^  (\S+)/gm), (match) => match[1]);
    assert.deepEqual(names.slice(-2), ["version", "help"]);
  }
});

test("an empty or relative XDG_CONFIG_HOME falls back to the platform config directory", async (t) => {
  const { run, directory } = await fixture(t, () => [404, {}]);
  for (const xdg of ["", "relative"]) {
    const home = join(directory, xdg || "empty");
    const local = join(home, "LocalAppData");
    const result = await run(["auth", "logout"], {
      token: "",
      env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: local, XDG_CONFIG_HOME: xdg },
    });
    assert.equal(result.code, 0, result.err);
    const config = process.platform === "win32" ? local : join(home, ".config");
    assert.ok((await stat(join(config, "roycomputing"))).isDirectory());
  }
});

test("cached updates are per origin and installation, including help, JSON and failed commands", async (t) => {
  const { run, origin, directory } = await fixture(t, () => [200, { orders: [] }]);
  const dir = join(directory, "roycomputing");
  await mkdir(dir);
  const file = join(dir, createHash("sha256").update(origin).digest("hex") + ".json");
  const standalone = process.env.ROY_TEST_STANDALONE === "1";
  const latest = standalone ? "9999.2.0" : "9999.1.0";
  const command = !standalone
    ? "npm install --global @roycomputing/cli@latest"
    : process.platform === "win32"
      ? 'powershell -ExecutionPolicy ByPass -c "irm https://roycomputing.com/install.ps1 | iex"'
      : "curl -fsSL https://roycomputing.com/install.sh | sh";
  const state = {
    updateChecks: {
      npm: { attemptedAt: Date.now(), latest: "9999.1.0" },
      standalone: { attemptedAt: Date.now(), latest: "9999.2.0" },
    },
  };
  await writeFile(file, JSON.stringify(state));
  for (const args of [["--help"], ["--version"], ["--json", "orders", "list"], ["unknown"]]) {
    const result = await run(args);
    assert.equal(result.code, args[0] === "unknown" ? 2 : 0, result.err);
    assert.ok(result.err.includes(`roy ${latest} is available`), result.err);
    assert.ok(result.err.includes(command), result.err);
    if (args[0] === "--json") assert.deepEqual(JSON.parse(result.out), { orders: [] });
  }
  const other = await run(["--version"], {
    env: { ROYCOMPUTING_API_URL: "https://other.example.test" },
  });
  assert.equal(other.err, "");
  const installed = other.out.trim();
  state.updateChecks[standalone ? "standalone" : "npm"].latest = installed;
  await writeFile(file, JSON.stringify(state));
  assert.equal((await run(["--version"])).err, "");
  const version = await run(["version"]);
  assert.equal(version.code, 0, version.err);
  assert.equal(version.out.trim(), installed);
  assert.equal(version.err, `Install type: ${standalone ? "standalone" : "npm"}\n`);
});

test(
  "update checks wait a day on first use, retry failures after five minutes and allow explicit checks",
  {
    skip:
      process.env.ROY_TEST_STANDALONE === "1" &&
      "uses Node's test preload to mock the npm registry",
  },
  async (t) => {
    let registryStatus = 503;
    const { run, directory, origin, requests } = await fixture(t, async ({ path, auth }) => {
      if (path === "/fixture/npm-latest") {
        assert.equal(auth, undefined);
        if (registryStatus === "timeout") {
          await new Promise((resolve) => setTimeout(resolve, 2500));
          return [200, { version: "9999.11.0" }];
        }
        return [registryStatus, { version: "9999.10.0" }];
      }
      return [200, { orders: [] }];
    });
    const day = 24 * 60 * 60_000;
    const retry = 5 * 60_000;
    const firstLaunch = Date.now() - 4 * day;
    const env = {
      NODE_OPTIONS:
        "--import=" + new URL("./fixtures/mock-update-service.mjs", import.meta.url).href,
      ROY_TEST_TTY: "1",
      ROY_TEST_NOW: String(firstLaunch),
    };
    const at = (elapsed) => {
      env.ROY_TEST_NOW = String(firstLaunch + elapsed);
    };
    const call = (args) => run(args, { env });
    const checks = () => requests.filter((r) => r.path === "/fixture/npm-latest").length;
    const file = join(
      directory,
      "roycomputing",
      createHash("sha256").update(origin).digest("hex") + ".json",
    );
    const orders = ["orders", "list"];
    const first = await call(orders);
    assert.equal(first.code, 0, first.err);
    assert.equal(first.err, "");
    const initial = JSON.parse(await readFile(file, "utf8"));
    assert.equal(initial.updateChecks.npm.attemptedAt, firstLaunch);
    assert.equal(checks(), 0);
    // An existing cache can also be missing its timestamp. A local command starts the clock.
    delete initial.updateChecks.npm.attemptedAt;
    await writeFile(file, JSON.stringify(initial));
    await call(["--help"]);
    assert.equal(
      JSON.parse(await readFile(file, "utf8")).updateChecks.npm.attemptedAt,
      firstLaunch,
    );
    at(day - 1);
    await call(orders);
    assert.equal(checks(), 0);
    at(day);
    await call(["--json", ...orders]);
    await call(["--help"]);
    await run(orders, { env: { ...env, ROY_TEST_TTY: "0" } });
    assert.equal(checks(), 0);
    const unavailable = await call(orders);
    assert.equal(unavailable.code, 0);
    assert.equal(unavailable.out, first.out);
    assert.equal(unavailable.err, "");
    assert.equal(checks(), 1);
    at(day + retry - 1);
    await call(orders);
    assert.equal(checks(), 1);
    at(day + retry);
    registryStatus = 200;
    const results = await Promise.all([call(orders), call(orders)]);
    for (const result of results) {
      assert.equal(result.code, 0, result.err);
      assert.match(result.err, /9999\.10\.0 is available/);
    }
    assert.equal(checks(), 2);
    at(2 * day + retry - 1);
    await call(orders);
    assert.equal(checks(), 2);
    at(2 * day + retry);
    registryStatus = "timeout";
    for (let i = 0; i < 2; i++) {
      const offline = await call(orders);
      assert.equal(offline.code, 0, offline.err);
      assert.match(offline.err, /9999\.10\.0 is available/);
      assert.match(offline.err, /npm install --global @roycomputing\/cli@latest/);
    }
    assert.equal(checks(), 3);
    at(2 * day + 2 * retry - 1);
    registryStatus = 503;
    const failed = await call(["version", "--check"]);
    assert.equal(failed.code, 1);
    const diagnostics =
      "Install type: npm\nUpdate check URL: https://registry.npmjs.org/@roycomputing%2Fcli/latest\n";
    assert.ok(failed.err.startsWith(diagnostics), failed.err);
    assert.match(failed.err, /HTTP 503/);
    assert.equal(checks(), 4);
    // A failed explicit check also resets the automatic retry deadline.
    at(2 * day + 2 * retry);
    await call(orders);
    assert.equal(checks(), 4);
    registryStatus = 200;
    const forced = await call(["--json", "version", "--check"]);
    assert.equal(forced.code, 0, forced.err);
    assert.equal(forced.err, diagnostics);
    assert.equal(
      JSON.parse(forced.out).updateCommand,
      "npm install --global @roycomputing/cli@latest",
    );
    assert.equal(checks(), 5);
    const uncached = await run(["--json", "version", "--check"], {
      env: { ...env, XDG_CONFIG_HOME: file },
    });
    assert.equal(uncached.code, 0, uncached.err);
    assert.deepEqual(JSON.parse(uncached.out), JSON.parse(forced.out));
    assert.equal(checks(), 6);
  },
);

test("commands cover every product endpoint and preserve explicit output format", async (t) => {
  const base = `/v1/computers/${id}`;
  const order = {
    id: "order_fixture",
    createdAt: "2026-01-02T23:30:00Z",
    indicativeStatusPrettyString: "Being fulfilled",
    indicativeBillingStatusPrettyString: "Active",
    cancelAtPeriodEnd: false,
    cancelAt: null,
    canceledAt: null,
    endedAt: null,
    purchase: null,
    recurring: null,
    computer: null,
  };
  const orders = [
    order,
    {
      ...order,
      id: "order_with_computer",
      indicativeStatusPrettyString: "Valid",
      purchase: { specs: server.specs, country: server.country },
      recurring: {
        amountBeforeTax: 2500,
        currency: "usd",
        interval: "monthly",
        currentPeriodStart: "2026-10-01T00:00:00Z",
        currentPeriodEnd: "2026-11-01T00:00:00Z",
      },
      computer: { id, prettyName: "Example", createdAt: observed, updatedAt: observed },
    },
  ];
  const capturedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const lastUpdate = { ...cache, snapshot: { ...snapshot, capturedAt } };
  let computerCache = lastUpdate;
  const { run, requests } = await fixture(t, ({ method, path, auth }) => {
    assert.equal(auth, "Bearer fixture-access");
    if (path === "/v1/auth/status") return [200, { userId: "user_fixture", orgId: "org_fixture" }];
    if (path === "/v1/orders") return [200, { orders }];
    if (path === base)
      return [200, { computer: { ...computer, server, stateCache: computerCache } }];
    if (path === base + "/refresh-state")
      return [200, { stateCache: lastUpdate, refreshed: true, retryAfterMs: 1000 }];
    if (path.endsWith("/ssh-keys")) return method === "GET" ? [200, { keys: [] }] : [204];
    return [202];
  });
  async function check(args, method, path, body, input) {
    const result = await run(["--json", ...args], { input });
    assert.equal(result.code, 0, result.err);
    assert.equal(result.err, "");
    const last = requests.at(-1);
    assert.equal(last.path, path);
    assert.equal(last.method, method);
    assert.deepEqual(last.body && JSON.parse(last.body), body ?? "");
    return JSON.parse(result.out);
  }
  assert.deepEqual(await check(["orders", "list"], "GET", "/v1/orders"), { orders });
  const listed = await run(["orders", "list"]);
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(
    listed.out
      .trimEnd()
      .split("\n")
      .map((line) => line.split(/ {2,}/)),
    [
      ["CREATED", "STATUS", "COMPUTER", "COMPUTER ID"],
      ["Jan 3, 07:30", "Being fulfilled", "—", "—"],
      ["Jan 3, 07:30", "Valid", "Example", id],
    ],
  );
  const beforeDetail = requests.length;
  const detail = await check(["computers", "get", id], "GET", base);
  assert.equal(detail.computer.assignedUserId, "user_fixture");
  assert.equal(detail.computer.stateCache.snapshot.capturedAt, capturedAt);
  assert.equal(
    detail.computer.stateCache.snapshot.workspaces[0].sshCommand,
    "ssh -p 2345 roy@192.0.2.1",
  );
  assert.deepEqual(
    requests.slice(beforeDetail).map((r) => r.path),
    [base],
  );
  const humanDetail = await run(["computers", "get", id]);
  assert.equal(humanDetail.code, 0, humanDetail.err);
  assert.match(humanDetail.out, /^Assigned user: user_fixture$/m);
  assert.match(humanDetail.out, /^Workspaces \(updated 3 hours ago\)$/m);
  assert.match(humanDetail.out, /website\s+Running\s+—\s+ssh -p 2345 roy@192\.0\.2\.1/);
  computerCache = { ...cache, snapshot: { ...snapshot, workspaces: [] } };
  assert.match((await run(["computers", "get", id])).out, /^No workspaces\.$/m);
  computerCache = null;
  assert.match(
    (await run(["computers", "get", id])).out,
    /Workspace list unavailable.*roy workspaces list/,
  );
  await check(["computers", "reinstall", id], "POST", base + "/start-installation", {
    timezone: "Asia/Taipei",
  });
  const created = await check(
    ["workspaces", "create", "website", ...target],
    "POST",
    base + "/workspaces",
    { name: "website", timezone: "Asia/Taipei" },
  );
  assert.equal(created.status, "accepted");
  for (const verb of ["start", "stop", "delete"]) {
    await check(
      ["workspaces", verb, "website", ...target],
      verb === "delete" ? "DELETE" : "POST",
      base + "/workspaces/website" + (verb === "delete" ? "" : "/" + verb),
    );
  }
  const beforeList = requests.length;
  const list = await run(["workspaces", "list", ...target]);
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /SSH COMMAND/);
  assert.match(list.out, /^Last updated 3 hours ago$/m);
  assert.match(list.out, /website\s+Running\s+—\s+ssh -p 2345 roy@192\.0\.2\.1/);
  assert.deepEqual(
    requests.slice(beforeList).map(({ method, path }) => [method, path]),
    [
      ["POST", base + "/refresh-state"],
      ["GET", base],
    ],
  );
  for (const name of [null, "website"]) {
    const path = base + (name ? "/workspaces/website/ssh-keys" : "/ssh-keys");
    const args = name ? [name, ...target] : [id];
    const group = name ? "workspaces" : "computers";
    await check([group, "ssh-keys", "list", ...args], "GET", path);
    await check(
      [group, "ssh-keys", "add", ...args, "--key-file", "-", "--comment", "public"],
      "POST",
      path,
      { key: publicKey, comment: "public" },
      publicKey + " original comment\n",
    );
    await check(
      [group, "ssh-keys", "remove", ...args, "--key-file", "-"],
      "DELETE",
      path,
      { key: publicKey },
      publicKey + " a different comment\n",
    );
  }
});

test("SSH key files and stdin supply the add comment separately from the key", async (t) => {
  const { run, requests, directory } = await fixture(t, () => [204]);
  const file = join(directory, "fixture.pub");
  const comment = "Fixture laptop  🦊";
  await writeFile(file, publicKey.replace(" ", "\t") + "\t" + comment + "\r\n");
  for (const [verb, options, body] of [
    ["add", ["--key-file", file], { key: publicKey, comment }],
    ["add", ["--key-file", file, "--comment", ""], { key: publicKey, comment: "" }],
    ["add", ["--key-file", "-"], { key: publicKey, comment: "" }],
    ["remove", ["--key-file", file], { key: publicKey }],
  ]) {
    const result = await run(["computers", "ssh-keys", verb, id, ...options], { input: publicKey });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(JSON.parse(requests.at(-1).body), body);
  }
});

test("computers get displays host SSH, dashboard, and hardware with location", async (t) => {
  const specs = structuredClone(server.specs);
  const { run } = await fixture(t, () => [
    200,
    {
      computer: {
        ...computer,
        assignedUserId: null,
        server: { ...server, specs },
        stateCache: cache,
      },
    },
  ]);
  for (const [bareMetal, cores, threads, diskType, diskInterface, label] of [
    [true, 8, 16, "ssd", "nvme", "Bare-metal 8 cores, 16 threads, 16 GB RAM, 100 GB NVMe SSD"],
    [false, 1, 1, "ssd", "sata", "1 vCPU, 1 thread, 16 GB RAM, 100 GB SATA SSD"],
    [false, 4, null, "ssd", "nvme", "4 vCPUs, 16 GB RAM, 100 GB NVMe SSD"],
    [true, null, null, "hdd", "sas", "Bare-metal 16 GB RAM, 100 GB SAS HDD"],
    [false, null, 8, "ssd", "sata", "8 threads, 16 GB RAM, 100 GB SATA SSD"],
  ]) {
    specs.isBareMetal = bareMetal;
    specs.cpu.cores = cores;
    specs.cpu.threads = threads;
    specs.diskType = diskType;
    specs.diskInterface = diskInterface;
    const result = await run(["computers", "get", id]);
    assert.equal(result.code, 0, result.err);
    const lines = result.out.split("\n");
    assert.ok(lines.includes(`Computer SSH (host): ssh -p 2999 roy@${server.ipv4}`));
    assert.ok(lines.includes(`Computer dashboard: https://app.roycomputing.com/${id}`));
    assert.ok(lines.includes(`Hardware: ${label} (${server.country})`));
    assert.doesNotMatch(result.out, /^Location:/m);
  }
});

test("computer lists default to your assignments and suggest --all only when it adds results", async (t) => {
  const other = { ...computer, id: "comp_bB3dE5gH7jK", assignedUserId: "user_other" };
  const unassigned = { ...computer, id: "comp_cB3dE5gH7jK", assignedUserId: null };
  let computers = [computer, other, unassigned];
  const { run, requests } = await fixture(t, ({ path }) => {
    if (path === "/v1/computers?assigned=me") {
      return [200, { computers: computers.filter((row) => row.assignedUserId === "user_fixture") }];
    }
    if (path === "/v1/computers") return [200, { computers }];
    assert.equal(path, "/v1/auth/status");
    return [200, { userId: "user_fixture", orgId: "org_fixture" }];
  });
  async function list(...args) {
    const result = await run(["computers", "list", ...args]);
    assert.equal(result.code, 0, result.err);
    return result;
  }
  const mine = await list();
  assert.match(mine.out, /ID\s+NAME\s+ASSIGNED USER/);
  assert.match(mine.out, /Example\s+user_fixture$/m);
  assert.doesNotMatch(mine.out, /user_other|Unassigned/);
  const beforeMine = requests.length;
  assert.deepEqual(JSON.parse((await list("--json")).out), { computers: [computer] });
  assert.deepEqual(
    requests.slice(beforeMine).map((req) => req.path),
    ["/v1/computers?assigned=me"],
  );
  const all = await list("--all");
  assert.match(all.out, /Example\s+user_fixture$/m);
  assert.match(all.out, /Example\s+user_other$/m);
  assert.match(all.out, /Example\s+Unassigned$/m);
  const before = requests.length;
  assert.deepEqual(JSON.parse((await list("--all", "--json")).out), { computers });
  assert.deepEqual(
    requests.slice(before).map((r) => r.path),
    ["/v1/computers"],
  );

  computers = [other, unassigned];
  assert.match((await list()).out, /roy computers list --all/);
  const beforeEmpty = requests.length;
  const emptyMine = await list("--json");
  assert.deepEqual(
    requests.slice(beforeEmpty).map((req) => req.path),
    ["/v1/computers?assigned=me", "/v1/computers"],
  );
  assert.deepEqual(JSON.parse(emptyMine.out), { computers: [] });
  assert.match(emptyMine.err, /roy computers list --all/);
  computers = [];
  const empty = await list();
  assert.equal(empty.out.trim(), "No computers.");
  assert.equal(empty.err, "");
  assert.equal((await list("--json")).err, "");
});

test("omitted computer IDs resolve a sole assignment and cache it per saved login", async (t) => {
  const secondId = "comp_bB3dE5gH7jK";
  let rows = [];
  let discoveries = 0;
  const { run, requests, origin, directory } = await fixture(t, ({ path }) => {
    if (path === "/v1/computers?assigned=me") {
      discoveries++;
      return [200, { computers: rows }];
    }
    if (path === `/v1/computers/${id}/refresh-state`)
      return [200, { stateCache: cache, refreshed: true, retryAfterMs: 1000 }];
    if (path === `/v1/computers/${secondId}/ssh-keys`) return [200, { keys: [] }];
    if (path === `/v1/computers/${id}`)
      return [200, { computer: { ...computer, server, stateCache: cache } }];
    if (path === `/v1/computers/${id}/workspaces`) return [202];
    throw new Error("Unexpected route");
  });
  const dir = join(directory, "roycomputing");
  await mkdir(dir);
  const file = join(dir, createHash("sha256").update(origin).digest("hex") + ".json");
  await writeFile(
    file,
    JSON.stringify({
      accessToken: "saved-token",
      refreshToken: "refresh",
      expiresAt: Date.now() + 3600_000,
      tokenEndpoint: origin + "/token",
      clientId: "public-client",
      profile: { userId: "user_fixture", orgId: "org_fixture" },
    }),
  );
  const saved = (...args) => run(["--json", ...args], { token: "" });
  const none = await saved("workspaces", "create", "site");
  assert.equal(none.code, 1);
  assert.match(none.err, /No active computer is assigned to you/);
  assert.equal(none.out, "");
  rows = [computer, { ...computer, id: secondId }];
  const ambiguous = await saved("workspaces", "create", "site");
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.err, /More than one.*--computer <id>.*roy computers list/);
  const positional = await saved("computers", "get");
  assert.equal(positional.code, 1);
  assert.match(positional.err, /roy computers get <id>/);
  assert.ok(requests.every((req) => req.method === "GET"));

  rows = [computer];
  const before = discoveries;
  const results = await Promise.all([saved("workspaces", "list"), saved("computers", "get")]);
  for (const result of results) assert.equal(result.code, 0, result.err);
  assert.equal(discoveries, before + 1);
  rows = [];
  const explicit = await saved("computers", "ssh-keys", "list", secondId);
  assert.equal(explicit.code, 0, explicit.err);
  assert.equal(requests.at(-1).path, `/v1/computers/${secondId}/ssh-keys`);
  const create = await saved("workspaces", "create", "site");
  assert.equal(create.code, 0, create.err);
  assert.equal(JSON.parse(create.out).computer, id);
  assert.equal(discoveries, before + 1);
  const external = await run(["workspaces", "list"]);
  assert.equal(external.code, 1);
  assert.match(external.err, /No active computer/);

  const login = JSON.parse(await readFile(file, "utf8"));
  login.soleComputer.checkedAt = Date.now() - 300_001;
  await writeFile(file, JSON.stringify(login));
  rows = [{ ...computer, id: secondId }];
  const newTarget = await saved("computers", "ssh-keys", "list");
  assert.equal(newTarget.code, 0, newTarget.err);
  assert.equal(requests.at(-1).path, `/v1/computers/${secondId}/ssh-keys`);
});

test("errors stay on stderr, invalid targets and private key inputs never reach the API", async (t) => {
  const { run, requests } = await fixture(t, () => [503, { error: "Service unavailable" }]);
  const error = await run(["workspaces", "create", "website", ...target, "--json"]);
  assert.equal(error.code, 1);
  assert.equal(error.out, "");
  assert.match(error.err, /HTTP 503.*roy workspaces list/);
  assert.equal(requests.length, 1);
  assert.equal((await run(["workspaces", "delete", "..", ...target])).code, 2);
  for (const input of [
    "-----BEGIN PRIVATE KEY-----\nfixture",
    publicKey + "\n" + publicKey + "\n",
    "restrict " + publicKey + "\n",
  ]) {
    const invalid = await run(["computers", "ssh-keys", "add", id, "--key-file", "-"], { input });
    assert.equal(invalid.code, 1);
    assert.match(invalid.err, /Expected one OpenSSH public key/);
  }
  const isolated = await run(["computers", "list"], {
    tokenOrigin: "https://api.roycomputing.com",
  });
  assert.equal(isolated.code, 1);
  assert.equal(requests.length, 1);
});

test("device approval, concurrent refresh, verified identity and logout", async (t) => {
  let pingUnavailable = false;
  let rotations = 0;
  let profileRequests = 0;
  let denyStatus = false;
  let denyDeviceLogin = false;
  let profileUnavailable = false;
  const ids = { userId: "user_fixture", orgId: "org_fixture" };
  let fields = {
    firstName: "Alex",
    lastName: "Lee",
    email: "alex@example.test",
    orgName: "Example Org",
  };
  async function onPing({ auth, method, userAgent, body }) {
    assert.equal(method, "POST");
    assert.equal(body, "");
    assert.equal(userAgent, `roy-cli/${pkg.version} (${process.platform}; ${process.arch})`);
    if (auth === "Bearer access-one") {
      assert.equal(JSON.parse(await readFile(join(dir, file), "utf8")).accessToken, "access-one");
    }
    return pings.length === 1 || pingUnavailable ? [503, {}] : [204];
  }
  function onRequest(call, base) {
    const { path, auth, body } = call;
    if (path === "/v1/auth/cli-config") return [200, { issuer: base, clientId: "public-client" }];
    if (path === "/.well-known/oauth-authorization-server")
      return [
        200,
        {
          issuer: base,
          device_authorization_endpoint: base + "/device",
          token_endpoint: base + "/token",
          revocation_endpoint: base + "/revoke",
        },
      ];
    const form = new URLSearchParams(body);
    if (path === "/device") {
      assert.equal(form.get("client_id"), "public-client");
      assert.equal(form.get("scope"), "user:org:read offline_access profile email");
      return [
        200,
        {
          device_code: "private-device",
          user_code: "AB-CD",
          verification_uri: base + "/approve",
          verification_uri_complete: base + "/approve?code=AB-CD",
          expires_in: 120,
          interval: 1,
        },
      ];
    }
    if (path === "/token") {
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "private-refresh");
        rotations++;
        return [
          200,
          {
            access_token: "access-two",
            refresh_token: "refresh-two",
            expires_in: 300,
            token_type: "Bearer",
          },
        ];
      }
      assert.equal(form.get("device_code"), "private-device");
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
      if (denyDeviceLogin) return [400, { error: "access_denied" }];
      return [
        200,
        {
          access_token: "access-one",
          refresh_token: "private-refresh",
          expires_in: 10,
          token_type: "Bearer",
        },
      ];
    }
    if (path === "/revoke") {
      assert.equal(form.get("token"), "refresh-two");
      return [200, {}];
    }
    if (path === "/v1/computers?assigned=me") return [200, { computers: [computer] }];
    if (auth === "Bearer fixture-access") {
      assert.equal(path, "/v1/auth/status");
      return [200, { userId: "user_env", orgId: "org_env" }];
    }
    assert.equal(auth, rotations ? "Bearer access-two" : "Bearer access-one");
    if (path === "/v1/auth/status?profile=true") {
      profileRequests++;
      return profileUnavailable
        ? [503, { error: "Profile unavailable" }]
        : [200, { ...ids, ...fields }];
    }
    assert.equal(path, "/v1/auth/status");
    return denyStatus ? [403, { error: "Membership required" }] : [200, ids];
  }
  const { run, requests, pings, origin, directory } = await fixture(t, onRequest, onPing);
  const dir = join(directory, "roycomputing");
  const file = createHash("sha256").update(origin).digest("hex") + ".json";
  const checked = { attemptedAt: Date.now(), latest: "0.0.0" };
  const updateState = {
    updateChecks: { npm: checked, standalone: checked },
    lastBackgroundPingAttemptAt: 1,
  };
  await mkdir(dir);
  await writeFile(join(dir, file), JSON.stringify(updateState));
  const saved = { token: "" };
  const login = await run(["auth", "login"], saved);
  assert.equal(login.code, 0, login.err);
  assert.equal(pings.length, 2);
  assert.doesNotMatch(login.err, /CLI ping could not be recorded/);
  assert.equal(login.out.trim(), "Signed in as Alex Lee (alex@example.test) in Example Org.");
  assert.doesNotMatch(login.err, /replace that sign-in/);
  assert.match(login.err, /approve\?code=AB-CD/);
  assert.doesNotMatch(login.err + login.out, /private-device|private-refresh|access-one/);
  assert.deepEqual(await readdir(dir), [file]);
  if (process.platform !== "win32") {
    assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
  }
  denyDeviceLogin = true;
  const repeat = await run(["auth", "login", "--json"], saved);
  assert.equal(repeat.code, 1);
  assert.equal(repeat.out, "");
  assert.ok(
    repeat.err.startsWith(
      "Currently signed in as Alex Lee (alex@example.test) in Example Org. Completing this login will replace that sign-in.\nOpen ",
    ),
    repeat.err,
  );
  denyDeviceLogin = false;
  const statuses = await Promise.all([
    run(["auth", "status", "--json"], saved),
    run(["auth", "status"], saved),
  ]);
  for (const result of statuses) assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(statuses[0].out), {
    ...ids,
    ...fields,
    api: origin,
  });
  assert.match(statuses[1].out, /^User: Alex Lee \(alex@example\.test\)$/m);
  assert.equal(rotations, 1);
  assert.equal(profileRequests, 1);
  assert.deepEqual(
    pings.map((ping) => ping.auth),
    ["Bearer access-one", "Bearer access-one", "Bearer access-two", "Bearer access-two"],
  );
  assert.equal(JSON.parse(await readFile(join(dir, file), "utf8")).lastBackgroundPingAttemptAt, 1);

  async function expireProfile() {
    const path = join(dir, file);
    const login = JSON.parse(await readFile(path, "utf8"));
    login.profileAttemptAt = Date.now() - 300_001;
    await writeFile(path, JSON.stringify(login));
  }
  const list = () => run(["computers", "list"], saved);
  const before = requests.length;
  assert.match((await list()).out, /Alex Lee \(alex@example\.test\)/);
  assert.deepEqual(
    requests.slice(before).map((r) => r.path),
    ["/v1/computers?assigned=me"],
  );
  assert.equal(pings.length, 5);
  updateState.lastBackgroundPingAttemptAt = JSON.parse(
    await readFile(join(dir, file), "utf8"),
  ).lastBackgroundPingAttemptAt;
  assert.ok(updateState.lastBackgroundPingAttemptAt > 1);
  await expireProfile();
  fields = { lastName: "Rivera", orgName: "Renamed Org" };
  const concurrent = await Promise.all([list(), list(), list()]);
  for (const result of concurrent) assert.match(result.out, /Example\s+Rivera$/m, result.err);
  assert.equal(profileRequests, 2);

  await expireProfile();
  profileUnavailable = true;
  assert.match((await list()).out, /Example\s+Rivera$/m);
  assert.match((await list()).out, /Example\s+Rivera$/m);
  assert.equal(profileRequests, 3);
  denyStatus = true;
  assert.equal((await run(["auth", "status"], saved)).code, 1);
  denyStatus = false;
  const external = await run(["auth", "status", "--json"]);
  assert.deepEqual(JSON.parse(external.out), { userId: "user_env", orgId: "org_env", api: origin });
  ids.orgId = "org_different";
  const switched = await run(["auth", "status"], saved);
  assert.match(switched.out, /^User: user_fixture$/m);
  assert.match(switched.out, /^Organization: org_different$/m);
  assert.equal((await run(["auth", "logout"], saved)).code, 0);
  assert.deepEqual(JSON.parse(await readFile(join(dir, file), "utf8")), updateState);
  assert.equal(requests.at(-1).path, "/revoke");
  assert.equal((await run(["auth", "status"], saved)).code, 1);
  assert.equal(pings.length, 7);

  pingUnavailable = true;
  rotations = 0;
  profileUnavailable = false;
  await writeFile(join(dir, file), "{");
  const loginWithFailedPing = await run(["auth", "login", "--json"], saved);
  assert.equal(loginWithFailedPing.code, 0, loginWithFailedPing.err);
  assert.doesNotMatch(loginWithFailedPing.err, /replace that sign-in/);
  assert.equal(pings.length, 10);
  assert.match(
    loginWithFailedPing.err,
    /Credentials saved, but the CLI ping could not be recorded/,
  );
  assert.deepEqual(JSON.parse(loginWithFailedPing.out), { ...ids, ...fields, api: origin });
  assert.equal((await run(["auth", "status"], saved)).code, 0);
});

test("listing a named workspace waits for an SSH address, respects cooldown, and excludes the computer SSH port", async (t) => {
  let count = 0;
  let first;
  let available = true;
  const { run, requests } = await fixture(t, ({ path }) => {
    if (path.endsWith("/refresh-state")) {
      count++;
      const item = structuredClone(snapshot.workspaces[0]);
      if (count === 1) {
        first = Date.now();
        item.config = { "user.roycomputing.is-marked-as": "creating" };
      } else if (!available) {
        item.devices.ssh.listen = "tcp:0.0.0.0:2999";
      } else {
        assert.ok(Date.now() - first >= 1100);
      }
      return [
        200,
        {
          refreshed: true,
          retryAfterMs: 1100,
          stateCache: {
            ...cache,
            snapshot: {
              ...snapshot,
              workspaces: [item, { ...item, name: "other", status: "Stopped" }],
            },
          },
        },
      ];
    }
    return [200, { computer: { ...computer, server, stateCache: cache } }];
  });
  const ready = await run(["workspaces", "list", "website", ...target, "--wait", "10", "--json"]);
  assert.equal(ready.code, 0, ready.err);
  assert.deepEqual(JSON.parse(ready.out), {
    workspaces: [{ ...snapshot.workspaces[0], sshCommand: "ssh -p 2345 roy@192.0.2.1" }],
    updatedAt: observed,
  });
  assert.equal(count, 2);
  available = false;
  const before = requests.length;
  const unavailable = await run(["workspaces", "list", ...target, "--json"]);
  assert.equal(unavailable.code, 0, unavailable.err);
  assert.deepEqual(
    JSON.parse(unavailable.out).workspaces.map((c) => [c.name, c.sshCommand]),
    [
      ["website", null],
      ["other", null],
    ],
  );
  assert.equal(requests.length, before + 1);
  const timeout = await run(["workspaces", "list", "website", ...target, "--wait", "1"]);
  assert.equal(timeout.code, 1);
  assert.match(timeout.err, /No SSH address available for website yet/);
  const missing = await run(["workspaces", "list", ...target, "--wait", "1"]);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /Specify the workspace/);
});

test("waiting for a workspace lets it appear and reports what the last list showed at timeout", async (t) => {
  let polls = 0;
  let retryAfterMs = 1000;
  let nextSnapshot = () => (polls === 1 ? { ...snapshot, workspaces: [] } : snapshot);
  const { run } = await fixture(t, ({ path }) => {
    if (path.endsWith("/refresh-state")) {
      polls++;
      return [
        200,
        {
          refreshed: true,
          retryAfterMs,
          stateCache: { ...cache, snapshot: nextSnapshot() },
        },
      ];
    }
    return [200, { computer: { ...computer, server, stateCache: cache } }];
  });
  const args = ["workspaces", "list", "website", ...target, "--wait"];
  const ready = await run([...args, "10"]);
  assert.equal(ready.code, 0, ready.err);
  assert.match(ready.out, /ssh -p 2345/);
  assert.equal(polls, 2);

  retryAfterMs = 60_000;
  nextSnapshot = () => ({
    ...snapshot,
    workspaces: [{ ...snapshot.workspaces[0], name: "other" }],
  });
  const started = Date.now();
  const absent = await run([...args, "1"]);
  assert.equal(absent.code, 1);
  assert.match(
    absent.err,
    /No workspace named website in the latest list\. Check with roy workspaces list --computer/,
  );
  assert.ok(Date.now() - started >= 1000);
  assert.equal(polls, 3);

  nextSnapshot = () => null;
  const unknown = await run([...args, "1"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /Workspace list unavailable/);
});

test("SSH-key listings show the file modification time only when available", async (t) => {
  const lastModifiedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const keys = [];
  const { run } = await fixture(t, ({ path }) => [
    200,
    path.includes("/workspaces/") ? { keys: [] } : { keys, lastModifiedAt },
  ]);
  const args = ["computers", "ssh-keys", "list", id];
  const host = await run(args);
  assert.equal(host.code, 0, host.err);
  assert.equal(host.out, "Last modified 3 hours ago\nNo SSH keys.\n");
  assert.deepEqual(JSON.parse((await run([...args, "--json"])).out), { keys: [], lastModifiedAt });
  keys.push({ key: publicKey, comment: "laptop", options: "" });
  const populated = await run(args);
  assert.equal(populated.code, 0, populated.err);
  assert.match(populated.out, /^Last modified 3 hours ago\nFINGERPRINT +COMMENT\n/);
  const workspaceArgs = ["workspaces", "ssh-keys", "list", "website", ...target];
  const workspace = await run(workspaceArgs);
  assert.equal(workspace.code, 0, workspace.err);
  assert.equal(workspace.out, "No SSH keys.\n");
  assert.deepEqual(JSON.parse((await run([...workspaceArgs, "--json"])).out), { keys: [] });
});

test("SSH-key fingerprints match OpenSSH and identify the exact key on the selected target", async (t) => {
  const type = "ssh-ed25519";
  function field(bytes) {
    const data = Buffer.from(bytes);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    return Buffer.concat([size, data]);
  }
  const bytes = Buffer.alloc(32, 1);
  const key = type + " " + Buffer.concat([field(type), field(bytes)]).toString("base64");
  // ssh-keygen -E sha256 -lf for the synthetic Ed25519 public key above.
  const fingerprint = "SHA256:RXm/ruZ0eTzRXKwi1AQEDynB0VgHQ2ac9KPSFdf/YnA";
  const certType = type + "-cert-v01@openssh.com";
  const certificate =
    certType +
    " " +
    Buffer.concat([field(certType), field("nonce"), field(bytes)]).toString("base64");
  const longComment = "a".repeat(28) + "🌟bc";
  const entry = { key, comment: longComment, options: "restrict" };
  let keys = [entry, { ...entry, comment: "b".repeat(30) }];
  const { run, requests } = await fixture(t, ({ method }) =>
    method === "GET" ? [200, { keys }] : [204],
  );
  const list = await run(["computers", "ssh-keys", "list", id]);
  assert.equal(list.code, 0, list.err);
  const [header, first, second] = list.out.trimEnd().split("\n");
  assert.deepEqual(header.split(/\s+/), ["FINGERPRINT", "COMMENT"]);
  assert.deepEqual(first.split(/\s+/), [fingerprint, "a".repeat(28) + "🌟…"]);
  assert.deepEqual(second.split(/\s+/), [fingerprint, "b".repeat(30)]);
  const json = await run(["computers", "ssh-keys", "list", id, "--json"]);
  assert.deepEqual(JSON.parse(json.out).keys[0], { ...entry, fingerprint });

  for (const workspace of [undefined, "website"]) {
    const args = workspace
      ? ["workspaces", "ssh-keys", "remove", workspace, ...target]
      : ["computers", "ssh-keys", "remove", id];
    args.push("--fingerprint", fingerprint);
    const path = `/v1/computers/${id}${workspace ? "/workspaces/website/ssh-keys" : "/ssh-keys"}`;
    const before = requests.length;
    const result = await run(args);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(
      requests.slice(before).map((r) => [r.method, r.path]),
      [
        ["GET", path],
        ["DELETE", path],
      ],
    );
    assert.deepEqual(JSON.parse(requests.at(-1).body), { key });
  }
  const args = ["computers", "ssh-keys", "remove", id, "--fingerprint", fingerprint];
  keys = [{ ...entry, key: certificate }];
  const cert = await run(args);
  assert.equal(cert.code, 0, cert.err);
  assert.deepEqual(JSON.parse(requests.at(-1).body), { key: certificate });
  keys.push(entry);
  const before = requests.length;
  const ambiguous = await run(args);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.err, /Different keys share.*--key-file/);
  keys = [];
  const missing = await run(args);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /No SSH key matches.*roy computers ssh-keys list/);
  for (const options of [
    [],
    ["--fingerprint", "short"],
    ["--fingerprint", fingerprint, "--key-file", "-"],
  ]) {
    assert.equal((await run(["computers", "ssh-keys", "remove", id, ...options])).code, 2);
  }
  assert.deepEqual(
    requests.slice(before).map((r) => r.method),
    ["GET", "GET"],
  );
});

test("account keys preserve saved settings by file or fingerprint and can be managed without a computer", async (t) => {
  const path = "/v1/me/saved-ssh-keys";
  const saved = new Map();
  const { run, directory, requests } = await fixture(t, (request) => {
    assert.equal(request.path, path);
    if (request.method === "GET") return [200, { keys: [...saved.values()] }];
    const entry = JSON.parse(request.body);
    if (request.method === "POST") {
      saved.set(entry.key, { ...entry, createdAt: observed, updatedAt: observed });
    } else {
      assert.equal(request.method, "DELETE");
      saved.delete(entry.key);
    }
    return [204];
  });
  const file = join(directory, "fixture.pub");
  // ECDSA fixture with base64 padding to test canonical key identity.
  const key =
    "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBBCBsXU+AvGZu8rfJuD/eA1bARYC6gh9BhP+Vs5R/cG0xjHqGM3y+AGX+cjF03fRgt5k8wbgTebD7gCKC/G7EGI=";
  await writeFile(file, key + " laptop\n");
  const account = (...args) => run(["--json", "ssh-keys", ...args]);
  const byFile = ["--key-file", file, "--account-only"];
  const first = await account("save", ...byFile);
  assert.equal(first.code, 0, first.err);
  const { fingerprint, use } = JSON.parse(first.out);
  assert.equal(use, "both-computers-and-workspaces");
  assert.equal(saved.get(key).comment, "laptop");

  const byFingerprint = ["--fingerprint", fingerprint, "--account-only"];
  const edited = await account(
    "save",
    ...byFingerprint,
    "--use",
    "workspaces",
    "--comment",
    "desk",
  );
  assert.equal(edited.code, 0, edited.err);
  await writeFile(file, key.replace(/=+$/, "") + " other comment\n");
  const reapplied = await account("save", ...byFile);
  assert.equal(reapplied.code, 0, reapplied.err);
  const list = await account("list");
  assert.deepEqual(JSON.parse(list.out).keys, [
    {
      key,
      comment: "desk",
      use: "workspaces-only",
      createdAt: observed,
      updatedAt: observed,
      fingerprint,
    },
  ]);
  assert.match((await run(["ssh-keys", "list"])).out, /workspaces\s+desk/);

  const before = requests.length;
  for (const verb of ["save", "remove"]) {
    for (const options of [
      [],
      ["--fingerprint", "invalid"],
      [...byFingerprint, "--key-file", file],
    ]) {
      assert.equal((await account(verb, ...options)).code, 2);
    }
  }
  assert.equal((await account("save", ...byFile, "--use", "invalid")).code, 2);
  assert.equal(requests.length, before);
  const removed = await account("remove", ...byFingerprint);
  assert.equal(removed.code, 0, removed.err);
  assert.equal(JSON.parse(removed.out).account, "removed");
  assert.equal(saved.size, 0);
});

test("applying account keys reports discovery and applies the intended action to each environment", async (t) => {
  const accountPath = "/v1/me/saved-ssh-keys";
  const listPath = "/v1/computers?assigned=me&excludeInstalling=true";
  const host = `/v1/computers/${id}`;
  const refreshPath = host + "/refresh-state";
  const workspace = host + "/workspaces/website/ssh-keys";
  const { run, requests } = await fixture(t, ({ method, path }) => {
    if (path === accountPath && method === "GET") return [200, { keys: [] }];
    if (path === listPath) return [200, { computers: [computer] }];
    if (path === refreshPath)
      return [200, { stateCache: cache, refreshed: false, retryAfterMs: 2000 }];
    return [204];
  });
  for (const [verb, use, hostMethod, workspaceMethod] of [
    ["save", undefined, "POST", "POST"],
    ["save", "computers", "POST", "DELETE"],
    ["save", "workspaces", "DELETE", "POST"],
    ["remove", undefined, "DELETE", "DELETE"],
  ]) {
    const before = requests.length;
    const args = ["ssh-keys", verb, "--key-file", "-"];
    if (use) args.push("--use", use);
    const result = await run(args, { input: publicKey + " laptop" });
    assert.equal(result.code, 0, result.err);
    assert.equal(result.err, "");
    assert.match(
      result.out,
      /Listing your assigned computers.*\nEligible computers: 1\.\nRefreshing workspace state on Example .*\n.*workspaces found in the cached snapshot: 1\./,
    );
    assert.match(result.out, /Targets confirmed: 2\. Failed: 0\./);
    const calls = requests.slice(before);
    assert.deepEqual(
      calls.map(({ method, path }) => [method, path]),
      [
        ...(verb === "save"
          ? [
              ["GET", accountPath],
              ["POST", accountPath],
            ]
          : [["DELETE", accountPath]]),
        ["GET", listPath],
        ["POST", refreshPath],
        [hostMethod, host + "/ssh-keys"],
        [workspaceMethod, workspace],
      ],
    );
    for (const [call, label] of [
      [calls.at(-2), `Computer Example (${id})`],
      [calls.at(-1), "/ website"],
    ]) {
      const add = call.method === "POST";
      assert.deepEqual(
        JSON.parse(call.body),
        add ? { key: publicKey, comment: "laptop" } : { key: publicKey },
      );
      assert.ok(result.out.includes(`${label}: ${add ? "adding" : "removing"} key…\n`));
      assert.ok(result.out.includes(`${label}: key ${add ? "present" : "absent"}.`));
    }
  }
});

test("partial account key application preserves confirmed changes and continues after failures", async (t) => {
  const secondId = "comp_00000000002";
  const host = `/v1/computers/${id}`;
  const second = `/v1/computers/${secondId}`;
  let failAccount = false;
  let failListing = false;
  const { run, requests } = await fixture(t, ({ path }) => {
    if (path === "/v1/me/saved-ssh-keys")
      return failAccount ? [409, { error: "Account update failed" }] : [204];
    if (path.includes("?assigned=me"))
      return failListing
        ? [503, {}]
        : [200, { computers: [computer, { ...computer, id: secondId }] }];
    if (path === host + "/refresh-state") return [503, { error: "Refresh failed" }];
    if (path === second + "/refresh-state")
      return [200, { stateCache: cache, refreshed: true, retryAfterMs: 0 }];
    if (path === second + "/ssh-keys") return [503, { error: "Computer unavailable" }];
    return [204];
  });
  const remove = () =>
    run(["ssh-keys", "remove", "--key-file", "-", "--json"], { input: publicKey });
  const partial = await remove();
  assert.equal(partial.code, 1);
  assert.match(partial.err, /Account key removed\./);
  assert.match(partial.err, /workspace discovery failed.*Refresh failed/);
  assert.match(partial.err, /retry with roy ssh-keys remove --key-file/);
  const data = JSON.parse(partial.out);
  assert.equal(data.account, "removed");
  assert.deepEqual(data.discoveryErrors, [{ computer: id, error: "HTTP 503: Refresh failed" }]);
  assert.deepEqual(data.targets, [
    { computer: id, action: "remove" },
    { computer: secondId, action: "remove", error: "HTTP 503: Computer unavailable" },
    { computer: secondId, workspace: "website", action: "remove" },
  ]);
  failListing = true;
  const listing = await remove();
  assert.equal(listing.code, 1);
  const failed = JSON.parse(listing.out);
  assert.equal(failed.account, "removed");
  assert.equal(failed.discoveryErrors.length, 1);
  assert.deepEqual(failed.targets, []);
  failAccount = true;
  const before = requests.length;
  const account = await remove();
  assert.equal(account.code, 1);
  assert.match(account.err, /Account update failed/);
  assert.equal(account.out, "");
  assert.equal(requests.length, before + 1);
});
