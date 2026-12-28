import test from "node:test";
import assert from "node:assert/strict";
import {coasts,onIsland} from "../island-coasts.js";

test("시설 경계: 19개 섬과 분리된 해안선, 섬 밖 제외",()=>{
  assert.equal(Object.keys(coasts).length,19);
  for(const rings of Object.values(coasts)){
    assert.ok(rings.length && rings.every(r=>r.length>=3));
    assert.equal(onIsland(rings,127,34),false);
  }
  const land=[[[0,0],[100,0],[100,100],[0,100]],[[200,0],[300,0],[300,100],[200,100]]];
  assert.ok(onIsland(land,127.0005,34.0005));
  assert.ok(onIsland(land,127.0025,34.0005));
  assert.equal(onIsland(land,127.0015,34.0005),false);
});
