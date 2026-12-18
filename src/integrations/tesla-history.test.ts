import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryVehicle } from "./tesla-history.ts";
import { readTeslaHistory, recordTeslaObservation } from "./tesla-history.ts";

const START = Date.parse("2026-01-10T10:00:00Z");
const MINUTE = 60_000;
const VIN = "TEST-CAR-1";

function storeOf() {
  return mkdtempSync(join(tmpdir(), "golem-tesla-history-test-"));
}

function dataOf(time = START, battery = 70): HistoryVehicle {
  return {
    vin: VIN,
    state: "online",
    charge_state: {
      timestamp: time,
      battery_level: battery,
      charging_state: "Disconnected",
      charger_power: 0,
    },
    drive_state: { timestamp: time, shift_state: "P", speed: 0 },
    vehicle_state: { timestamp: time, odometer: 1000, sentry_mode: false },
    climate_state: {
      timestamp: time,
      is_climate_on: false,
      is_preconditioning: false,
    },
  };
}

function history(store: string) {
  return readTeslaHistory(
    store,
    { from: "2026-01-10T09:00:00Z", to: "2026-01-11T00:00:00Z" },
    START
  );
}

test("history absent is a read-only empty result; bounds and cursors are checked before disk access", () => {
  const store = storeOf();
  expect(readTeslaHistory(store, {}, START)).toMatchObject({
    from: "2026-01-07T10:00:00.000Z",
    to: "2026-01-10T10:00:00.000Z",
    earliestObservedAt: null,
    observations: [],
  });
  expect(existsSync(join(store, "tesla-history.sqlite"))).toBe(false);
  for (const query of [
    { from: "not-a-date" },
    { from: "2026-01-09T10:00:00" },
    { from: "2025-01-01T00:00:00Z" },
    { from: "2026-01-11T00:00:00Z" },
    { limit: 0 },
    { limit: 1001 },
    { afterId: -1 },
    { afterId: 0.5 },
  ]) {
    expect(() => readTeslaHistory(store, query, START)).toThrow();
  }
});

test("sleep, offline and errors have no recycled SoC and never imply continuous sleep", () => {
  const store = storeOf();
  const car = dataOf();
  recordTeslaObservation(store, car, START, START, "received", car);
  recordTeslaObservation(
    store,
    { vin: VIN, state: "asleep" },
    START + 30 * MINUTE,
    START + 30 * MINUTE,
    "not_requested"
  );
  recordTeslaObservation(
    store,
    { vin: VIN, state: "offline" },
    START + 60 * MINUTE,
    START + 60 * MINUTE,
    "not_requested"
  );
  recordTeslaObservation(
    store,
    null,
    START + 90 * MINUTE,
    START + 90 * MINUTE,
    "error"
  );
  recordTeslaObservation(
    store,
    car,
    START + 120 * MINUTE,
    START + 120 * MINUTE,
    "error"
  );
  const result = history(store);
  expect(result.observations.map((row) => row.state)).toEqual([
    "online",
    "asleep",
    "offline",
    "unknown",
    "online",
  ]);
  for (const row of result.observations.slice(1)) {
    expect(row.measurements).toEqual({});
  }
  expect(result.observations[3]).toMatchObject({
    vin: null,
    detailStatus: "error",
  });
  expect(result.observations[4]).toMatchObject({
    state: "online",
    detailStatus: "error",
  });
  expect(result.sampling).toMatchObject({
    idleMinutes: 30,
    chargingMinutes: 5,
  });
  expect(result.sampling.note).toContain("between polls");
});

test("vehicle timestamps identify measurements and deduplicate them across database reopen and exact event retries", () => {
  const store = storeOf();
  const car = dataOf();
  recordTeslaObservation(
    store,
    car,
    START + 1000,
    START + 2000,
    "received",
    car
  );
  recordTeslaObservation(
    store,
    car,
    START + 1000,
    START + 2000,
    "received",
    car
  );
  recordTeslaObservation(
    store,
    car,
    START + 30 * MINUTE,
    START + 30 * MINUTE,
    "received",
    car
  );
  const rows = history(store).observations;
  expect(rows).toHaveLength(2);
  expect(rows[0]!.measurements.charge).toEqual({
    sampledAt: "2026-01-10T10:00:00.000Z",
    status: "new",
    isFresh: true,
    values: {
      batteryLevel: 70,
      chargingState: "Disconnected",
      powerKw: 0,
      energyAddedKwh: null,
    },
  });
  expect(rows[0]!.observedAt).toBe("2026-01-10T10:00:01.000Z");
  expect(rows[0]!.receivedAt).toBe("2026-01-10T10:00:02.000Z");
  expect(rows[1]!.measurements.charge).toEqual({
    sampledAt: "2026-01-10T10:00:00.000Z",
    status: "cached",
    isFresh: false,
  });
  expect(rows[0]!.measurements.vehicle!.values).toEqual({
    odometerKm: 1609.3,
    sentryMode: false,
  });
  expect(rows[0]!.measurements.climate!.values).toEqual({
    on: false,
    preconditioning: false,
  });
});

test("missing, invalid, old and independently cached component timestamps cannot become fresh battery readings", () => {
  const store = storeOf();
  const car = dataOf();
  const missing = {
    ...car,
    charge_state: { battery_level: 70 },
    drive_state: { timestamp: "bad" },
  };
  recordTeslaObservation(store, car, START, START, "received", missing);
  const old = {
    ...dataOf(START - 10 * MINUTE),
    vehicle_state: car.vehicle_state,
  };
  recordTeslaObservation(
    store,
    car,
    START + MINUTE,
    START + MINUTE,
    "received",
    old
  );
  const future = {
    ...car,
    charge_state: { timestamp: START + 10 * MINUTE, battery_level: 70 },
  };
  recordTeslaObservation(
    store,
    car,
    START + 2 * MINUTE,
    START + 2 * MINUTE,
    "received",
    future
  );
  const rows = history(store).observations;
  expect(rows[0]!.measurements.charge).toMatchObject({
    status: "missing",
    sampledAt: null,
    isFresh: false,
  });
  expect(rows[0]!.measurements.drive).toMatchObject({
    status: "invalid",
    sampledAt: null,
    isFresh: false,
  });
  expect(rows[1]!.measurements.charge).toMatchObject({
    status: "new",
    sampledAt: "2026-01-10T09:50:00.000Z",
    isFresh: false,
  });
  expect(rows[1]!.measurements.vehicle).toMatchObject({
    status: "cached",
    isFresh: false,
  });
  expect(rows[2]!.measurements.charge).toMatchObject({
    status: "invalid",
    isFresh: false,
  });
});

test("fresh data retains the evidence for drives, charging and parked samples without classifying gaps", () => {
  const store = storeOf();
  const start = dataOf();
  const driving = {
    ...dataOf(START + 60 * MINUTE, 65),
    drive_state: {
      timestamp: START + 60 * MINUTE,
      shift_state: "D",
      speed: 20,
    },
    vehicle_state: {
      timestamp: START + 60 * MINUTE,
      odometer: 1010,
      sentry_mode: false,
    },
  };
  const charging = {
    ...dataOf(START + 120 * MINUTE, 75),
    charge_state: {
      timestamp: START + 120 * MINUTE,
      charging_state: "Charging",
      battery_level: 75,
      charger_power: 11,
    },
  };
  for (const [index, car] of [start, driving, charging].entries()) {
    // Poll receipt is 20 seconds after the measurement; use the measurement's time for any battery comparison.
    const time = START + index * 60 * MINUTE;
    recordTeslaObservation(
      store,
      car,
      time + 10_000,
      time + 20_000,
      "received",
      car
    );
  }
  const rows = history(store).observations;
  expect(rows[1]!.measurements.drive!.values).toEqual({
    speedKmh: 32.2,
    shift: "D",
  });
  expect(rows[1]!.measurements.vehicle!.values!.odometerKm).toBe(1625.4);
  expect(rows[2]!.measurements.charge!.values!.chargingState).toBe("Charging");
  const first = rows[0]!.measurements.charge!;
  const second = rows[1]!.measurements.charge!;
  const change =
    Number(second.values!.batteryLevel) - Number(first.values!.batteryLevel);
  const hours =
    (Date.parse(second.sampledAt!) - Date.parse(first.sampledAt!)) / 3_600_000;
  expect(change).toBe(-5);
  expect(hours).toBe(1);
  expect((change * 24) / hours).toBe(-120);
  // This is a drive, not a parked-drain estimate. The history returns raw evidence, not an idle-loss claim.
});

test("bounded pages are complete, include account-wide errors, isolate cars and do not prune older history", () => {
  const store = storeOf();
  const car = dataOf();
  recordTeslaObservation(store, car, START, START, "received", car);
  recordTeslaObservation(
    store,
    { vin: "TEST-CAR-2", state: "offline" },
    START + MINUTE,
    START + MINUTE,
    "not_requested"
  );
  recordTeslaObservation(
    store,
    null,
    START + 2 * MINUTE,
    START + 2 * MINUTE,
    "error"
  );
  recordTeslaObservation(
    store,
    { vin: VIN, state: "asleep" },
    START + 3 * MINUTE,
    START + 3 * MINUTE,
    "not_requested"
  );
  const range = {
    vin: VIN,
    from: "2026-01-10T11:00:00+01:00",
    to: "2026-01-10T10:03:00Z",
    limit: 1,
  };
  const first = readTeslaHistory(store, range);
  const second = readTeslaHistory(store, {
    ...range,
    afterId: first.nextAfterId!,
  });
  expect(first.observations.map((row) => row.vin)).toEqual([VIN]);
  expect(second.observations.map((row) => row.vin)).toEqual([null]);
  expect(second.nextAfterId).toBeNull();
  expect(first.earliestObservedAt).toBe("2026-01-10T10:00:00.000Z");
  expect(first.latestObservedAt).toBe("2026-01-10T10:03:00.000Z");
  expect(history(store).observations).toHaveLength(4);
  expect(history(store).retention).toContain("no automatic pruning");
  const otherStore = storeOf();
  expect(history(otherStore).observations).toEqual([]);
});
