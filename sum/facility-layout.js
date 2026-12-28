// Pixel coordinates within the map. Keep the selected pin at its actual location;
// if no nearby slot is free, make the nearest button open a list of its places.
export function layoutPins(points, width, height, badgeWidth = 0, infoHeight = 0) {
  const slots = [];
  const step = 42;
  if (width < 90 || height < 90) return slots;
  const minY = infoHeight ? infoHeight+28 : 66;
  for (const {x, y, item} of points) {
    if (!(x >= 0 && x <= width && y >= 0 && y <= height)) continue;
    let placed = false;
    for (let n = -1; n < 72; n++) {
      const radius = n < 0 ? 0 : step+12*Math.floor(n/24);
      const angle = n * Math.PI / 12;
      const u = x + radius * Math.cos(angle);
      const v = y + radius * Math.sin(angle);
      if (u < 21 || v < 21 || u > width-21 || v > height-21) continue;
      if (u > width-62 && v < 184 || u < (infoHeight ? 385 : badgeWidth+35) && v < minY || u < 135 && v > height-43) continue;
      if (slots.some(s => Math.hypot(s.x-u,s.y-v) < step-0.1)) continue;
      slots.push({x:u,y:v,items:[item]});
      placed=true;
      break;
    }
    if (placed) continue;
    const nearest = slots.reduce((best,s) => !best || Math.hypot(s.x-x,s.y-y) < Math.hypot(best.x-x,best.y-y) ? s : best,null);
    if (nearest && Math.hypot(nearest.x-x,nearest.y-y) < 84) {
      nearest.items.push(item);
    } else {
      const u=Math.max(21,Math.min(width-63,x));
      const v=Math.max(minY,Math.min(height-44,y));
      const neighbor=slots.find(s=>Math.hypot(s.x-u,s.y-v)<step);
      if (neighbor) neighbor.items.push(item);
      else slots.push({x:u,y:v,items:[item]});
    }
  }
  return slots;
}
