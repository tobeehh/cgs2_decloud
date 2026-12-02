/**
 * Reads the latest air-quality sample from QingSnow2App's SQLite history DB.
 *
 * We do not touch the sensors directly - QingSnow2App owns them and writes a
 * fresh row into `table_host_cache_data` every ~60s. We just tail that table,
 * read-only, via the device's own `sqlite3` binary (v3.21, no -json mode).
 *
 * `table_host_cache_data` is QingSnow2App's *upload* cache: on a device that
 * still has internet access, it gets drained (rows deleted) as soon as a
 * cloud sync succeeds, so it is empty most of the time. The per-metric
 * `table_<name>_data` tables (temp/humi/co2e/pm25/pm10/tvoc/noise) are
 * append-only history logs that are never cleared by the cloud sync, so we
 * read the latest row from each of those instead - this works whether or
 * not the device still talks to QingPing's cloud. We still opportunistically
 * read `table_host_cache_data` for the five-level status fields (Matter
 * AirQualityEnum); when that cache is empty we fall back to "Good" (0)
 * rather than block the numeric readings on it.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import config from "./config.mjs";

const execFileAsync = promisify(execFile);

const METRIC_TABLES = {
    temperature: "table_temp_data",
    humidity: "table_humi_data",
    pm25: "table_pm25_data",
    pm10: "table_pm10_data",
    co2: "table_co2e_data",
    tvoc: "table_tvoc_data",
    noise: "table_noise_data",
};
const METRIC_NAMES = Object.keys(METRIC_TABLES);

const STATUS_COLUMNS = [
    "pm25_status",
    "pm10_status",
    "co2_status",
    "tvoc_status",
    "humidity_status",
    "temperature_status",
];

const QUERY =
    "PRAGMA busy_timeout=3000; " +
    METRIC_NAMES.map(
        name =>
            `SELECT '${name}', timeStamp, value FROM ${METRIC_TABLES[name]} ORDER BY timeStamp DESC LIMIT 1;`,
    ).join(" ") +
    ` SELECT 'status', ${STATUS_COLUMNS.join(",")} FROM table_host_cache_data ORDER BY _id DESC LIMIT 1;`;

/** Plausibility gates - a value outside the range is dropped (published as null). */
const RANGES = {
    temperature: [-40, 125],
    humidity: [0, 100],
    pm25: [0, 1000],
    pm10: [0, 2000],
    co2: [0, 40000],
    tvoc: [0, 60000],
    noise: [0, 150],
};

function sane(name, value) {
    if (value === null || Number.isNaN(value)) return null;
    const r = RANGES[name];
    if (r && (value < r[0] || value > r[1])) return null;
    return value;
}

/**
 * @returns {Promise<null | {
 *   temperature:number|null, humidity:number|null, pm25:number|null, pm10:number|null,
 *   co2:number|null, tvoc:number|null, noise:number|null,
 *   ageS:number, stale:boolean, statuses:number[]
 * }>}
 */
export async function readLatest() {
    let stdout;
    try {
        ({ stdout } = await execFileAsync(
            config.sqliteBin,
            [`file:${config.dbPath}?mode=ro`, QUERY],
            { timeout: 5000, maxBuffer: 64 * 1024 },
        ));
    } catch (err) {
        console.error(`[sensors] sqlite read failed: ${err.message}`);
        return null;
    }

    const metricTimestamps = {};
    const row = {};
    let statusRow = null;

    for (const line of stdout.trim().split("\n")) {
        if (!line) continue;
        const parts = line.split("|");
        const [kind, ...rest] = parts;
        if (kind === "status") {
            statusRow = rest;
        } else if (METRIC_NAMES.includes(kind)) {
            const [ts, value] = rest;
            metricTimestamps[kind] = ts === "" || ts === undefined ? null : Number(ts);
            row[kind] = value === "" || value === undefined ? null : Number(value);
        }
    }

    const nowS = Math.floor(Date.now() / 1000);
    const newestTs = Math.max(0, ...Object.values(metricTimestamps).filter(Number.isFinite));
    const ageS = newestTs ? Math.max(0, nowS - newestTs) : Number.POSITIVE_INFINITY;
    const stale = ageS > config.staleAfterS;

    const statuses = (statusRow ?? STATUS_COLUMNS.map(() => null)).map(v =>
        v === "" || v === undefined || v === null ? 0 : Number(v),
    );

    const out = {
        temperature: stale ? null : sane("temperature", row.temperature),
        humidity: stale ? null : sane("humidity", row.humidity),
        pm25: stale ? null : sane("pm25", row.pm25),
        pm10: stale ? null : sane("pm10", row.pm10),
        co2: stale ? null : sane("co2", row.co2),
        tvoc: stale ? null : sane("tvoc", row.tvoc),
        noise: stale ? null : sane("noise", row.noise),
        ageS,
        stale,
        statuses,
    };
    return out;
}

export default readLatest;
