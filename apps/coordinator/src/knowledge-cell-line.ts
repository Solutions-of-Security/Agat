// The suffix following JSON.stringify(sheet) + "!" in the table extractor.
// Match a complete value or a labelled part, never an address inside a value.
export const cellLine = /^([A-Z]{1,3})([1-9][0-9]{0,4}) \[(text|n|s|str|inlineStr|d|b)(?:; style=\d{1,6})?\](?: \(часть (\d+)\/(\d+)\))? = ("(?:[^"\\]|\\.)*")$/u;
