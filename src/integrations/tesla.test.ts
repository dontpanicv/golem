import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CarLog, Charge, Sample } from "./tesla.ts";
import { chargeStep, regionOf, teslaConnector } from "./tesla.ts";

const EU = "https://fleet-api.prd.eu.vn.cloud.tesla.com";
/** An access token of an account in Europe, as Tesla gives it: its audiences name the Fleet API of each region. */
const TOKEN = `x.${Buffer.from(
  JSON.stringify({
    aud: ["https://fleet-api.prd.na.vn.cloud.tesla.com", EU],
    ou_code: "EU",
  })
).toString("base64url")}.x`;
const VIN = "LRW3E7FS0RC000001";

function tesla(
  answer: (url: URL, init: RequestInit) => Response,
  failure?: string,
  now?: () => number
) {
  const directory = mkdtempSync(join(tmpdir(), "golem-tesla-test-"));
  const store = join(directory, "credential-1");
  const calls: URL[] = [];
  const commands: (readonly string[])[] = [];
  const connector = teslaConnector({
    binary: "tesla-control",
    directory,
    domain: "golem.example.com",
    request: (async (url: string | URL, init: RequestInit) => {
      calls.push(new URL(url));
      return answer(new URL(url), init);
    }) as unknown as typeof fetch,
    run: async (command) => {
      commands.push(command);
      if (failure) {
        throw new Error(failure);
      }
    },
    pause: async () => undefined,
    now,
  });
  const secret = JSON.stringify({ store, secret: TOKEN });
  return {
    connector,
    directory,
    store,
    calls,
    commands,
    run: (name: string, args: object) =>
      connector.tools
        .find((tool) => tool.name === name)!
        .execute(args, secret, undefined),
  };
}

test("the token's region names the Fleet API", () => {
  expect(regionOf(TOKEN)).toBe(EU);
  expect(() => regionOf("x.e30.x")).toThrow("Connect Tesla again");
});

test("all vehicle reads use server cache even when asleep; stale cached state never overrides the current state", async () => {
  let state = "asleep";
  const timestamp = Date.now() - 3_600_000;
  const fixture = tesla((url) =>
    Response.json({
      response: url.pathname.endsWith("/vehicle_data_cached")
        ? {
            vin: VIN,
            state: "online",
            charge_state: {
              timestamp,
              battery_level: 70,
              battery_range: 200,
              charging_state: "Disconnected",
            },
            climate_state: { timestamp, is_climate_on: false },
            vehicle_state: { timestamp, locked: true, odometer: 10_000 },
          }
        : [{ vin: VIN, state }],
    })
  );
  for (const next of ["asleep", "online", "offline"]) {
    state = next;
    const result = (await fixture.run("tesla_vehicle", { wake: true })) as {
      sampleTimes: object;
      freshness: object;
    };
    expect(result).toMatchObject({
      state,
      dataSource: "server_cache",
      cacheStatus: "available",
      battery: { level: 70, rangeKm: 321.9 },
      vehicle: { locked: true, odometerKm: 16_093.4 },
    });
    expect(result.sampleTimes).toMatchObject({
      charge_state: new Date(timestamp).toISOString(),
    });
    expect(result.freshness).toMatchObject({ charge_state: false });
  }
  expect(fixture.calls.map((url) => url.pathname)).toEqual(
    Array.from({ length: 3 }, () => [
      "/api/1/vehicles",
      `/api/1/vehicles/${VIN}/vehicle_data_cached`,
    ]).flat()
  );
  expect(fixture.commands).toEqual([]);
  const tool = fixture.connector.tools.find(
    (entry) => entry.name === "tesla_vehicle"
  )!;
  expect(tool.parameters).toMatchObject({ additionalProperties: false });
  expect(
    (tool.parameters as { properties: object }).properties
  ).not.toHaveProperty("wake");
});

test("a command wakes a sleeping car, then tesla-control signs it", async () => {
  const states = ["asleep", "asleep", "online"];
  const { run, calls, commands, store } = tesla((url) =>
    Response.json({
      response: url.pathname.endsWith("/wake_up")
        ? { state: "asleep" }
        : { vin: VIN, state: states.shift() },
    })
  );
  expect(
    await run("tesla_command", {
      command: "set_temperature",
      vin: VIN,
      celsius: 21,
    })
  ).toEqual({ done: true, vin: VIN });
  expect(calls.map((url) => url.pathname)).toEqual([
    `/api/1/vehicles/${VIN}`,
    `/api/1/vehicles/${VIN}/wake_up`,
    `/api/1/vehicles/${VIN}`,
    `/api/1/vehicles/${VIN}`,
  ]);
  expect(commands).toEqual([
    [
      "-vin",
      VIN,
      "-session-cache",
      join(store, "sessions.json"),
      "-token",
      TOKEN,
      "climate-set-temp",
      "21c",
    ],
  ]);
  await expect(
    run("tesla_command", { command: "charge_limit", vin: VIN })
  ).rejects.toThrow("This command needs `percent`.");
});

test("a car without Golem's key says how to add it", async () => {
  const { run } = tesla(
    () => Response.json({ response: { vin: VIN, state: "online" } }),
    "vehicle rejected request: your public key has not been paired with the vehicle"
  );
  await expect(
    run("tesla_command", { command: "climate_on", vin: VIN })
  ).rejects.toThrow("https://tesla.com/_ak/golem.example.com");
});

test("opening the car asks the person first", async () => {
  const { connector } = tesla(() => Response.json({}));
  const open = connector.tools.find((tool) => tool.name === "tesla_open")!;
  expect(await open.approval!({ action: "unlock" }, "", undefined)).toBe(
    "Unlock the Tesla"
  );
  expect(
    await open.approval!({ action: "open_frunk", vin: VIN }, "", undefined)
  ).toBe(`Open the frunk of the Tesla ${VIN}`);
});

test("the client registers Golem's domain in each region, and Golem serves its public key", async () => {
  const bodies: string[] = [];
  const { connector, directory } = tesla((url, init) => {
    bodies.push(String(init.body));
    return url.pathname.endsWith("/token")
      ? Response.json({ access_token: "partner" })
      : Response.json({ response: {} });
  });
  const secret = "ta-secret.a+b&c=d%e#f g$!*";
  await connector.registerClient!({ clientId: "app", clientSecret: secret });
  const token = new URLSearchParams(bodies[0]);
  expect(token.get("grant_type")).toBe("client_credentials");
  expect(token.get("client_secret")).toBe(secret);
  expect(token.get("audience")).toBe(EU);
  expect(bodies[1]).toBe(JSON.stringify({ domain: "golem.example.com" }));
  expect(bodies).toHaveLength(4);

  const key = connector.publicKey!();
  expect(key).toStartWith("-----BEGIN PUBLIC KEY-----");
  // Golem makes the key once.
  expect(
    readFileSync(join(directory, "tesla", "private-key.pem"), "utf8")
  ).toStartWith("-----BEGIN EC PRIVATE KEY-----");
  expect(tesla(() => Response.json({})).connector.publicKey!()).not.toBe(key);

  const refused = tesla(() =>
    Response.json(
      {
        error: "unauthorized_client",
        error_description: "Client is not allowed this grant.",
      },
      { status: 401 }
    )
  );
  await expect(
    refused.connector.registerClient!({ clientId: "app", clientSecret: "no" })
  ).rejects.toThrow(
    "Tesla refused the client ID and secret (401, unauthorized_client): Client is not allowed this grant."
  );
});

/** A look at a car that charges from a household socket: 230 V, 10 A, one phase, 2 kW as the car rounds it. */
function socket(
  minutes: number,
  energyAdded: number,
  state = "Charging"
): Sample {
  return {
    time: Date.parse("2026-10-31T10:00:00Z") + minutes * 60_000,
    state,
    batteryLevel: 40 + Math.round(energyAdded),
    energyAdded,
    volts: state === "Charging" ? 230 : 0,
    amps: state === "Charging" ? 10 : 0,
    phases: 1,
    fastCharger: false,
    latitude: 49.2,
    longitude: 16.6,
  };
}

function steps(samples: (Sample | null)[], from: CarLog = {}) {
  const charges: Charge[] = [];
  let car = from;
  for (const sample of samples) {
    const step = chargeStep(car, sample);
    ({ car } = step);
    if (step.charge) {
      charges.push(step.charge);
    }
  }
  return { car, charges };
}

test("a charge session counts the kWh into the battery, and the kWh from the wall at the ratio that it saw", () => {
  // The log first sees the car 30 minutes into the charge, after 1 kWh, and sees 2 kWh more in 60 minutes.
  const { car, charges } = steps([
    socket(30, 1),
    socket(60, 2),
    socket(90, 3),
    socket(120, 3.2, "Complete"),
  ]);
  expect(charges).toEqual([
    {
      start: "2026-10-31T10:30:00.000Z",
      end: "2026-10-31T12:00:00.000Z",
      latitude: 49.2,
      longitude: 16.6,
      startBatteryLevel: 41,
      endBatteryLevel: 43,
      batteryKwh: 3.2,
      // 2.3 kWh from the wall for 2 kWh into the battery, so 3.68 for 3.2.
      wallKwh: 3.68,
      volts: 230,
      amps: 10,
      phases: 1,
      fastCharger: false,
    },
  ]);
  expect(car.session).toBeUndefined();

  // The cable stays in, and the car charges again: it counts on from 3.2 kWh.
  const again = steps([socket(300, 3.5), socket(330, 4.5), null], car);
  expect(again.charges[0]).toMatchObject({ batteryKwh: 1.3, wallKwh: 1.49 });

  // After the cable was out, the car counts from zero.
  const unplugged = steps(
    [socket(400, 0, "Disconnected"), socket(500, 5), socket(530, 6), null],
    again.car
  );
  expect(unplugged.charges[0]).toMatchObject({ batteryKwh: 6 });
});

test("a session at a fast charger has no kWh from the wall", () => {
  const fast = (minutes: number, energyAdded: number, state = "Charging") => ({
    ...socket(minutes, energyAdded, state),
    volts: 2,
    amps: 0,
    fastCharger: true,
  });
  const { charges } = steps([
    fast(0, 1),
    fast(5, 10),
    fast(10, 20, "Complete"),
  ]);
  expect(charges[0]).toMatchObject({
    batteryKwh: 20,
    wallKwh: null,
    fastCharger: true,
  });
});

test("the charge log keeps what it sees, and gives the session that goes on", async () => {
  const { connector, store, run } = tesla((url) =>
    Response.json({
      response: url.pathname.endsWith("/vehicle_data_cached")
        ? {
            vin: VIN,
            state: "online",
            charge_state: {
              timestamp: Date.now(),
              charging_state: "Charging",
              battery_level: 50,
              charge_energy_added: 4,
              charger_voltage: 230,
              charger_actual_current: 10,
              charger_power: 2,
              charger_phases: 1,
            },
            drive_state: { latitude: 49.2, longitude: 16.6 },
          }
        : [{ vin: VIN, state: "online" }],
    })
  );
  let looked: () => void = () => undefined;
  const lookedOnce = new Promise<void>((resolve) => {
    looked = resolve;
  });
  connector.keeper!.keep(store, async () => {
    setTimeout(looked, 50);
    return TOKEN;
  });
  await lookedOnce;
  connector.keeper!.close();
  expect(await run("tesla_charges", {})).toEqual([
    expect.objectContaining({
      vin: VIN,
      ongoing: true,
      batteryKwh: 4,
      startBatteryLevel: 50,
      volts: 230,
      phases: 1,
    }),
  ]);
  expect(await run("tesla_charges", { to: "2020-01-01T00:00:00Z" })).toEqual(
    []
  );
});

/** Run one existing keeper tick, with fixture responses and no Tesla connection. */
async function keepOnce(fixture: ReturnType<typeof tesla>): Promise<void> {
  const { connector, store } = fixture;
  const previous = (await fixture.run("tesla_history", {})) as {
    observations: object[];
  };
  connector.keeper!.keep(store, async () => TOKEN);
  // Wait for this fixture's next local observation, not another scheduled tick.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(join(store, "tesla-history.sqlite"))) {
      const history = (await fixture.run("tesla_history", {})) as {
        observations: object[];
      };
      if (history.observations.length > previous.observations.length) {
        connector.keeper!.close();
        return;
      }
    }
    await Bun.sleep(5);
  }
  connector.keeper!.close();
  throw new Error("The fixture keeper did not record its first observation.");
}

test("the existing keeper records asleep and offline using only state and cache; local history needs no Fleet call", async () => {
  for (const state of ["asleep", "offline"]) {
    const fixture = tesla((url) =>
      url.pathname.endsWith("/vehicle_data_cached")
        ? Response.json({ error: "cache unavailable" }, { status: 404 })
        : Response.json({ response: [{ vin: VIN, state }] })
    );
    await keepOnce(fixture);
    const before = fixture.calls.length;
    const history = (await fixture.run("tesla_history", {})) as {
      observations: object[];
    };
    expect(history.observations).toMatchObject([
      { state, detailStatus: "cache_unavailable", measurements: {} },
    ]);
    expect(fixture.calls).toHaveLength(before);
    expect(fixture.calls.map((url) => url.pathname)).toEqual([
      "/api/1/vehicles",
      `/api/1/vehicles/${VIN}/vehicle_data_cached`,
    ]);
    expect(fixture.commands).toEqual([]);
  }
});

test("online history uses only the cache GET and timestamped charge data", async () => {
  const time = Date.now();
  const fixture = tesla(
    (url, init) => {
      expect(init.method ?? "GET").toBe("GET");
      expect(init.redirect).toBe("error");
      return Response.json({
        response: url.pathname.endsWith("/vehicle_data_cached")
          ? {
              vin: VIN,
              state: "online",
              charge_state: {
                timestamp: time,
                battery_level: 52,
                charging_state: "Charging",
                charge_energy_added: 4,
                charger_power: 2,
              },
              drive_state: { timestamp: time, speed: 0, shift_state: "P" },
              vehicle_state: {
                timestamp: time,
                odometer: 1000,
                sentry_mode: false,
              },
              climate_state: { timestamp: time, is_climate_on: false },
            }
          : [{ vin: VIN, state: "online" }],
      });
    },
    undefined,
    () => time
  );
  await keepOnce(fixture);
  const history = (await fixture.run("tesla_history", {})) as {
    observations: { measurements: { charge: object; vehicle: object } }[];
  };
  expect(history.observations[0]!.measurements.charge).toMatchObject({
    status: "new",
    isFresh: true,
    values: { batteryLevel: 52 },
  });
  expect(history.observations[0]!.measurements.vehicle).toMatchObject({
    status: "new",
    values: { sentryMode: false },
  });
  expect(fixture.calls.map((url) => url.pathname)).toEqual([
    "/api/1/vehicles",
    `/api/1/vehicles/${VIN}/vehicle_data_cached`,
  ]);
  expect(fixture.calls[1]!.search).toBe("");
  expect(await fixture.run("tesla_charges", {})).toMatchObject([
    { ongoing: true, startBatteryLevel: 52, batteryKwh: 4 },
  ]);
  expect(fixture.commands).toEqual([]);
});

test("a failed cache stays online with an error, never a fabricated asleep observation or a live fallback", async () => {
  const fixture = tesla((url) =>
    url.pathname.endsWith("/vehicle_data_cached")
      ? Response.json({ error: "fixture data unavailable" }, { status: 408 })
      : Response.json({ response: [{ vin: VIN, state: "online" }] })
  );
  await keepOnce(fixture);
  const history = (await fixture.run("tesla_history", {})) as {
    observations: object[];
  };
  expect(history.observations).toMatchObject([
    { state: "online", detailStatus: "cache_error", measurements: {} },
  ]);
  expect(fixture.calls).toHaveLength(2);
  expect(fixture.commands).toEqual([]);
});

test("a failed state listing is an account-level unknown and never calls vehicle_data or wake_up", async () => {
  const fixture = tesla(() =>
    Response.json({ error: "fixture unavailable" }, { status: 503 })
  );
  await keepOnce(fixture);
  const history = (await fixture.run("tesla_history", {})) as {
    observations: object[];
  };
  expect(history.observations).toMatchObject([
    { vin: null, state: "unknown", detailStatus: "error", measurements: {} },
  ]);
  expect(fixture.calls.map((url) => url.pathname)).toEqual(["/api/1/vehicles"]);
  expect(fixture.commands).toEqual([]);
});

test("cache misses, unsupported responses, service errors, malformed data and network failures never fall back to a live read", async () => {
  for (const failure of [
    404,
    412,
    408,
    429,
    500,
    "network",
    "malformed",
  ] as const) {
    const fixture = tesla((url) => {
      if (!url.pathname.endsWith("/vehicle_data_cached")) {
        return Response.json({ response: [{ vin: VIN, state: "online" }] });
      }
      if (failure === "network") {
        throw new TypeError("fixture network error");
      }
      if (failure === "malformed") {
        return Response.json({ response: null });
      }
      return Response.json(
        { error: "fixture cache failure" },
        { status: failure }
      );
    });
    const result = await fixture.run("tesla_vehicle", { wake: true });
    expect(result).toMatchObject({
      state: "online",
      cacheStatus: failure === 404 || failure === 412 ? "unavailable" : "error",
      lastSeen: null,
    });
    expect(fixture.calls.map((url) => url.pathname)).toEqual([
      "/api/1/vehicles",
      `/api/1/vehicles/${VIN}/vehicle_data_cached`,
    ]);
    expect(fixture.commands).toEqual([]);
  }
});

test("unsafe read paths are rejected before HTTP and every command requires the person's approval", async () => {
  const fixture = tesla(() => {
    throw new Error("No HTTP expected.");
  });
  await expect(
    fixture.run("tesla_vehicle", { vin: "TEST/vehicle_data" })
  ).rejects.toThrow("not sleep-safe");
  expect(fixture.calls).toEqual([]);
  const command = fixture.connector.tools.find(
    (entry) => entry.name === "tesla_command"
  )!;
  expect(
    await command.approval!({ command: "climate_on" }, "", undefined)
  ).toContain("can wake");
});

test("repeated and stale cache samples do not extend charge sessions; fresh samples use vehicle times and missing wall fields never claim zero wall energy", async () => {
  let now = Date.now() - 3_600_000;
  const firstTime = now;
  let sampledAt = now;
  let energy = 4;
  const fixture = tesla(
    (url) =>
      Response.json({
        response: url.pathname.endsWith("/vehicle_data_cached")
          ? {
              vin: VIN,
              state: "online",
              charge_state: {
                timestamp: sampledAt,
                charging_state: "Charging",
                charge_energy_added: energy,
                battery_level: 50 + energy,
              },
            }
          : [{ vin: VIN, state: "online" }],
      }),
    undefined,
    () => now
  );
  await keepOnce(fixture);
  now += 300_000;
  await keepOnce(fixture);
  let charges = (await fixture.run("tesla_charges", {})) as {
    start: string;
    end: string;
    batteryKwh: number;
    wallKwh: number | null;
  }[];
  expect(charges[0]).toMatchObject({
    start: new Date(firstTime).toISOString(),
    end: new Date(firstTime).toISOString(),
    batteryKwh: 4,
  });
  now += 300_000;
  sampledAt = now - 1000;
  energy = 6;
  await keepOnce(fixture);
  charges = (await fixture.run("tesla_charges", {})) as typeof charges;
  expect(charges[0]).toMatchObject({
    end: new Date(sampledAt).toISOString(),
    batteryKwh: 6,
    wallKwh: null,
  });
  const result = (await fixture.run("tesla_history", {})) as {
    observations: {
      detailStatus: string;
      measurements: { charge: { status: string; isFresh: boolean } };
    }[];
  };
  expect(result.observations.map((row) => row.detailStatus)).toEqual([
    "cache_received",
    "cache_received",
    "cache_received",
  ]);
  expect(result.observations[1]!.measurements.charge).toMatchObject({
    status: "cached",
    isFresh: false,
  });
  expect(fixture.calls).toHaveLength(6);
  expect(fixture.commands).toEqual([]);
});

test("a stale cached Charging state creates no live charge session or invented energy", async () => {
  const now = Date.now();
  const fixture = tesla(
    (url) =>
      Response.json({
        response: url.pathname.endsWith("/vehicle_data_cached")
          ? {
              vin: VIN,
              state: "online",
              charge_state: {
                timestamp: now - 3_600_000,
                charging_state: "Charging",
                charge_energy_added: 4,
                battery_level: 70,
              },
            }
          : [{ vin: VIN, state: "online" }],
      }),
    undefined,
    () => now
  );
  await keepOnce(fixture);
  expect(await fixture.run("tesla_charges", {})).toEqual([]);
  const result = (await fixture.run("tesla_history", {})) as {
    observations: { measurements: { charge: object } }[];
  };
  expect(result.observations[0]!.measurements.charge).toMatchObject({
    status: "new",
    isFresh: false,
    values: { batteryLevel: 70 },
  });
});
