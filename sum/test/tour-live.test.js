import assert from "node:assert/strict";
import test from "node:test";
import { getTourIslands, extractIslandName } from "../tour-island-service.js";

// These mocked requests must not depend on a developer's real API credentials.
process.env.TOUR_API_KEY = "unit-test-key";

const areaItems = ["금오도", "안도"].map((title, i) => ({ contentid: String(i + 1), contenttypeid: "12", title, addr1: "전라남도 여수시 남면", mapx: "127.75", mapy: "34.51" }));
const reply = (items) => ({ ok: true, json: async () => ({ response: { header: { resultCode: "0000" }, body: { totalCount: items.length, items: { item: items } } } }) });

test("Yeondo and Sorido share one entry while Baegyado remains separate", async () => {
  const items = [["129150","소리도 등대"],["129149","백야도 등대"],["2387053","연도(여수)"]]
    .map(([contentid,title])=>({...areaItems[0],contentid,title}));
  const fetchImpl = async url => reply(url.pathname.includes("areaBasedList2") ? items : []);
  const {islands} = await getTourIslands({fetchImpl,basic:true});
  assert.deepEqual(islands.map(i=>i.name),["연도(소리도)","백야도"]);
  assert.equal(islands[0].contentId,"2387053");
  assert.equal(islands[0].relatedItems.length,2);
  assert.equal(islands[1].id,"tour-129149");
  assert.equal((await getTourIslands({fetchImpl,focus:"tour-129150"})).islands[0].id,"tour-2387053");
});

test("Yeosu uses legal district codes across all pages", async () => {
  assert.equal(extractIslandName("예술의 섬 장도"), "장도");
  const pages = [];
  const result = await getTourIslands({ fetchImpl: async (url) => {
    if (!url.pathname.includes("areaBasedList2")) return reply([]);
    const params = url.searchParams;
    assert.equal(params.get("numOfRows"), "1000");
    assert.equal(params.get("lDongRegnCd"), "12");
    assert.equal(params.get("lDongSignguCd"), "130");
    assert.ok(!params.has("areaCode") && !params.has("sigunguCode"));
    const page = Number(params.get("pageNo"));
    pages.push(page);
    return { ok: true, json: async () => ({ response: { header: { resultCode: "0000" },
      body: { totalCount: 2, items: { item: [areaItems[page - 1]] } } } }) };
  } });
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual(result.islands.map(item => item.name), ["금오도", "안도"]);
});

test("basic list skips detail calls and retains island coordinates", async () => {
  let calls = 0;
  const result = await getTourIslands({ basic: true, fetchImpl: async () => { calls++; return reply(areaItems); } });
  assert.equal(calls, 1);
  assert.equal(result.basic, true);
  assert.equal(result.islands.length, 2);
  assert.equal(result.islands[0].location.lat, 34.51);
});

test("detail rate limit preserves live islands and stops further detail calls", async () => {
  let details = 0;
  const result = await getTourIslands({ fetchImpl: async (url) => {
    if (String(url).includes("areaBasedList2")) return reply(areaItems);
    details++;
    return { ok: false, status: 429 };
  } });
  assert.equal(details, 1);
  assert.equal(result.islands.length, 2);
  assert.equal(result.partial, true);
  assert.equal(result.detailsUnavailable, 2);
  assert.equal(result.warning, "tour_detail_rate_limited");
  assert.equal(result.delivery, "live-api");
});

test("area rate limit is not retried or replaced with stored data", async () => {
  let calls = 0;
  await assert.rejects(getTourIslands({ fetchImpl: async () => {
    calls++;
    return { ok: false, status: 429 };
  } }), (error) => error.status === 429);
  assert.equal(calls, 1);
});

test("guide and details share the active area request and keep island ordering", async () => {
  let areas = 0, details = 0;
  const fetchImpl = async url => {
    if (url.pathname.includes("areaBasedList2")) { areas++; return reply(areaItems); }
    details++;
    return reply([areaItems[0]]);
  };
  const [basic, full] = await Promise.all([getTourIslands({fetchImpl, basic:true}), getTourIslands({fetchImpl})]);
  assert.equal(areas, 1);
  assert.equal(details, 2);
  assert.deepEqual(full.islands.map(i => i.id), basic.islands.map(i => i.id));
});

test("selected island uses only one detail call and shares live area lookup", async () => {
  let calls = 0;
  const fetchImpl = async url => { calls++; return reply(areaItems); };
  const [list, detail] = await Promise.all([getTourIslands({fetchImpl, basic:true}), getTourIslands({fetchImpl, focus:"geumodo"})]);
  assert.equal(list.islands.length, 2);
  assert.equal(detail.islands.length, 1);
  assert.equal(detail.islands[0].id, "geumodo");
  assert.equal(calls, 2);
});

test("quota cooldown blocks repeat details without blocking live area calls", async () => {
  let areas = 0, details = 0;
  const fetchImpl = async url => {
    if (url.pathname.includes("areaBasedList2")) { areas++; return reply(areaItems); }
    details++;
    return { ok: false, status: 429 };
  };
  for (const focus of ["geumodo", "geumodo"]) {
    const result = await getTourIslands({ fetchImpl, focus });
    assert.equal(result.warning, "tour_detail_rate_limited");
    assert.equal(result.islands.length, 1);
  }
  assert.equal(areas, 2);
  assert.equal(details, 1);
});

test("overlapping requests share only the active fetch", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return reply([areaItems[0]]); };
  const [a, b] = await Promise.all([getTourIslands({ fetchImpl }), getTourIslands({ fetchImpl })]);
  assert.equal(a, b);
  assert.equal(calls, 2);
  await getTourIslands({ fetchImpl });
  assert.equal(calls, 4);
});

test("each catalogue request calls TourAPI without a database", async () => {
  let calls = 0;
  const item = { contentid: "123", contenttypeid: "12", title: "금오도", addr1: "전라남도 여수시 남면", mapx: "127.75", mapy: "34.51", overview: "금오도 섬길을 걷습니다." };
  const fetchImpl = async () => {
    calls++;
    return { ok: true, json: async () => ({ response: { header: { resultCode: "0000" }, body: { totalCount: 1, items: { item: [item] } } } }) };
  };
    const first = await getTourIslands({ fetchImpl });
    await getTourIslands({ fetchImpl });
    assert.equal(calls, 4);
    assert.equal(first.delivery, "live-api");
    assert.equal(first.attribution, "출처: ⓒ한국관광공사");
});
