import test from "node:test";
import assert from "node:assert/strict";
import {connectAccess, extraAccess, ferryAvailability, roundTrips} from "../trip-utils.js";

test("shared forecasts use the island stop, not the adjacent island departure",()=>{
  const trip = {stops:"여수,안도,역포,여수",targetStop:"여수",relation:"endpoint",time:"09:00",date:"20261225"};
  const record = { forecast:[trip], status:[{state:"결항"}] };
  const {islands} = connectAccess({islands:{one:record,two:record}});
  const ando = islands["tour-126280"];
  assert.equal(ando.forecast.length,1);
  assert.equal(ando.forecast[0].targetStop,"안도");
  assert.equal(ando.forecast[0].relation,"via");
  assert.equal(ando.status.length,0);
  assert.deepEqual(roundTrips(ando,trip.date),[]);
  assert.equal(islands["tour-2387053"].forecast[0].targetStop,"역포");
  assert.equal(islands["tour-129149"].forecast.length,0);
  assert.equal(islands["tour-129150"],undefined);
  assert.equal(trip.targetStop,"여수");
});

test("bridge access, sightseeing and actual terminals remain distinct",()=>{
  const {islands} = connectAccess({islands:{one:{forecast:[{stops:"여수,초도(의성),거문"}],schedule:[{origin:"추도",destination:"낭도"}]}}});
  assert.equal(Object.keys(extraAccess).length,9);
  assert.equal(islands["tour-1528652"].forecast[0].relation,"via");
  assert.equal(islands["tour-2607009"].schedule[0].relation,"endpoint");
  for (const id of [2704724,129149,2752409]) assert.equal(ferryAvailability(islands["tour-"+id]).level,"road");
  for (const id of [126967,128163]) assert.equal(ferryAvailability(islands["tour-"+id]).level,"unknown");
});
