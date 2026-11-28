import { readFileSync, writeFileSync } from "node:fs";
const html = readFileSync(new URL("./src/app.html", import.meta.url), "utf8");
writeFileSync(new URL("./src/app-html.js", import.meta.url), "export default " + JSON.stringify(html) + ";\n");
console.log("app-html.js listo", html.length, "bytes");
