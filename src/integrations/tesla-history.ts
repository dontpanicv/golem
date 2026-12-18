import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const FILE = "tesla-history.sqlite";
const DAY_MS = 86_400_000;
/** A new response can still contain an old vehicle measurement. */
const FRESH_MS = 2 * 60_000;
const PARTS = ["charge", "drive", "vehicle", "climate"] as const;
type Part = (typeof PARTS)[number];
type State = "online" | "asleep" | "offline" | "unknown";

export interface HistoryVehicle {
  readonly vin: string;
  readonly state: string;
  readonly charge_state?: Record<string, unknown>;
  readonly drive_state?: Record<string, unknown>;
  readonly vehicle_state?: Record<string, unknown>;
  readonly climate_state?: Record<string, unknown>;
}

export interface HistoryQuery {
  readonly vin?: string;
  readonly from?: string;
  readonly to?: string;
  readonly afterId?: number;
  readonly limit?: number;
}

interface ObservationRow {
  id: number;
  vin: string;
  observed_at: number;
  received_at: number;
  state: State;
  detail_status: string;
  data: string;
}

interface Reading {
  sampledAt: string | null;
  status: "new" | "cached" | "missing" | "invalid";
  isFresh: boolean;
  values?: Record<string, unknown>;
}

/**
 * Append one observation from the existing non-waking keeper. Vehicle timestamps, not the poll time, identify
 * measurements. Missing timestamps never make new measurements. No coordinates or raw errors are retained.
 */
export function recordTeslaObservation(
  store: string,
  car: HistoryVehicle | null,
  observedAt: number,
  receivedAt: number,
  detail:
    | "not_requested"
    | "received"
    | "error"
    | "cache_received"
    | "cache_unavailable"
    | "cache_error",
  data?: HistoryVehicle
): void {
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const database = openHistory(store);
  try {
    database.transaction(() => {
      const vin = car?.vin ?? "";
      if (
        database
          .query("SELECT 1 FROM observation WHERE vin = ? AND observed_at = ?")
          .get(vin, observedAt)
      ) {
        return;
      }
      const readings: Partial<Record<Part, Reading>> = {};
      if (data) {
        for (const part of PARTS) {
          readings[part] = readingOf(database, vin, part, data, receivedAt);
        }
      }
      database
        .query(
          `INSERT INTO observation (vin, observed_at, received_at, state, detail_status, data)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          vin,
          observedAt,
          receivedAt,
          stateOf(car?.state),
          detail,
          JSON.stringify(readings)
        );
    })();
  } finally {
    database.close();
  }
}

/** Read only the chosen credential's local history. This does not call Tesla, including when the file is absent. */
export function readTeslaHistory(
  store: string,
  query: HistoryQuery,
  now = Date.now()
) {
  const to = query.to ? timeOf(query.to) : now;
  const from = query.from ? timeOf(query.from) : to - 3 * DAY_MS;
  const limit = query.limit ?? 500;
  const afterId = query.afterId ?? 0;
  if (from >= to || to - from > 31 * DAY_MS) {
    throw new Error("History needs a positive interval of at most 31 days.");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error("History limit must be an integer from 1 to 1000.");
  }
  if (!Number.isSafeInteger(afterId) || afterId < 0) {
    throw new Error("History afterId must be a non-negative integer.");
  }
  const empty = {
    from: iso(from),
    to: iso(to),
    retention: "All observations are kept; there is no automatic pruning.",
    sampling: {
      idleMinutes: 30,
      chargingMinutes: 5,
      note: "Point observations only. Sleep, drives, and charging between polls can be missed. Errors are not sleep.",
    },
    earliestObservedAt: null as string | null,
    latestObservedAt: null as string | null,
    nextAfterId: null as number | null,
    observations: [] as ReturnType<typeof observationOf>[],
  };
  if (!existsSync(join(store, FILE))) {
    return empty;
  }
  const database = new Database(join(store, FILE), { readonly: true });
  try {
    const vin = query.vin ?? null;
    const coverage = database
      .query<
        { first: number | null; last: number | null },
        [string | null, string | null]
      >(
        "SELECT min(observed_at) AS first, max(observed_at) AS last FROM observation WHERE (? IS NULL OR vin = ? OR vin = '')"
      )
      .get(vin, vin)!;
    const rows = database
      .query<
        ObservationRow,
        [string | null, string | null, number, number, number, number]
      >(
        `SELECT * FROM observation WHERE (? IS NULL OR vin = ? OR vin = '')
         AND observed_at >= ? AND observed_at < ? AND id > ? ORDER BY id LIMIT ?`
      )
      .all(vin, vin, from, to, afterId, limit + 1);
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      ...empty,
      earliestObservedAt: coverage.first === null ? null : iso(coverage.first),
      latestObservedAt: coverage.last === null ? null : iso(coverage.last),
      nextAfterId: more ? page.at(-1)!.id : null,
      observations: page.map(observationOf),
    };
  } finally {
    database.close();
  }
}

function openHistory(store: string): Database {
  const database = new Database(join(store, FILE), { create: true });
  database.exec(`
    CREATE TABLE IF NOT EXISTS observation (
      id INTEGER PRIMARY KEY,
      vin TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      received_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      detail_status TEXT NOT NULL,
      data TEXT NOT NULL,
      UNIQUE (vin, observed_at)
    );
    CREATE INDEX IF NOT EXISTS observation_car_time ON observation (vin, observed_at);
    CREATE INDEX IF NOT EXISTS observation_time ON observation (observed_at);
    CREATE TABLE IF NOT EXISTS measurement (
      vin TEXT NOT NULL,
      part TEXT NOT NULL,
      sampled_at INTEGER NOT NULL,
      PRIMARY KEY (vin, part, sampled_at)
    );
  `);
  return database;
}

function readingOf(
  database: Database,
  vin: string,
  part: Part,
  data: HistoryVehicle,
  receivedAt: number
): Reading {
  const fields = data[`${part}_state`];
  const timestamp = fields?.timestamp;
  if (timestamp === undefined || timestamp === null) {
    return { sampledAt: null, status: "missing", isFresh: false };
  }
  if (
    typeof timestamp !== "number" ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 1 ||
    timestamp > receivedAt + 60_000
  ) {
    return { sampledAt: null, status: "invalid", isFresh: false };
  }
  const added = database
    .query(
      "INSERT OR IGNORE INTO measurement (vin, part, sampled_at) VALUES (?, ?, ?)"
    )
    .run(vin, part, timestamp).changes;
  if (!added) {
    return { sampledAt: iso(timestamp), status: "cached", isFresh: false };
  }
  return {
    sampledAt: iso(timestamp),
    status: "new",
    isFresh: Math.abs(receivedAt - timestamp) <= FRESH_MS,
    values: valuesOf(part, fields!),
  };
}

function valuesOf(
  part: Part,
  fields: Record<string, unknown>
): Record<string, unknown> {
  const number = (name: string) => finite(fields[name]);
  const boolean = (name: string) =>
    typeof fields[name] === "boolean" ? fields[name] : null;
  const string = (name: string) =>
    typeof fields[name] === "string" ? fields[name] : null;
  switch (part) {
    case "charge":
      return {
        batteryLevel: number("battery_level"),
        chargingState: string("charging_state"),
        powerKw: number("charger_power"),
        energyAddedKwh: number("charge_energy_added"),
      };
    case "drive":
      return {
        speedKmh: kilometers(number("speed")),
        shift: string("shift_state"),
      };
    case "vehicle":
      return {
        odometerKm: kilometers(number("odometer")),
        sentryMode: boolean("sentry_mode"),
      };
    case "climate":
      return {
        on: boolean("is_climate_on"),
        preconditioning: boolean("is_preconditioning"),
      };
    default:
      throw new Error("Unknown vehicle data part.");
  }
}

function observationOf(row: ObservationRow) {
  return {
    id: row.id,
    vin: row.vin || null,
    observedAt: iso(row.observed_at),
    receivedAt: iso(row.received_at),
    state: row.state,
    detailStatus: row.detail_status,
    measurements: JSON.parse(row.data) as Partial<Record<Part, Reading>>,
  };
}

function stateOf(value: string | undefined): State {
  return value === "online" || value === "asleep" || value === "offline"
    ? value
    : "unknown";
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function kilometers(miles: number | null): number | null {
  return miles === null ? null : Math.round(miles * 1.609_344 * 10) / 10;
}

function timeOf(value: string): number {
  const time = Date.parse(value);
  if (!(Number.isFinite(time) && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value))) {
    throw new Error(
      "History times must be ISO 8601 timestamps with a time zone."
    );
  }
  return time;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}
