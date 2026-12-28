import test from "node:test";
import assert from "node:assert/strict";
import { layoutPins } from "../facility-layout.js";

test("facility hit targets remain distinct, even for identical coordinates", () => {
  const points=Array.from({length:7},(_,item)=>({x:182,y:122,item}));
  const slots=layoutPins(points,364,245,116);
  assert.equal(slots.length,7);
  assert.deepEqual(slots[0],{x:182,y:122,items:[0]});
  assert.deepEqual(slots.flatMap(s=>s.items),points.map(p=>p.item));
});

test("dense and edge locations remain selectable once each without covering map controls", () => {
  const w=294, h=200, badge=120;
  const points=Array.from({length:156},(_,item)=>({x:item%7+154,y:item%5+77,item}));
  for (const x of [0,w]) for (const y of [0,h]) points.push({x,y,item:points.length});
  const slots=layoutPins(points,w,h,badge);
  assert.ok(slots.some(s=>s.items.length>1));
  assert.deepEqual(slots.flatMap(s=>s.items).sort((a,b)=>a-b),points.map(p=>p.item));
  for (const [i,s] of slots.entries()) {
    assert.ok(s.x>=19 && s.x<=w-19 && s.y>=19 && s.y<=h-19);
    assert.ok(s.x<=w-62 || s.y>=184);
    assert.ok(s.x>=badge+35 || s.y>=66);
    for (const other of slots.slice(i+1)) assert.ok(Math.hypot(other.x-s.x,other.y-s.y)>39);
  }
});

test("a focused pin stays under its details card, off-screen positions are excluded", () => {
  const points=[{x:147,y:100,item:"selected"},{x:72,y:10,item:"near edge"},{x:-2,y:40,item:"outside"}];
  const slots=layoutPins(points,294,200,120,72);
  assert.equal(slots[0].x,147);
  assert.equal(slots[0].y,100);
  assert.ok(slots.every(s=>s.y>=100));
  assert.deepEqual(slots.flatMap(s=>s.items),["selected","near edge"]);
  assert.deepEqual(layoutPins(points,0,0),[]);
});
