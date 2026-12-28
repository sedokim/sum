import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { koreaInputDate } from "../date-utils.js";
import { createServer } from "../server.js";
import { extractIslandName } from "../tour-island-service.js";
import { ferryAvailability, suggestFerryTimes, recommendationScore } from "../trip-utils.js";
import { publicConfig } from "../public-config.js";

import { islandPicks } from "../trip-utils.js";

test("recommendations skip expired, incomplete and unsafe forecasts and unknown ferry access", () => {
  const d = "20261223";
  const hourly = ["10:00","11:00"].map(time => ({ date:d, time, temperature:7, rainChance:10, wind:2, travel:{level:"good"} }));
  const weather = { forecastDate:d, islands:{ a:{hourly} } };
  const ferry = { forecastDate:d, islands:{} };
  const run = () => islandPicks([{id:"a"}],weather,ferry,d,d,9).length;
  assert.equal(run(),0);
  ferry.islands.a = { ferryRequired:false };
  assert.equal(run(),1);
  hourly[0].wind = null;
  assert.equal(run(),0);
  hourly[0].wind = 2;
  hourly[0].travel.level = "alert";
  assert.equal(run(),0);
  hourly[0].travel.level = "good";
  ferry.islands.a = { forecast:[{time:"10:00", date:d, state:"정상"}] };
  assert.equal(run(),1);
  ferry.islands.a.forecast[0].state = "통제";
  assert.equal(run(),0);
  weather.forecastDate = "20261222";
  ferry.islands.a = {ferryRequired:false};
  assert.equal(run(),0);
  assert.equal(suggestFerryTimes({schedule:[{date:d, time:"09:00", state:"결항", relation:"endpoint", destination:"섬", targetStop:"섬", origin:"여수"}]}, d).inbound,"");
});

async function withServer(run) {
  const server = createServer({ refreshSnapshots: false });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("health reports the server-side TourAPI catalogue", { concurrency: false }, async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/health`, { headers: { Origin: "http://192.168.219.159:5500" } });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.catalogue, "tour-api");
    assert.equal(body.storage, "json-snapshots");
    assert.equal(body.authentication, "none");
    assert.equal(body.database, undefined);
    assert.equal(body.tourDelivery, "live-api");
    assert.equal(response.headers.get("access-control-allow-origin"), "http://192.168.219.159:5500");
  });
});

test("Korea date advances exactly at midnight and supports future travel days", () => {
  assert.equal(koreaInputDate(0, new Date("2026-08-20T14:59:59Z")), "2026-08-20");
  assert.equal(koreaInputDate(0, new Date("2026-08-20T15:00:00Z")), "2026-08-21");
  assert.equal(koreaInputDate(1, new Date("2026-08-20T15:00:00Z")), "2026-08-22");
});

test("TourAPI attraction titles reveal additional Yeosu island names", () => {
  assert.equal(extractIslandName("여수 안도어촌체험마을"), "안도");
  assert.equal(extractIslandName("백야도 등대"), "백야도");
  assert.equal(extractIslandName("초도(여수)"), "초도");
  assert.equal(extractIslandName("일반 관광지"), "");
});

test("ferry utilities classify operations and propose endpoint times", () => {
  const record = {
    forecast: [{ date: "20260826", state: "정상운항" }, { date: "20260826", state: "기상통제" }],
    schedule: [
      { date: "20260826", relation: "endpoint", origin: "여수", destination: "금오도", targetStop: "금오도", time: "07:30" },
      { date: "20260826", relation: "endpoint", origin: "금오도", destination: "여수", targetStop: "금오도", time: "17:20" }
    ]
  };
  assert.equal(ferryAvailability(record, "20260826").level, "partial");
  assert.deepEqual(suggestFerryTimes(record, "20260826"), { inbound: "07:30", outbound: "17:20", source: "schedule", exact: false });
  assert.equal(ferryAvailability({ ferryRequired: false }, "20260826").level, "road");
  assert.ok(recommendationScore({ audiences: ["family"], difficultyLevel: "easy", facilities: ["음식점"] }, "family", "easy") > 40);
});

test("ferry reservations use the current KSA booking site", () => {
  assert.equal(publicConfig.publicSites.ferryReservation, "https://island.theksa.co.kr/page/booking?lang=");
});

test("application shell includes the proposal features and security headers", { concurrency: false }, async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(baseUrl);
    const html = await response.text();
    assert.equal(response.status, 200);
    const contentSecurityPolicy = response.headers.get("content-security-policy") || "";
    assert.match(contentSecurityPolicy, /default-src 'self'/);
    assert.match(contentSecurityPolicy, /img-src 'self' https: data:/);
    const scriptSources = contentSecurityPolicy.split(';').find(directive => directive.trim().startsWith('script-src '));
    assert.match(scriptSources, /https:\/\/t1\.kakaocdn\.net(?:\s|$)/);
    assert.match(scriptSources, /https:\/\/t1\.daumcdn\.net(?:\s|$)/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(html, /let ISLANDS = \[\]/);
    assert.match(html, /publicConfig\.endpoints\.islands/);
    assert.doesNotMatch(html, /publicConfig\.endpoints\.islandSnapshot/);
    assert.doesNotMatch(html, /const ISLANDS = \[/);
    for (const id of ["guide", "shareGuide", "jumpTour", "jumpFerry", "alternative", "pickDates"]) {
      assert.equal(html.split('id="' + id + '"').length, 2);
    }
    assert.match(html, /id="planner"/);
    assert.match(html, /id="travelDate"/);
    assert.match(html, /id="stayResult"/);
    assert.match(html, /id="seasonList"/);
    assert.match(html, /id="stampGrid"/);
    assert.doesNotMatch(html, /downloadPlan|printPlan|beforeprint|window\.print|printSummary/);
    assert.match(html, /id="nearbyMap"/);
    assert.match(html, /localStorage\.setItem\("seomuro-stamps"/);
    assert.match(html, /checkKoreaDateRollover/);
    assert.match(html, /visibilitychange/);
    assert.match(html, /snapshotsMatchToday/);
    assert.match(html, /hasNoDerivativesLicense/);
    assert.match(await (await fetch(`${baseUrl}/service-info.html`)).text(), /제1·제3유형만 표시/);
    assert.doesNotMatch(html, /menuToggle|featureMenu/);
    assert.match(html, /<body data-view="home">/);
    assert.match(html, /data-view-link="guide">섬 안내/);
    assert.match(html, /<img class="active" [^>]*alt="하화도"/);
    assert.match(html, /id="pauseScene"/);
    assert.match(html, /id="homeIslands"/);
    assert.match(html, /data-view-link="weather">여행 날씨/);
    assert.match(html, /data-view="weather"/);
    assert.match(html, /id="menuMapFrame"/);
    assert.doesNotMatch(html, /<section class="hero"/);
    assert.doesNotMatch(html, /<section class="source-panel"/);
    assert.doesNotMatch(html, /scrollIntoView/);
    assert.match(html, /photo-placeholder/);
    assert.match(html, /data-mobile-collapse/);
    assert.match(html, /syncResponsiveDetails/);
    assert.match(html, /시간대별 상세예보 펼치기/);
    assert.ok(html.includes('class="ferry-trip" href="${escapeHtml(publicConfig.publicSites.ferryReservation)}" target="_blank" rel="noopener noreferrer"'));
    assert.match(html, /KSA 바로 예매/);
    assert.match(html, /예매·전화 방법 보기/);
    assert.match(html, /publicConfig\.publicSites\.ferryReservation/);
    assert.match(html, /id="reservationDialog"/);
    assert.match(html, /FERRY_CONTACTS/);
    assert.match(html, /grid-template-columns: 108px minmax\(0, 1fr\)/);
  });
});

test("saved TourAPI catalogue excludes non-tourism island matches and unsafe image licenses", async () => {
  const payload = JSON.parse(await fs.readFile(new URL("../data/islands-api.json", import.meta.url), "utf8"));
  assert.equal(payload.islands.some((island) => island.name === "경도" && island.relatedItems.every((item) => item.contentTypeId === "39")), false);
  for (const island of payload.islands) {
    assert.match(island.license, /공식 사진 미제공|공공누리 제[13]유형/);
    assert.equal(island.noDerivatives, island.imageRightsCode === "Type3");
  }
});

test("startup readiness and static worker do not trigger provider calls", async () => {
  await withServer(async baseUrl => {
    assert.equal(await (await fetch(baseUrl+"/ready")).text(),"ready");
    const response = await fetch(baseUrl+"/shell-worker.js");
    assert.match(response.headers.get("content-type"),/javascript/);
    const worker = await response.text();
    assert.match(worker,/^const version = /);
    assert.doesNotMatch(worker,/\/data\/|\/api\//);
  });
});

test("browser runtime dependencies and the nearby map are public", { concurrency: false }, async () => {
  await withServer(async (baseUrl) => {
    for (const [pathname, contentType] of [
      ["/seomuro.png", /image\/png/],
      ["/public-config.js", /text\/javascript/],
      ["/date-utils.js", /text\/javascript/],
      ["/trip-utils.js", /text\/javascript/],
      ["/data/ferry-api.json", /application\/json/],
      ["/data/weather-api.json", /application\/json/]
    ]) {
      const response = await fetch(`${baseUrl}${pathname}`);
      assert.equal(response.status, 200, pathname);
      assert.match(response.headers.get("content-type") || "", contentType, pathname);
    }

    const mapResponse = await fetch(`${baseUrl}/map.html?island=jangdo`);
    const mapHtml = await mapResponse.text();
    assert.equal(mapResponse.status, 200);
    assert.match(mapResponse.headers.get("content-security-policy"), /frame-ancestors 'self' https:\/\/seomuro-yeosu\.onrender\.com$/);
    for (const origin of ["https://seomuro-yeosu.onrender.com","https://other.onrender.com"]) {
      const ready = await fetch(baseUrl+"/ready",{headers:{origin}});
      assert.equal(ready.headers.get("access-control-allow-origin"),origin.includes("seomuro-yeosu.") ? origin : null);
    }
    assert.match(mapResponse.headers.get("content-security-policy"), /frame-ancestors 'self'/);
    assert.match(mapHtml, /섬 주변에서/);
    assert.match(mapHtml, /new kakao\.maps\.Map\(/);
    assert.match(mapHtml, /id="facilityInfo"/);
    assert.match(mapHtml, /id="pinLayer"/);
    assert.doesNotMatch(mapHtml, /\.pin::before|--lineSize/);
    const layout = await fetch(`${baseUrl}/facility-layout.js`);
    assert.equal(layout.status, 200);
    assert.match(layout.headers.get("content-type"), /javascript/);
    assert.match(mapHtml, /data-category="all" aria-pressed="true"/);
    assert.match(mapHtml, /data-category="food" aria-pressed="false"/);
    assert.match(mapHtml, /data-category="lodging"/);
    assert.match(mapHtml, /data-category="store"/);
    assert.match(mapHtml, /data-category="toilet"/);
    assert.match(mapHtml, /kakao\.maps\.services\.Places/);
    assert.match(mapHtml, /KAKAO_JAVASCRIPT_KEY/);

    const configResponse = await fetch(`${baseUrl}/kakao-map-config.js`);
    const config = await configResponse.text();
    assert.equal(configResponse.status, 200);
    assert.match(configResponse.headers.get("content-type") || "", /text\/javascript/);
    assert.match(config, /window\.SEOMURO_MAP_CONFIG/);
    assert.match(config, /KAKAO_JAVASCRIPT_KEY/);
  });
});

test("non-public local data and unsupported methods are rejected", { concurrency: false }, async () => {
  await withServer(async (baseUrl) => {
    for (const pathname of ["/.env", "/apikey", "/server.js", "/api-config.js", "/tour-island-service.js", "/data/tour-api.json", "/data/islands.js", "/assets/island-geumodo.png"]) {
      const response = await fetch(`${baseUrl}${pathname}`);
      assert.equal(response.status, 404, pathname);
    }
    const post = await fetch(`${baseUrl}/`, { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
  });
});
