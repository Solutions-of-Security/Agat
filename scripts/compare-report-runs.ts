import {closeSync, fstatSync, openSync, readFileSync} from "node:fs";
import {compareReports} from "./lib/report-comparison-summary.js";

function read(file: string) {
  const fd = openSync(file, "r");
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > 4 * 1024 * 1024) throw new Error("Expected a log of at most 4 MiB");
    return new TextDecoder("utf-8", {fatal:true}).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

const [agat, n8n, ...extra] = process.argv.slice(2);
if (!agat || !n8n || extra.length) throw new Error("Expected Agat and n8n comparison logs");
try {
  console.log(JSON.stringify(compareReports(read(agat), read(n8n)), null, 2));
} catch {
  console.error("Нужны две полные согласованные серии по 120 попыток. Сверьте порядок, настройки и квитанции.");
  process.exitCode = 1;
}
