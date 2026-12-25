import test from "node:test";
import assert from "node:assert/strict";
import { roundTrips, stayPlan, suggestFerryTimes, stayForecast } from "../trip-utils.js";

const day = "20261231";
const trip = (origin,destination,time,targetStop,extra={}) =>
  ({date:day, relation:"endpoint",origin,destination,time,targetStop,ship:"테스트", ...extra});
const go = trip("백야","함구미","09:10","함구미");
const back = trip("함구미","백야","17:00","함구미");

test("round trips require matching mainland and island endpoints", () => {
  const record = {schedule:[go,trip("함구미","여수","19:00","함구미"),trip("여천","백야","18:00","여천")]};
  assert.deepEqual(roundTrips(record,day),[]);
  record.schedule.push(back,go,back);
  assert.deepEqual(roundTrips(record,day),[{origin:"백야",destination:"함구미",inbound:"09:10",outbound:"17:00"}]);
  assert.equal(suggestFerryTimes(record,day).outbound,"17:00");
});

test("do not propose invalid, expired, cancelled, via or reversed trips", () => {
  for (const extra of [{time:"25:00"},{time:"18:00"},{state:"기상통제"},{state:"매진"},{relation:"via"},{date:"20270101"}]) {
    assert.deepEqual(roundTrips({schedule:[{...go,...extra},back]},day),[]);
  }
  assert.deepEqual(roundTrips({schedule:[go,back]},day,"09:10"),[]);
  assert.deepEqual(roundTrips({schedule:[go,back],ferryRequired:false},day),[]);
  assert.deepEqual(roundTrips({schedule:[go,back],forecast:[{...go,state:"결항"},{...back,state:"정상"}]},day),[]);
});

test("preserve distinct island terminals and prefer the longest valid stay", () => {
  const other = trip("개도(여석)","백야","19:00","개도(여석)");
  const earlier = trip("백야","함구미","08:00","함구미");
  const rows = [other, go, back, earlier, trip("백야","개도(화산)","06:30","개도(화산)")];
  const result = roundTrips({schedule:rows},day);
  assert.equal(result.length,2);
  assert.equal(result[0].inbound,"08:00");
  assert.equal(roundTrips({schedule:rows},day,"08:10")[0].inbound,"09:10");
});

test("stay forecast respects island hours, midnight boundaries and missing values", () => {
  const plan = stayPlan("09:30","17:00",60,30);
  const points = [
    { date:day,time:"09:00",temperature:1,rainChance:100 },
    { date:day,time:"12:00",temperature:6,rainChance:20,wind:0 },
    { date:day,time:"11:00",temperature:4,rainChance:0,wind:null },
    { date:day,time:"17:00",temperature:23,rainChance:100 },
    { date:"20270101",time:"13:00",rainChance:100 }
  ];
  assert.deepEqual(stayForecast(points,day,plan),{
    span:"11:00~12:00",temperature:[4,6],rain:{percent:20,time:"12:00"},wind:0
  });
  assert.equal(stayForecast([{date:day,time:"11:00",wind:null}],day,plan),null);
  assert.equal(stayForecast(points,day,{usable:0}),null);
});

test("travel time excludes one outbound crossing and buffer; road has no sailing deduction", () => {
  assert.deepEqual(stayPlan("09:30","17:00",60,30),{usable:360,arrival:"10:30",returnBy:"16:30"});
  assert.deepEqual(stayPlan("09:30","17:00",0,30),{usable:420,arrival:"09:30",returnBy:"16:30"});
  assert.deepEqual(stayPlan("09:30","11:00",60,30),{usable:0});
  assert.equal(stayPlan("09:30","08:00",60,30),null);
  assert.equal(stayPlan("","17:00",60,30),null);
  assert.equal(stayPlan("08:00","18:00",NaN,30),null);
});
