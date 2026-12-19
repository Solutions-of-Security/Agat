import {closeSync,constants,fstatSync,openSync,readSync} from "node:fs";
import {studyLogMaxBytes} from "./lib/report-study-log.js";
import {summarizeStudy} from "./lib/report-study-summary.js";

const [path,option,digest,...extra] = process.argv.slice(2);
if (!path || option!==undefined && (option!=="--code-sha256" || !digest || extra.length)) {
  console.error("Команда scripts/summarize-report-study.ts FILE [--code-sha256 SHA256]");
  process.exitCode = 2;
} else {
  try {
    const fd = openSync(path,constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.size>studyLogMaxBytes) throw new Error();
      // Also bound reads if the file grows after fstat, and reject a moving end.
      const bytes = Buffer.alloc(file.size+1);
      let used = 0;
      while (used<bytes.length) {
        const read = readSync(fd,bytes,used,bytes.length-used,null);
        if (!read) break;
        used+=read;
      }
      if (used!==file.size) throw new Error();
      const raw = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,used));
      console.log(JSON.stringify(summarizeStudy(raw,digest),null,2));
    } finally { closeSync(fd); }
  } catch {
    console.error("Проверьте полноту серии, версию кода, порядок попыток и контрольные суммы. Нужен один файл до 8 МиБ.");
    process.exitCode = 1;
  }
}
