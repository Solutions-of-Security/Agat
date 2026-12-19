import {closeSync,fstatSync,openSync,readFileSync} from "node:fs";
import {summarizeTableAudit} from "./lib/table-audit-summary.js";

const [path,...extra] = process.argv.slice(2);
if (!path || extra.length) throw new Error("Expected a single paired table series");
try {
  const fd = openSync(path,"r");
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile() || entry.size > 4 * 1024 * 1024) throw new Error("Expected a regular log up to 4 MiB");
    const raw = new TextDecoder("utf-8",{fatal:true}).decode(readFileSync(fd));
    console.log(JSON.stringify(summarizeTableAudit(raw),null,2));
  } finally { closeSync(fd); }
} catch {
  console.error("Проверьте полноту парной серии, версии, порядок запросов и сведения о полученных фрагментах.");
  process.exitCode = 1;
}
