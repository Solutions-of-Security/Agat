// The workflow has no parameters from the answer key. It reads the two
// inputs at execution time, inside a disposable container with no network.
export const image = "n8nio/n8n@sha256:e58f2e66fe8f22ddc13445a3eb7bdbb9417e68fb24565fd680b1db87767ede04";
export const inputRoot = "/home/node/.n8n-files";
const read = (file: string) => ({operation: "read", fileSelector: inputRoot + "/" + file, options: {}});
const raw = (expression: string) => ({mode: "raw", jsonOutput: "={{ " + expression + " }}", options: {}});

const steps: Array<[string, string, number, object]> = [
  ["Start", "manualTrigger", 1, {}],
  ["Read request", "readWriteFile", 1.1, read("request.json")],
  ["Question", "extractFromFile", 1.2, {operation: "fromJson", destinationKey: "request", options: {}}],
  ["Read CSV", "readWriteFile", 1.1, read("source.csv")],
  ["Values", "extractFromFile", 1.2, {operation: "csv", options: {headerRow: true}}],
  ["Rows", "aggregate", 1, {aggregate: "aggregateAllItemData", destinationFieldName: "rows", options: {}}],
  ["Index", "set", 3.5, raw(`({
    executionId: String($execution.id),
    table: $("Question").first().json.request.table,
    rows: $json.rows.map((row, i) => ({row: row, cell: "C" + (i + 2)}))
  })`)],
  ["Select", "set", 3.5, raw(`({
    operation: $json.table.operation,
    first: $json.rows.filter(r => r.row[$json.table.groupColumn] === $json.table.group &&
      r.row[$json.table.periodColumn] === $json.table.firstPeriod)
      .map(r => ({cell:r.cell, value:Number(r.row[$json.table.valueColumn])})),
    second: $json.rows.filter(r => r.row[$json.table.groupColumn] === $json.table.group &&
      r.row[$json.table.periodColumn] === $json.table.secondPeriod)
      .map(r => ({cell:r.cell, value:Number(r.row[$json.table.valueColumn])}))
  })`)],
  ["Pair", "set", 3.5, raw(`$json.first.length === 1 && $json.second.length === 1
    ? {operation: $json.operation, a: $json.first[0].value, b: $json.second[0].value,
       cells: [$json.first[0].cell, $json.second[0].cell]}
    : {status: "insufficient"}`)],
  ["Answer", "set", 3.5, raw(`$json.status === "insufficient" ? {status:"insufficient"} :
    {status:"ready", operation:$json.operation, operands:[$json.a, $json.b], cells:$json.cells,
      result:$json.operation === "sum" ? $json.a + $json.b :
        $json.operation === "difference" ? $json.a - $json.b :
        $json.operation === "ratio" ? $json.a / $json.b :
        $json.operation === "percent_change" ? 100 * ($json.b - $json.a) / Math.abs($json.a) : null}`)],
];

export const workflow = {
  id: "AgatTableTrial01", name: "Local CSV comparison", active: false, settings: {executionOrder: "v1"},
  nodes: steps.map(([name, type, typeVersion, parameters], i) => ({
    id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"), name,
    type: "n8n-nodes-base." + type, typeVersion, parameters, position: [i * 240, 0],
  })),
  connections: Object.fromEntries(steps.slice(1).map(([node], i) =>
    [steps[i]![0], {main: [[{node, type: "main", index: 0}]]}])),
};
