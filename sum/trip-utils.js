export function canonicalIslandId(id) {
  return id === "tour-129150" ? "tour-2387053" : id;
}

const yeondo = { ferryRequired:true, ferryStops:["역포","연도","소리도"], guide:"연도(소리도) · 여수 출발 역포항 기항편을 확인하세요." };
export const extraAccess = {
  "tour-126280": { ferryRequired:true, ferryStops:["안도","서고지"], guide:"안도 · 여수에서 출발하는 안도·서고지 기항편입니다." },
  "tour-2607009": { ferryRequired:true, ferryStops:["추도"], guide:"추도 · 낭도 출발편 중 추도에 기항하는 편을 확인하세요." },
  "tour-2387053": yeondo,
  "tour-1528652": { ferryRequired:true, ferryStops:["초도"], guide:"초도 · 여수에서 거문도 방면 초도(의성) 기항편을 확인하세요." },
  "tour-2704724": { ferryRequired:false, guide:"돌산도 → 화태대교 → 화태도" },
  "tour-129149": { ferryRequired:false, guide:"화양면 → 백야대교 → 백야도" },
  "tour-2752409": { ferryRequired:false, guide:"화양면 → 화양조발대교 → 조발도" },
  "tour-126967": { scenic:"해안 조망", guide:"장군도는 무인도입니다. 돌산대교 주변에서 조망하세요. 일반 입도편은 확인되지 않았습니다.", url:"https://yeosu.go.kr/tour/travel/info_each_area?idx=291&mode=view" },
  "tour-128163": { scenic:"해상 유람", guide:"백도는 거문도에서 출발하는 해상 유람으로 관람합니다. 거문도행 여객선과 별도이며 유람선 운항은 현지에서 확인하세요.", url:"https://yscms.yeosu.go.kr/tour/images/tour/download/island_travel_2026.pdf" }
};

// Older daily snapshots already contain multi-stop forecasts. Never copy a
// neighbouring island's boarding time or operational status.
export function connectAccess(payload) {
  const islands = { ...payload.islands };
  delete islands["tour-129150"];
  // Old daily snapshots incorrectly assigned the Yeondo ferry to Baegyado.
  delete islands["tour-129149"];
  const records = Object.values(islands);
  for (const [id, access] of Object.entries(extraAccess)) {
    const entry = islands[id] = { forecast:[], schedule:[], status:[], ...islands[id], ...access };
    if (!access.ferryRequired || payload.islands[id]) continue;
    const matches = name => access.ferryStops.some(s => name === s || name?.startsWith(s+"("));
    for (const kind of ["forecast","schedule"]) {
      const unique = new Map();
      for (const record of records) for (const trip of record[kind] || []) {
        const ports = kind === "forecast" ? String(trip.stops || "").split(/[,>→]/).map(s=>s.trim()) : [trip.origin,trip.destination];
        const endpoint = [ports[0],ports.at(-1)].find(matches);
        const targetStop = endpoint || ports.find(matches);
        if (!targetStop) continue;
        const row = { ...trip, targetStop, relation:endpoint ? "endpoint" : "via" };
        unique.set(JSON.stringify(row), row);
      }
      entry[kind] = [...unique.values()];
    }
  }
  return { ...payload, islands };
}

const BLOCKED_STATE = /비운|결항|통제|취소|휴항|운휴|중단|매진|미운항|운항불가/;

export function islandPicks(islands, weather, ferry, date, today, hour) {
  if (weather?.forecastDate !== today || date < today) return [];
  const start = date === today ? Math.max(hour, 8) : 8;
  if (start >= 18) return [];
  return islands.flatMap(island => {
    const points = weather.islands?.[island.id]?.hourly?.filter(p =>
      p.date === date && Number(p.time.slice(0, 2)) >= start && Number(p.time.slice(0, 2)) <= 18) || [];
    if (points.length < 2 || points.some(p => p.travel?.level !== "good" ||
      ![p.temperature, p.rainChance, p.wind].every(Number.isFinite))) return [];
    const record = ferry?.islands?.[island.id];
    const road = record?.ferryRequired === false;
    if (!road) {
      if (ferry?.forecastDate !== today || ferry.providerStatus?.forecast?.partial) return [];
      const trips = dateTrips(record?.forecast, date).filter(t => validTime(t.time) &&
        (date !== today || Number(t.time.slice(0, 2)) > hour));
      if (!trips.some(t => /^정상(운항)?$/.test(t.state)) ||
          trips.some(t => BLOCKED_STATE.test(t.state))) return [];
    }
    const rain = Math.max(...points.map(p => p.rainChance));
    const wind = Math.max(...points.map(p => p.wind));
    return [{ island, rain, wind, road, from: points[0].time, to: points.at(-1).time }];
  }).sort((a,b) => a.rain - b.rain || a.wind - b.wind || Number(b.road) - Number(a.road)).slice(0,3);
}
const NORMAL_STATE = /^(정상|정상운항|운항|출항|완료)$/;

export function ferryProviderNotice(providerStatus) {
  const labels = { forecast: "운항예보", schedule: "시간표", status: "운항이력" };
  return Object.entries(providerStatus || {}).filter(([, provider]) => provider?.partial).map(([kind, provider]) => {
    const reason = provider.reason === "daily_limit" ? "일일 호출 한도 초과" : provider.reason === "rate_limited" ? "일시적인 호출 제한" : "API 연결 오류";
    return `${labels[kind] || "일부 정보"}: ${reason}로 ${provider.available ? "일부만 제공됩니다" : "일시 미제공됩니다"}.`;
  }).join(" ");
}

export function ferryAvailability(record, date) {
  if (record?.scenic) return status("unknown",record.scenic,record.guide,false);
  if (!record) return status("unknown", "정보 확인", "해당 섬의 운항정보가 없습니다.", false);
  if (record.ferryRequired === false) return status("road", "육로·도보", "여객선 없이 접근할 수 있습니다.", true);
  const trips = dateTrips(record.forecast, date);
  if (!trips.length) {
    if (dateTrips(record.status, date).length) return status("unknown", "운항이력 있음", "실제 운항이력이 제공되지만 선택 날짜의 운항예보는 없습니다.", false);
    if (dateTrips(record.schedule, date).length) return status("unknown", "시간표 있음", "시간표가 제공되지만 운항 여부는 선사 확인이 필요합니다.", false);
    return status("unknown", "선사 확인", "선택 날짜의 운항예보가 없습니다.", false);
  }
  const blocked = trips.filter((trip) => BLOCKED_STATE.test(trip.state || "")).length;
  const normal = trips.filter((trip) => NORMAL_STATE.test(trip.state || "") && !BLOCKED_STATE.test(trip.state || "")).length;
  if (blocked === trips.length) return status("blocked", "통제·비운", "현재 수집된 관련 항로가 모두 통제 또는 비운으로 표시됩니다.", false);
  if (blocked && normal) return status("partial", "일부 운항", "정상과 통제·비운 정보가 함께 있어 이용할 항로를 확인해야 합니다.", true);
  if (normal) return status("normal", "운항정보 있음", "정상 운항예보가 있습니다. 승선 전 선사 확인이 필요합니다.", true);
  return status("unknown", "선사 확인", "운항 상태를 확정할 수 없습니다.", false);
}

export function scheduleBlocked(record, date, trip) {
  if (BLOCKED_STATE.test(trip.state) || BLOCKED_STATE.test(trip.reason)) return true;
  return dateTrips(record?.forecast, date).some(f => f.ship && f.ship === trip.ship &&
    f.time === trip.time && BLOCKED_STATE.test(f.state));
}

// Only connect exact reversed endpoints. Two ports on one island are not interchangeable.
export function roundTrips(record, date, after = "") {
  if (!record || record.ferryRequired === false || ferryAvailability(record, date).level === "blocked") return [];
  const port = value => String(value || "").replace(/\s+/g, "");
  const rows = dateTrips(record.schedule, date).filter(t =>
    t.relation === "endpoint" && validTime(t.time) && t.time > after &&
    port(t.origin) && port(t.destination) && port(t.origin) !== port(t.destination) &&
    !scheduleBlocked(record, date, t) && !/출항중|운항중|완료/.test(t.state)
  );
  const pairs = new Map();
  for (const go of rows) {
    if (port(go.destination) !== port(go.targetStop)) continue;
    for (const back of rows) {
      if (back.time <= go.time || port(back.origin) !== port(back.targetStop) ||
          port(back.destination) !== port(go.origin) || port(back.origin) !== port(go.destination)) continue;
      const key = JSON.stringify([go.origin,go.destination,go.time,back.time]);
      pairs.set(key, { origin: go.origin, destination: go.destination, inbound: go.time, outbound: back.time });
    }
  }
  const duration = p => minutes(p.outbound) - minutes(p.inbound);
  return [...pairs.values()].sort((a,b) => duration(b) - duration(a) || a.inbound.localeCompare(b.inbound));
}

export function suggestFerryTimes(record, date, after = "") {
  const first = roundTrips(record, date, after)[0];
  return { inbound: first?.inbound || "", outbound: first?.outbound || "", source: first ? "schedule" : "none", exact: false };
}

function minutes(time) {
  return Number(time.slice(0,2)) * 60 + Number(time.slice(3));
}

export function stayPlan(start, end, sailing, buffer) {
  if (!validTime(start) || !validTime(end) || end <= start || !Number.isInteger(sailing) || sailing < 0 ||
      !Number.isInteger(buffer) || buffer < 0) return null;
  const arrival = minutes(start) + sailing;
  const returnBy = minutes(end) - buffer;
  const hhmm = n => [Math.floor(n/60), n%60].map(x=>String(x).padStart(2,"0")).join(":");
  if (arrival >= returnBy) return { usable: 0 };
  return { usable: returnBy - arrival, arrival: hhmm(arrival), returnBy: hhmm(returnBy) };
}

export function stayForecast(hourly, day, plan) {
  if (!Array.isArray(hourly) || !plan?.usable) return null;
  const points = hourly.filter(p => p.date === day && validTime(p.time) &&
    p.time >= plan.arrival && p.time <= plan.returnBy).sort((a,b) => a.time.localeCompare(b.time));
  const valid = key => points.filter(p => Number.isFinite(p[key]));
  const temps = valid("temperature").map(p => p.temperature);
  const wind = valid("wind").map(p => p.wind);
  const peak = valid("rainChance").sort((a,b) => b.rainChance - a.rainChance)[0];
  if (!temps.length && !peak && !wind.length) return null;
  return {
    span: points.length === 1 ? points[0].time : points[0].time+"~"+points.at(-1).time,
    temperature: temps.length ? [Math.min(...temps), Math.max(...temps)] : null,
    rain: peak ? { percent:peak.rainChance, time:peak.time } : null,
    wind: wind.length ? Math.max(...wind) : null
  };
}

export function recommendationScore(island, companion = "all", walking = "all") {
  let score = 0;
  const audiences = Array.isArray(island.audiences) ? island.audiences : [];
  if (companion !== "all") score += audiences.includes(companion) ? 30 : -20;
  if (walking !== "all") score += island.difficultyLevel === walking ? 24 : -10;
  score += Math.min((island.facilities || []).length * 3, 12);
  score += (island.relatedItems || []).some((item) => item.contentTypeId === "25") ? 6 : 0;
  return score;
}

function dateTrips(items, date) {
  return Array.isArray(items) ? items.filter((item) => String(item.date || "") === String(date || "")) : [];
}

function status(level, label, description, potentiallyAvailable) {
  return { level, label, description, potentiallyAvailable };
}

function validTime(value) {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(value || ""));
}
