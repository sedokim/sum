import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apiConfig, buildApiUrl } from "./api-config.js";
import { getTourIslands } from "./tour-island-service.js";
import { loadApiEnv } from "./api-env.js";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

// A provider failure must never prevent another provider's successful update.
import { extraAccess } from "./trip-utils.js";
const transport = { ...apiConfig.islands, ...extraAccess };

export async function refreshSnapshots({ kind = "all", env, root = projectRoot, now = new Date(), request = fetchJson, islandLoader = getTourIslands, pause = wait, logger = console, onPreview } = {}) {
  if (!["all", "weather", "ferry"].includes(kind)) throw new Error("Unknown snapshot kind");
  const context = { root, env: env || await loadApiEnv(), now, request, islandLoader, pause, logger, onPreview };
  const kinds = kind === "all" ? ["weather", "ferry"] : [kind];
  const results = await Promise.allSettled(kinds.map(async (dataset) => {
    const payload = dataset === "weather" ? await refreshWeatherData(context) : await refreshFerryData(context);
    const outputPath = path.resolve(root, apiConfig.localData[`${dataset}Snapshot`]);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const temporary = `${outputPath}.${process.pid}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await fs.rename(temporary, outputPath);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    logger.log(`Done: ${dataset} snapshot`);
    return payload;
  }));
  return Object.fromEntries(kinds.map((dataset, index) => [dataset, results[index]]));
}

async function refreshFerryData({ root, env, now, request, pause, logger }) {
  const today = toKoreaDate(now);
  const yesterday = toKoreaDate(new Date(now.getTime() - 86_400_000));
  const travelDates = koreaDateRange(3, now);
  const providerStatus = {
    forecast: { available: false, partial: false, reason: null },
    schedule: { available: false, partial: false, reason: null },
    status: { available: false, partial: false, reason: null }
  };
  const markFailed = (kind, error) => {
    providerStatus[kind].partial = true;
    providerStatus[kind].reason = error?.code === "22" ? "daily_limit" : error?.status === 429 || error?.code === "23" ? "rate_limited" : "unavailable";
    logger.warn(`Ferry ${kind} unavailable: ${providerStatus[kind].reason}`);
  };

  // Start timetable lookup while status and forecast requests are in flight.
  const savedRequest = (async () => {
    const previous = await fs.readFile(path.join(root, "data/ferry-api.json"), "utf8").then(JSON.parse).catch(() => null);
    const entries = Array.isArray(previous?.scheduleCache) ? [...previous.scheduleCache] : [];
    if (env.RENDER === "true" && request === fetchJson) {
      try {
        const response = await fetch("https://raw.githubusercontent.com/sedokim/sum/ferry-cache/schedule.json", { signal: AbortSignal.timeout(3000) });
        if (response.ok) entries.push(...(await response.json()).scheduleCache);
      } catch { logger.warn("Remote timetable cache unavailable"); }
    }
    return entries;
  })();
  // Status retrieval is independent of forecast and schedule availability.
  const statusRequest = (async () => {
    let date = today;
    try {
      let items = await fetchStatusPages(date, { env, request, pause, logger });
      providerStatus.status.available = true;
      if (!items.length) {
        date = yesterday;
        items = await fetchStatusPages(date, { env, request, pause, logger });
      }
      return { date, items };
    } catch (error) {
      markFailed("status", error);
      return { date, items: [] };
    }
  })();

  const allForecasts = [];
  for (const date of travelDates) {
    logger.log(`Ferry forecast: ${date}`);
    try {
      const forecastPayload = await request(buildApiUrl("ferryForecast", "tomorrow", { ilja: date }, env));
      if (forecastPayload?.header?.resultCode !== "SC000") throw ferryResponseError(forecastPayload);
      providerStatus.forecast.available = true;
      allForecasts.push(...asArray(forecastPayload?.body?.dataList).map((item) => ({ ...item, _date: date })));
    } catch (error) {
      markFailed("forecast", error);
      if (error?.status === 429 || ["22", "23"].includes(error?.code)) break;
    }
    await pause(120);
  }
  const relevantForecasts = allForecasts.filter((item) => item.jbnm === "여수" && matchesAnyIsland(item));
  const { date: statusDate, items: allStatuses } = await statusRequest;
  const relatedStatuses = allStatuses.filter((item) => Object.values(transport).some((island) => island.ferryRequired && matchesStatusIsland(item, island.ferryStops)));
  const shipNames = [...new Set([...relevantForecasts.map((item) => item.ygnm), ...relatedStatuses.map((item) => item.psnshp_nm)].filter(Boolean))];

  const allSchedules = [];
  const saved = await savedRequest;
  const scheduleCache = [];
  let stopRequests = false;
  for (const date of travelDates) {
    for (const shipName of shipNames) {
      const hit = saved.find(entry => entry.date === date && entry.ship === shipName &&
        entry.rows?.length && entry.rows.every(row => row.psnshp_nm === shipName && row._date === date) &&
        Date.parse(entry.fetchedAt) <= now.getTime() && now.getTime() - Date.parse(entry.fetchedAt) < 72 * 3600000);
      if (hit) {
        scheduleCache.push(hit);
        providerStatus.schedule.available = true;
        allSchedules.push(...hit.rows.map(row => ({ ...row, _saved: hit.fetchedAt })));
        continue;
      }
      if (stopRequests) continue;
      logger.log(`Ferry schedule: ${date} · ${shipName}`);
      try {
        const payload = await request(buildApiUrl("ferrySchedule", "schedules", {
          rlvtYmd: date,
          psnshpNm: shipName
        }, env), 2, 12_000);
        const code = payload?.response?.header?.resultCode;
        if (!["200", "153"].includes(code)) throw ferryResponseError(payload);
        providerStatus.schedule.available = true;
        if (code === "200") {
          const rows = asArray(payload.response.body?.items?.item).filter(item =>
            item.psnshp_nm === shipName && (!item.rlvt_ymd || String(item.rlvt_ymd).replaceAll("-", "") === date)
          ).map(item => ({ _date: date, psnshp_nm: shipName, sail_tm: item.sail_tm,
            oport_nm: item.oport_nm, dest_nm: item.dest_nm, nvg_seawy_nm: item.nvg_seawy_nm, lcns_seawy_nm: item.lcns_seawy_nm,
            nvg_stts_nm: item.nvg_stts_nm, nvg_se_nm: item.nvg_se_nm, cntrl_rsn_nm: item.cntrl_rsn_nm,
            nnavi_rsn_nm: item.nnavi_rsn_nm, cnls_etc_rsn: item.cnls_etc_rsn }));
          if (rows.length) scheduleCache.push({ date, ship: shipName, fetchedAt: now.toISOString(), rows });
          allSchedules.push(...rows.map(item => ({ ...item, _saved: now.toISOString() })));
        }
      } catch (error) {
        markFailed("schedule", error);
        // One failed provider should not consume its remaining quota per vessel.
        stopRequests = true;
      }
      await pause(120);
    }
  }
  if (!shipNames.length && !providerStatus.forecast.available) {
    providerStatus.schedule.partial = true;
    providerStatus.schedule.reason = "unavailable";
  }

  if (!Object.values(providerStatus).some((provider) => provider.available)) throw new Error("All ferry providers failed; preserving previous data");
  const latestStatuses = latestStatusPerStop(allStatuses);
  const partial = Object.values(providerStatus).some((provider) => provider.partial);
  const retryAfter = partial ? (Object.values(providerStatus).some((provider) => provider.reason === "daily_limit")
    ? new Date(`${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6, 8)}T00:00:00+09:00`).getTime() + 86_400_000
    : now.getTime() + 15 * 60_000) : null;

  const ferryResult = {
    schemaVersion: 2,
    generatedAt: now.toISOString(),
    forecastDate: today,
    availableDates: travelDates,
    statusDate,
    scheduleCache,
    partial,
    providerStatus,
    retryAfter: retryAfter ? new Date(retryAfter).toISOString() : null,
    sources: {
      forecast: apiConfig.providers.ferryForecast.docsUrl,
      schedule: apiConfig.providers.ferrySchedule.docsUrl,
      status: apiConfig.providers.ferryStatus.docsUrl
    },
    islands: {}
  };

  for (const [id, island] of Object.entries(transport)) {
    if (island.scenic) continue;
    ferryResult.islands[id] = {
      ferryRequired: island.ferryRequired,
      forecast: island.ferryRequired ? orderedTrips(relevantForecasts.filter((item) => matchesForecastStops(item, island.ferryStops)).map((item) => normalizeForecast(item, island.ferryStops))) : [],
      schedule: island.ferryRequired ? orderedTrips(allSchedules.filter((item) => matchesScheduleIsland(item, island.ferryStops)).map((item) => normalizeSchedule(item, island.ferryStops))) : [],
      status: island.ferryRequired ? latestStatuses.filter((item) => matchesStatusIsland(item, island.ferryStops)).map((item) => ({ ...normalizeStatus(item), date: statusDate })).slice(0, 5) : []
    };
  }
  return ferryResult;
}

async function refreshWeatherData({ env, now, request, islandLoader, pause, logger, onPreview }) {
  const weatherBase = latestKmaBase(now);
  const currentForecastStamp = koreaDateTimeStamp(now);
  const weatherResult = {
    schemaVersion: 2,
    generatedAt: now.toISOString(),
    forecastDate: toKoreaDate(now),
    baseDate: weatherBase.baseDate,
    baseTime: weatherBase.baseTime,
    source: apiConfig.providers.weatherForecast.label,
    sourceUrl: apiConfig.providers.weatherForecast.docsUrl,
    islands: {}
  };
  const weatherTargets = new Map(Object.entries(apiConfig.islands).map(([id, island]) => [id, island.location]));
  try {
    const islandResult = await islandLoader({ basic: true });
    for (const island of islandResult.islands || []) {
      if (Number.isFinite(island.location?.lat) && Number.isFinite(island.location?.lon)) weatherTargets.set(island.id, island.location);
    }
  } catch {
    logger.warn("TourAPI island enrichment unavailable; refreshing configured weather locations");
  }

  const grids = new Map();
  for (const [id, location] of weatherTargets) {
    const grid = toKmaGrid(location.lat, location.lon);
    const gridKey = `${grid.nx},${grid.ny}`;
    if (!grids.has(gridKey)) grids.set(gridKey, { grid, targets: [] });
    grids.get(gridKey).targets.push({ id });
  }
  const unavailableIslands = [];
  // Overlap network latency, but pace starts even on fast responses.
  const pendingGrids = [...grids.values()];
  let nextStart = 0;
  await Promise.all(Array.from({ length: Math.min(6, pendingGrids.length) }, async () => {
    while (pendingGrids.length) {
      const { grid, targets } = pendingGrids.shift();
      const nowMs = Date.now();
      const delay = Math.max(0, nextStart - nowMs);
      nextStart = nowMs + delay + 60;
      if (delay) await pause(delay);
      try {
        logger.log("KMA forecast request");
        const payload = await request(buildApiUrl("weatherForecast", "villageForecast", {
          base_date: weatherBase.baseDate,
          base_time: weatherBase.baseTime,
          nx: grid.nx,
          ny: grid.ny,
          numOfRows: 2000
        }, env), 2, 12_000);
        if (payload?.response?.header?.resultCode !== "00") {
          throw new Error("KMA forecast error");
        }
        const hourly = normalizeWeather(payload?.response?.body?.items?.item, currentForecastStamp);
        if (!hourly.length) throw new Error("Empty weather response; preserving previous data");
        // Coordinates and derived grid cells are for this request only, never for storage or previews.
        for (const { id } of targets) weatherResult.islands[id] = { current: hourly[0], hourly };
        if (weatherResult.islands.geumodo) {
          onPreview?.({ ...weatherResult, islands: { ...weatherResult.islands }, preview: true, partial: true });
        }
      } catch {
        unavailableIslands.push(...targets.map(({ id }) => id));
        logger.warn("KMA forecast unavailable");
      }
    }
  }));
  if (!Object.keys(weatherResult.islands).length) throw new Error("All weather requests failed; preserving previous data");
  weatherResult.partial = unavailableIslands.length > 0;
  weatherResult.unavailableIslands = unavailableIslands;
  return weatherResult;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const kind = process.argv.find((arg) => arg.startsWith("--kind="))?.slice(7) || "all";
    const results = await refreshSnapshots({ kind, onPreview: payload => {
      if (process.connected) process.send(payload);
    } });
    for (const [dataset, result] of Object.entries(results)) {
      if (result.status === "rejected") {
        console.error(`${dataset} snapshot refresh failed; previous data retained: ${result.reason?.message || "API unavailable"}`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function fetchJson(url, maxAttempts = 3, timeoutMs = 30_000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}: ${url.hostname}`);
        error.status = response.status;
        const envelope = await response.json().catch(() => null);
        const code = envelope?.OpenAPI_ServiceResponse?.cmmMsgHeader?.returnReasonCode;
        if (code !== undefined) error.code = String(code);
        // Immediate retries cannot resolve a provider quota and consume more calls.
        error.retryable = response.status >= 500;
        throw error;
      }
      return await response.json();
    } catch (error) {
      const retryable = error?.retryable !== false;
      if (!retryable || attempt === maxAttempts) throw error;
      console.warn(`API retry ${attempt}/${maxAttempts - 1}: ${url.hostname}`);
      await wait(500 * attempt);
    }
  }
}

function ferryResponseError(payload) {
  const code = payload?.OpenAPI_ServiceResponse?.cmmMsgHeader?.returnReasonCode
    ?? payload?.response?.header?.resultCode ?? payload?.header?.resultCode;
  return Object.assign(new Error("Ferry provider response unavailable"), { code: String(code || "unknown") });
}

async function fetchStatusPages(date, { env, request, pause, logger }) {
  const first = await request(buildApiUrl("ferryStatus", "statuses", { rlvtYmd: date, pageNo: 1 }, env));
  const code = first?.response?.header?.resultCode;
  if (code === "153") return [];
  if (code !== "200") throw ferryResponseError(first);
  const items = [...asArray(first.response.body?.items?.item)];
  const total = Number(first.response.body?.totalCount || items.length);
  const pages = Math.ceil(total / 1000);
  for (let pageNo = 2; pageNo <= pages; pageNo += 1) {
    logger.log(`Ferry status: ${date} page ${pageNo}/${pages}`);
    const payload = await request(buildApiUrl("ferryStatus", "statuses", { rlvtYmd: date, pageNo }, env));
    if (payload?.response?.header?.resultCode !== "200") throw ferryResponseError(payload);
    items.push(...asArray(payload.response.body?.items?.item));
    await pause(120);
  }
  return items;
}

function matchesAnyIsland(item) {
  return Object.values(transport).some((island) => island.ferryRequired && matchesForecastStops(item, island.ferryStops));
}

function matchesForecastStops(item, stops) {
  const ports = splitPorts(item.gicdName);
  return stops.some((stop) => ports.some((port) => portMatchesStop(port, stop)));
}

function matchesScheduleIsland(item, stops) {
  const endpoints = [item.oport_nm, item.dest_nm].filter(Boolean);
  if (stops.some((stop) => endpoints.some((port) => portMatchesStop(port, stop)))) return true;
  // The secondary route name can describe the vessel's whole licensed route,
  // including stops that are not visited by this particular sailing.
  const route = item.nvg_seawy_nm || item.lcns_seawy_nm || "";
  return stops.some((stop) => routeMentionsStop(route, stop));
}

function matchesStatusIsland(item, stops) {
  if (stops.some((stop) => portMatchesStop(item.portcl_nm, stop))) return true;
  // A blank port is a route-wide underway event; a named different port is
  // an event for that other island and must not appear in this island's card.
  if (String(item.portcl_nm || "").trim()) return false;
  const route = item.nvg_seawy_nm || item.lcns_seawy_nm || "";
  return stops.some((stop) => routeMentionsStop(route, stop));
}

function splitPorts(value) {
  return String(value || "").split(/[,>→]/).map((port) => port.trim()).filter(Boolean);
}

function portMatchesStop(port, stop) {
  const portName = normalizePort(port);
  const stopName = normalizePort(stop);
  return portName === stopName || portName.startsWith(`${stopName}(`);
}

function routeMentionsStop(route, stop) {
  let routeName = normalizePort(route);
  const stopName = normalizePort(stop).replace(/\(.+\)$/, "");
  if (stopName === "거문") routeName = routeName.replaceAll("소거문", "");
  return Boolean(stopName && routeName.includes(stopName));
}

function normalizePort(value) {
  return String(value || "").replace(/\s+/g, "").trim();
}

function latestStatusPerStop(items) {
  const latest = new Map();
  for (const item of items) {
    const key = [item.psnshp_nm, item.sail_tm, item.portcl_nm].join(":");
    const previous = latest.get(key);
    if (!previous || String(item.nvg_stts_chg_dt || "") > String(previous.nvg_stts_chg_dt || "")) latest.set(key, item);
  }
  return [...latest.values()].sort((a, b) => String(b.nvg_stts_chg_dt || "").localeCompare(String(a.nvg_stts_chg_dt || "")));
}

function normalizeForecast(item, stops) {
  const routePorts = splitPorts(item.gicdName);
  const targetIndices = routePorts
    .map((port, index) => stops.some((stop) => portMatchesStop(port, stop)) ? index : -1)
    .filter((index) => index >= 0);
  const endpointIndex = targetIndices.find((index) => index === 0 || index === routePorts.length - 1);
  const targetIndex = endpointIndex ?? targetIndices[0] ?? -1;
  const targetStop = targetIndex >= 0 ? routePorts[targetIndex] : "";
  const relation = targetIndex === 0 || targetIndex === routePorts.length - 1 ? "endpoint" : "via";
  return { date: item._date || item.ilja || "", time: formatTime(item.chtm), ship: item.ygnm || "", departure: item.chjcnm || "", stops: item.gicdName || "", targetStop, relation, state: item.uhgbnm || "", note: item.bigo || "" };
}

function normalizeSchedule(item, stops) {
  const endpoints = [item.oport_nm, item.dest_nm].filter(Boolean);
  const directStop = endpoints.find((port) => stops.some((stop) => portMatchesStop(port, stop))) || "";
  const route = item.nvg_seawy_nm || item.lcns_seawy_nm || "";
  const routeStop = stops.find((stop) => routeMentionsStop(route, stop)) || "";
return { fetchedAt: item._saved, date: item._date || item.rlvt_ymd || "", time: formatTime(item.sail_tm), ship: item.psnshp_nm || "", origin: item.oport_nm || "", destination: item.dest_nm || "", targetStop: directStop || routeStop, relation: directStop ? "endpoint" : "via", state: item.nvg_stts_nm || item.nvg_se_nm || "", reason: item.cntrl_rsn_nm || item.nnavi_rsn_nm || item.cnls_etc_rsn || "" };
}

function normalizeStatus(item) {
  return { time: formatTime(item.sail_tm), ship: item.psnshp_nm || "", port: item.portcl_nm || "", state: item.nvg_stts_nm || "", changedAt: item.nvg_stts_chg_dt || "" };
}

function asArray(value) { return Array.isArray(value) ? value : value ? [value] : []; }
function orderedTrips(items) {
  return [...new Map(items.map(row => [JSON.stringify(row), row])).values()]
    .sort((a,b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
}
function formatTime(value) {
  if (value === 0) return "00:00";
  const text = String(value ?? "").trim().replace(/^(\d{1,2}):(\d{2})(?::\d{2})?$/, "$1$2");
  if (!/^\d{3,4}$/.test(text)) return "--:--";
  const clock = text.padStart(4, "0");
  return /^(?:[01]\d|2[0-3])[0-5]\d$/.test(clock) ? clock.slice(0,2) + ":" + clock.slice(2) : "--:--";
}
function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function toKoreaDate(date) { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(date).replaceAll("-", ""); }
function koreaDateRange(days, now = new Date()) { return Array.from({ length: days }, (_, index) => toKoreaDate(new Date(now.getTime() + index * 86_400_000))); }

function latestKmaBase(now = new Date()) {
  const safeTime = new Date(now.getTime() - 20 * 60_000);
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", hourCycle: "h23" }).format(safeTime));
  const cycles = [2, 5, 8, 11, 14, 17, 20, 23];
  const cycle = cycles.filter((value) => value <= hour).at(-1);
  if (cycle === undefined) {
    return { baseDate: toKoreaDate(new Date(safeTime.getTime() - 86_400_000)), baseTime: "2300" };
  }
  return { baseDate: toKoreaDate(safeTime), baseTime: `${String(cycle).padStart(2, "0")}00` };
}

function koreaDateTimeStamp(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}${value.month}${value.day}${value.hour}00`;
}

function normalizeWeather(items, currentStamp) {
  const timeline = new Map();
  for (const item of asArray(items)) {
    const key = `${item.fcstDate || ""}${String(item.fcstTime || "").padStart(4, "0")}`;
    if (key < currentStamp) continue;
    const point = timeline.get(key) || { date: item.fcstDate || "", time: formatTime(item.fcstTime) };
    point[item.category] = item.fcstValue;
    timeline.set(key, point);
  }
  return [...timeline.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(0, 120).map(([, point]) => {
    const precipitationType = Number(point.PTY || 0);
    const sky = Number(point.SKY || 1);
    const wind = finiteNumber(point.WSD);
    const rainChance = finiteNumber(point.POP);
    const wave = finiteNumber(point.WAV);
    return {
      date: point.date,
      time: point.time,
      temperature: finiteNumber(point.TMP),
      rainChance,
      precipitation: String(point.PCP || "강수없음"),
      wind,
      wave,
      icon: weatherIcon(precipitationType, sky),
      condition: weatherCondition(precipitationType, sky),
      travel: weatherTravelLevel({ precipitationType, rainChance, wind, wave })
    };
  });
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function weatherIcon(pty, sky) {
  if ([1, 4, 5].includes(pty)) return "🌧️";
  if ([2, 6].includes(pty)) return "🌨️";
  if ([3, 7].includes(pty)) return "❄️";
  if (sky === 4) return "☁️";
  if (sky === 3) return "⛅";
  return "☀️";
}

function weatherCondition(pty, sky) {
  if ([1, 4, 5].includes(pty)) return "비";
  if ([2, 6].includes(pty)) return "비·눈";
  if ([3, 7].includes(pty)) return "눈";
  return sky === 4 ? "흐림" : sky === 3 ? "구름많음" : "맑음";
}

function weatherTravelLevel({ precipitationType, rainChance, wind, wave }) {
  if ((wind ?? 0) >= 10 || (wave ?? 0) >= 2) return { level: "alert", label: "강풍·해상 주의" };
  if (precipitationType > 0 || (rainChance ?? 0) >= 60 || (wind ?? 0) >= 7 || (wave ?? 0) >= 1.5) return { level: "caution", label: "이동 주의" };
  return { level: "good", label: "이동 양호" };
}

function toKmaGrid(lat, lon) {
  const RE = 6371.00877;
  const GRID = 5.0;
  const SLAT1 = 30.0;
  const SLAT2 = 60.0;
  const OLON = 126.0;
  const OLAT = 38.0;
  const XO = 43;
  const YO = 136;
  const DEGRAD = Math.PI / 180.0;
  const re = RE / GRID;
  const slat1 = SLAT1 * DEGRAD;
  const slat2 = SLAT2 * DEGRAD;
  const olon = OLON * DEGRAD;
  const olat = OLAT * DEGRAD;
  let sn = Math.tan(Math.PI * 0.25 + slat2 * 0.5) / Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sn = Math.log(Math.cos(slat1) / Math.cos(slat2)) / Math.log(sn);
  let sf = Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sf = Math.pow(sf, sn) * Math.cos(slat1) / sn;
  let ro = Math.tan(Math.PI * 0.25 + olat * 0.5);
  ro = re * sf / Math.pow(ro, sn);
  let ra = Math.tan(Math.PI * 0.25 + lat * DEGRAD * 0.5);
  ra = re * sf / Math.pow(ra, sn);
  let theta = lon * DEGRAD - olon;
  if (theta > Math.PI) theta -= 2.0 * Math.PI;
  if (theta < -Math.PI) theta += 2.0 * Math.PI;
  theta *= sn;
  return {
    nx: Math.floor(ra * Math.sin(theta) + XO + 0.5),
    ny: Math.floor(ro - ra * Math.cos(theta) + YO + 0.5)
  };
}
