import * as XLSX from "xlsx";

/**
 * Normalizes object keys to lowercase single-spaced strings for flexible Excel/JSON header matching.
 */
export const normalizeRowKeys = (row) => {
  const normalized = {};
  if (!row || typeof row !== "object") return normalized;
  for (const [k, v] of Object.entries(row)) {
    const cleanKey = String(k || "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
    normalized[cleanKey] = v;
  }
  return normalized;
};

/**
 * Picks the first non-empty field value from a normalized row object using alias keys.
 */
export const pickRowField = (normRow, aliases) => {
  for (const alias of aliases) {
    const val = normRow[alias];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      return val;
    }
  }
  return undefined;
};

/**
 * Extracts raw rows from an uploaded Excel/CSV file (req.file) or JSON body arrays.
 */
export const extractBulkRows = (req, arrayBodyKeys = ["rows", "data"]) => {
  if (req.file && req.file.buffer) {
    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) {
      return { error: "Uploaded spreadsheet has no sheets." };
    }
    const sheet = workbook.Sheets[firstSheetName];
    return { rows: XLSX.utils.sheet_to_json(sheet, { defval: "" }), isFile: true };
  }

  if (Array.isArray(req.body)) {
    return { rows: req.body, isFile: false };
  }

  for (const key of arrayBodyKeys) {
    if (Array.isArray(req.body?.[key])) {
      return { rows: req.body[key], isFile: false };
    }
  }

  return {
    error: "Please upload an Excel/CSV file (field 'file') or provide a JSON array in 'rows'.",
  };
};

/**
 * Splits a comma/semicolon-separated string or array into a deduplicated trimmed string array.
 */
export const parseDelimitedList = (input) => {
  if (input === undefined || input === null) return [];
  const rawList = Array.isArray(input)
    ? input.flatMap((v) => String(v || "").split(/[,;]/))
    : String(input).split(/[,;]/);

  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(trimmed);
    }
  }
  return result;
};
