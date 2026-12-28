import { mkdir, copyFile, readFile, writeFile, readdir } from "node:fs/promises";
const base = new URL("./", import.meta.url);
const out = new URL("cdn-public/",base);
await mkdir(out,{recursive:true});
const allowed=["public-config.js","date-utils.js","trip-utils.js","seomuro.png","service-info.html"];
for (const item of await readdir(out,{withFileTypes:true})) {
  if (!item.isFile() || ![...allowed,"index.html"].includes(item.name)) throw Error("Unexpected publish file");
}
// Publish only browser assets. The backend serves both Kakao map frames.
for (const file of allowed) {
  await copyFile(new URL(file,base),new URL(file,out));
}
const html = await readFile(new URL("index.html",base),"utf8");
if (!html.includes('const apiOrigin = "";')) throw Error("Missing API origin");
await writeFile(new URL("index.html",out),html
  .replace('const apiOrigin = "";','const apiOrigin = "https://sum-s6b3.onrender.com";')
  .split(/\r?\n/).filter(line=>!line.includes('="./kakao-map-config.js"')).join("\n")
  .replace('<head>','<head><link rel="preconnect" href="https://sum-s6b3.onrender.com">'));
