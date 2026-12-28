import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { refreshSnapshots as buildSnapshots } from "./refresh-tour-data.mjs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getTourIslands } from "./tour-island-service.js";
import { createSnapshotReader } from "./snapshot-files.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = toPort(process.env.PORT, 4173);
const HOST = process.env.HOST || "0.0.0.0";
const execFileAsync = promisify(execFile);

/**
 * The recommendation catalogue is assembled from TourAPI on the server. Weather
 * and ferry records are read from API-generated JSON snapshots. This
 * server exposes only the exact application files the browser needs. The
 * Kakao Maps JavaScript key configuration is intentionally public because
 * browser map keys must be domain-restricted in Kakao Developers.
 */
export function createServer({ readSnapshot = createSnapshotReader(), refreshSnapshots = true, islandLoader = getTourIslands, runSnapshotRefresh = executeSnapshotRefresh, warmWeather = false, warmFerry = false } = {}) {
  let firstWeather;
  const ensureDailySnapshot = createDailySnapshotRefresher({ readSnapshot, runRefresh: async kind => {
    if (kind !== "weather") return runSnapshotRefresh(kind);
    try {
      await runSnapshotRefresh(kind, payload => {
        if (!firstWeather) return;
        firstWeather.latest = payload;
        firstWeather.resolve(payload);
      });
    } finally {
      firstWeather?.resolve(null);
      firstWeather = null;
    }
  } });
  function refreshWeather() {
    // One preview promise per cold refresh; never persist a partially built file.
    firstWeather ??= Promise.withResolvers();
    const gate = firstWeather;
    const complete = ensureDailySnapshot("weather").finally(() => {
      if (firstWeather === gate) {
        gate.resolve(null);
        firstWeather = null;
      }
    });
    return { preview: gate.latest ? Promise.resolve(gate.latest) : gate.promise, complete };
  }
  if (warmWeather && refreshSnapshots) {
    void refreshWeather().complete.catch(() => console.warn("Weather warmup failed"));
  }
  if (warmFerry && refreshSnapshots) {
    void ensureDailySnapshot("ferry").catch(() => console.warn("Ferry warmup failed"));
  }
  const handleRequest = async (req, res) => {
    setSecurityHeaders(res, req.headers.origin, /^\/(?:weather-)?map\.html(?:\?|$)/.test(req.url || ""));
    const method = req.method || "GET";

    if (method !== "GET" && method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return sendJson(res, { ok: false, error: "method_not_allowed" }, 405, method);
    }

    let requestUrl;
    try {
      requestUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      return sendText(res, "Bad request", 400, method);
    }

    if (requestUrl.pathname === "/ready") {
      return sendText(res, "ready", 200, method);
    }
    if (requestUrl.pathname === "/shell-worker.js") {
      const version = process.env.RENDER_GIT_COMMIT || "local-v1";
      const worker = await fs.promises.readFile(path.join(ROOT, "shell-worker.js"), "utf8");
      res.writeHead(200, { "Content-Type":"text/javascript; charset=utf-8", "Cache-Control":"no-store" });
      return res.end(method === "HEAD" ? undefined : "const version = " + JSON.stringify(version) + ";\n" + worker);
    }
    if (requestUrl.pathname === "/api/health") {
      const today = koreaDateKey();
      const [ferry, weather] = await Promise.all([readSnapshot("ferry"), readSnapshot("weather")]);
      return sendJson(res, {
        ok: true,
        catalogue: "tour-api",
        tourDelivery: "live-api",
        storage: "json-snapshots",
        authentication: "none",
        today,
        snapshots: {
          ferryDate: ferry?.forecastDate || null,
          weatherDate: weather?.forecastDate || weather?.baseDate || null,
          ferryPartial: Boolean(ferry?.partial),
          ferryProviders: ferry?.providerStatus || null,
          fresh: snapshotIsCurrent("ferry", ferry, today) && snapshotIsCurrent("weather", weather, today)
        },
        message: "로그인·DB 없이 이용합니다. 관광공사 정보는 실시간 API, 배편·날씨는 API 생성 JSON으로 제공합니다."
      }, 200, method);
    }

    if (requestUrl.pathname === "/api/islands") {
      try {
        const view = requestUrl.searchParams.get("view");
        const focus = requestUrl.searchParams.get("focus") || "";
        if (focus && !/^[a-zA-Z0-9_-]{1,64}$/.test(focus)) return sendText(res, "Invalid island", 400, method);
        const catalogue = islandLoader({ basic: view === "basic" || view === "guide", focus });
        return sendJson(res, await catalogue, 200, method);
      } catch (error) {
        console.error("TourAPI island catalogue failed:", error?.message || error);
        if (error?.status === 429) {
          return sendJson(res, { ok: false, error: "tour_api_rate_limited" }, 429, method);
        }
        return sendJson(res, { ok: false, error: "tour_api_unavailable" }, 503, method);
      }
    }

    const datasetKind = new Map([
      ["/data/ferry-api.json", "ferry"],
      ["/data/weather-api.json", "weather"]
    ]).get(requestUrl.pathname);
    if (datasetKind) {
      const existing = datasetKind === "weather" ? await readSnapshot(datasetKind) : null;
      if (datasetKind === "weather" && existing?.forecastDate === koreaDateKey() && Object.keys(existing.islands || {}).length) {
        if (refreshSnapshots && existing.partial) {
          void ensureDailySnapshot("weather").catch(() => console.warn("Weather retry failed"));
        }
        return sendJson(res, existing, 200, method);
      }
      try {
        if (refreshSnapshots && datasetKind === "weather" && requestUrl.searchParams.get("view") === "first") {
          const { preview, complete } = refreshWeather();
          const done = complete.catch(() => console.warn("Weather refresh failed"));
          const early = await preview;
          if (early?.forecastDate === koreaDateKey() && early.islands?.geumodo) return sendJson(res, early, 200, method);
          await done;
        } else if (refreshSnapshots) await ensureDailySnapshot(datasetKind);
      } catch (error) {
        console.error(`${datasetKind} refresh failed; serving the last snapshot:`, error?.message || error);
      }
      const payload = await readSnapshot(datasetKind);
      return sendJson(res, payload || { ok: false, error: "dataset_unavailable" }, payload ? 200 : 503, method);
    }

    const publicFiles = new Map([
      ["/seomuro.png", { file: "seomuro.png", type: "image/png" }],
      ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
      ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
      ["/facility-layout.js", { file: "facility-layout.js", type: "text/javascript; charset=utf-8" }],
      ["/island-coasts.js", { file: "island-coasts.js", type: "text/javascript; charset=utf-8" }],
      ["/map.html", { file: "map.html", type: "text/html; charset=utf-8" }],
      ["/weather-map.html", { file: "weather-map.html", type: "text/html; charset=utf-8" }],
      ["/service-info.html", { file: "service-info.html", type: "text/html; charset=utf-8" }],
      ["/public-config.js", { file: "public-config.js", type: "text/javascript; charset=utf-8" }],
      ["/date-utils.js", { file: "date-utils.js", type: "text/javascript; charset=utf-8" }],
      ["/trip-utils.js", { file: "trip-utils.js", type: "text/javascript; charset=utf-8" }],
      ["/kakao-map-config.js", { file: "kakao-map-config.js", type: "text/javascript; charset=utf-8" }]
    ]);
    const publicFile = publicFiles.get(requestUrl.pathname);
    if (!publicFile) {
      return sendText(res, "Not found", 404, method);
    }

    const filePath = path.join(ROOT, publicFile.file);
    fs.stat(filePath, (error, stats) => {
      if (error || !stats.isFile()) return sendText(res, "Not found", 404, method);
      res.writeHead(200, {
        "Content-Type": publicFile.type,
        "Cache-Control": ["/trip-utils.js", "/date-utils.js", "/public-config.js"].includes(requestUrl.pathname)
          ? "private, max-age=300" : "no-store"
      });
      if (method === "HEAD") return res.end();
      const stream = fs.createReadStream(filePath);
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    });
  };
  return http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      console.error("Request failed:", error?.message || error);
      if (res.headersSent) return res.destroy();
      sendJson(res, { ok: false, error: "storage_unavailable" }, 503, req.method);
    });
  });
}

export function createDailySnapshotRefresher({ readSnapshot, runRefresh = executeSnapshotRefresh, clock = Date.now }) {
  const states = new Map();
  return async (kind) => {
    if (!["weather", "ferry"].includes(kind)) throw new Error("Unknown snapshot kind");
    const today = koreaDateKey(new Date(clock()));
    const current = await readSnapshot(kind);
    if (snapshotIsCurrent(kind, current, today)) {
      const retryAfter = Date.parse(current?.retryAfter);
      if (kind !== "ferry" || !current?.partial || !Number.isFinite(retryAfter) || clock() < retryAfter) return;
    }
    if (!states.has(kind)) states.set(kind, { pending: null, retryAfter: 0 });
    const state = states.get(kind);
    if (clock() < state.retryAfter) return;
    if (!state.pending) {
      state.pending = Promise.resolve().then(() => runRefresh(kind)).then(async () => {
        // Partial data is usable, but retry missing locations without a request storm.
        if (!snapshotIsCurrent(kind, await readSnapshot(kind), today)) state.retryAfter = clock() + 60_000;
      }).catch(() => {
        state.retryAfter = clock() + 60_000;
        throw new Error(`${kind} refresh failed; retry deferred for 60 seconds`);
      }).finally(() => { state.pending = null; });
    }
    await state.pending;
  };
}

function snapshotIsCurrent(kind, payload, today) {
  return kind === "weather"
    ? (payload?.forecastDate || payload?.baseDate) === today && !payload?.partial
    : payload?.forecastDate === today;
}

async function executeSnapshotRefresh(kind, onPreview) {
  if (kind === "weather") {
    // Share only in-flight TourAPI lookups with the catalogue endpoint.
    const { weather } = await buildSnapshots({ kind, onPreview });
    if (weather.status === "rejected") throw weather.reason;
    return;
  }
  await execFileAsync(process.execPath, [path.join(ROOT, "refresh-tour-data.mjs"), `--kind=${kind}`], {
    cwd: ROOT,
    timeout: 180_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024
  });
}

function koreaDateKey(reference = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(reference).replaceAll("-", "");
}

function setSecurityHeaders(res, origin, embeddedMap = false) {
  const frontend = "https://seomuro-yeosu.onrender.com";
  if (origin === frontend) {
    res.setHeader("Access-Control-Allow-Origin", frontend);
    res.setHeader("Vary", "Origin");
  }
  if (/^http:\/\/(?:127\.0\.0\.1|localhost|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}):\d+$/.test(origin || "")) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (!embeddedMap) res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com https://dapi.kakao.com https://t1.daumcdn.net https://t1.kakaocdn.net; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self' https://dapi.kakao.com https://*.daumcdn.net https://*.kakaocdn.net https://*.kakao.com; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors " + (embeddedMap ? "'self' "+frontend : "'none'")
  );
}

function sendJson(res, payload, status = 200, method = "GET") {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(method === "HEAD" ? undefined : JSON.stringify(payload));
}

function sendText(res, text, status, method = "GET") {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(method === "HEAD" ? undefined : text);
}

function toPort(value, fallback) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
}

function isMainModule() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const server = createServer({ warmWeather: true, warmFerry: true });
  server.listen(PORT, HOST, () => console.log(`Seomuro: http://${HOST}:${PORT}`));
}
