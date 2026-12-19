// The diagnostic key uses only integers and exactly representable binary
// fractions. Compare decimal digits before a JSON number can be rounded
// onto the key. Equivalent spellings such as 1.50 and 15e-1 stay equal.
/** @param {string} literal */
function decimal(literal) {
  const [mantissa = "", exponent = "0"] = literal.split(/[eE]/);
  const [whole = "", fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const power = Number(exponent) - fraction.length + (digits.length - end);
  return (literal[0] === "-" ? "-" : "") + digits.slice(0, end) + "e" + power;
}

/** @param {string} raw */
export function preservesNumbers(raw) {
  let exact = true;
  /** @param {string} _key @param {unknown} value @param {{source?:string}} [context] */
  function check(_key, value, context) {
    if (typeof value === "number" && (!Number.isFinite(value) || !context?.source ||
        decimal(context.source) !== decimal(String(value)))) exact = false;
    return value;
  }
  JSON.parse(raw, check);
  return exact;
}

// The CLI has already produced JSON, but JSON.parse alone would drop
// duplicate properties. Count the object separators outside strings
// before and after parsing. In valid JSON only an object key uses a colon.
// Repeated properties (including escaped spellings) reduce the count.
/** @param {string} text */
function fields(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ":") count++;
    if (text[i] === '"') {
      while (++i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
      }
    }
  }
  return count;
}

/** @param {string} raw */
export function parseExecution(raw) {
  const value = JSON.parse(raw);
  if (!preservesNumbers(raw) || fields(raw) !== fields(JSON.stringify(value))) {
    throw new Error("Ambiguous workflow output");
  }
  return value;
}

// n8n 3.6.8 writes --rawOutput and its task-runner notice to the same
// stream. The notice can follow the closed JSON object. Only that specific
// final line is optional. Never slice up to the last brace or retry parsing
// from a second object if the first one did not parse.
/** @param {string} stdout */
export function parseWorkflowOutput(stdout) {
  const lines = stdout.split(/\r?\n/);
  const notice = /^Registered runner "JS Task Runner" \([a-zA-Z0-9_-]{21}\)[ \t]*$/;
  // Exact diagnostics for the pinned image. No text is interpolated from
  // incoming requests. A new version must be checked before using its CLI.
  const startup = new Set([
    "n8n Task Broker ready on 127.0.0.1, port 5679",
    "Failed to start Python task runner in internal mode. because Python 3 is missing from this system. Launching a Python runner in internal mode is intended only for debugging and is not recommended for production. Users are encouraged to deploy in external mode. See: https://docs.n8n.io/hosting/configuration/task-runners/#setting-up-external-mode",
    "[license SDK] Skipping renewal on init: renewOnInit is disabled in config",
    "[license SDK] Skipping renewal on init: license cert is not initialized",
  ]);
  const blank = /^[ \t]*$/;
  let begin = 0, end = lines.length, count = 0;
  for (; begin < end; begin++) {
    const line = lines[begin] ?? "";
    if (notice.test(line)) count++;
    else if (!blank.test(line) && !startup.delete(line)) break;
  }
  while (end > begin && blank.test(lines[end - 1] ?? "")) end--;
  if (end > begin && notice.test(lines[end - 1] ?? "")) {
    count++;
    end--;
  }
  if (count > 1 || end <= begin || !/^[ \t]*\{/.test(lines[begin] ?? "")) {
    throw new Error("Missing or ambiguous CLI response");
  }
  return parseExecution(lines.slice(begin, end).join("\n"));
}
