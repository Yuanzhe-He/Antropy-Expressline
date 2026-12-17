const fs = require("node:fs");
const path = require("node:path");
const { effectiveRoute } = require("./inland-routes");
const { calculateCharge } = require("../../public/quote-charge-pricing");

// Bump to (re)seed modules.quote.templateRows / notes from the constants below.
// v2 (20260617): added the NO MEXICO (foreign) preset rows + the two foreign
// categories (OCEAN FREIGHT / PORT OF ORIGIN).
const QUOTE_TEMPLATE_VERSION = 2;

// Quote modes (round11 / README "3 种报价模式"): mexico_only = only the MEXICO
// LOCAL section; ocean_mexico = the NO MEXICO (ocean + origin) section PLUS the
// MEXICO LOCAL section. Back-compat default is mexico_only (= legacy behavior).
const QUOTE_MODES = Object.freeze(["mexico_only", "ocean_mexico"]);
function normalizeQuoteMode(value) {
  return QUOTE_MODES.includes(value) ? value : "mexico_only";
}

// Fixed group order across BOTH sections (spec §3 / report §C). The two foreign
// categories come first because the NO MEXICO leg (ocean + China origin) is the
// head of the journey and reads before the MEXICO LOCAL charges.
const QUOTE_GROUP_ORDER = Object.freeze([
  "OCEAN FREIGHT",
  "PORT OF ORIGIN",
  "SHIPPING LINE",
  "PORT FEES",
  "CUSTOMS CLEARANCE",
  "TRANSPORTATION",
  "DUTY",
]);

// Pending-FX remark for the China-origin port charges: Jose's template lists
// them in CNY; round11 (Chandler) decided to preset them in USD but flag that the
// final USD value / FX still needs Jose's confirmation. Kept bilingual EN + 中.
const ORIGIN_PENDING_FX_REMARK =
  "Origin charge; USD value pending Jose's FX/final-USD confirmation. 原起运港人民币价，USD 等价待 José 确认汇率。";

// The MEXICO LOCAL rows mirror docs/reference/quote-template-spec.md §3; the NO
// MEXICO (foreign) rows below them mirror Jose's ocean + China-origin template
// (round11 / README "非墨西哥段预设内容"). Foreign rows come first so the head
// leg renders before the local charges.
// source: calc -> pulled from a calculator (calcRef points at it); manual ->
// editable default; atcost -> shown as "AT COST", never priced.
const QUOTE_TEMPLATE_ROWS = Object.freeze([
  // --- NO MEXICO: OCEAN FREIGHT (Jose's USD prices) -------------------------
  {
    category: "OCEAN FREIGHT",
    code: "FRT",
    conceptEn: "OCEAN FREIGHT",
    conceptZh: "海运费",
    conceptEs: "Flete marítimo",
    section: "foreign",
    unitOfMeasure: "container",
    unit: 1,
    unitPrice: 2700,
    currency: "USD",
    remark: "Per container",
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "OCEAN FREIGHT",
    code: "AMS",
    conceptEn: "AMS FILING",
    conceptZh: "AMS 申报",
    conceptEs: "Presentación AMS",
    section: "foreign",
    unitOfMeasure: "bl",
    unit: 1,
    unitPrice: 30,
    currency: "USD",
    remark: "Per BL",
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  // --- NO MEXICO: PORT OF ORIGIN (was CNY -> USD, FX pending Jose) -----------
  {
    category: "PORT OF ORIGIN",
    code: "BKG",
    conceptEn: "BOOKING FEE",
    conceptZh: "订舱费",
    conceptEs: "Cargo de reserva (booking)",
    section: "foreign",
    unitOfMeasure: "bl",
    unit: 1,
    unitPrice: 400,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "OTHC",
    conceptEn: "ORIGIN TERMINAL HANDLING (THC)",
    conceptZh: "起运港码头操作费 (THC)",
    conceptEs: "Manejo en terminal de origen (THC)",
    section: "foreign",
    unitOfMeasure: "container",
    unit: 1,
    unitPrice: 1020,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "",
    conceptEn: "EQUIPMENT INTERCHANGE RECEIPT (EIR)",
    conceptZh: "设备交接单费 (EIR)",
    conceptEs: "Recibo de intercambio de equipo (EIR)",
    section: "foreign",
    unitOfMeasure: "container",
    unit: 1,
    unitPrice: 30,
    currency: "USD",
    remark: `${ORIGIN_PENDING_FX_REMARK} (译名待审 / translation pending review)`,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "ODOC",
    conceptEn: "ORIGIN DOCUMENTATION FEE",
    conceptZh: "起运港文件费",
    conceptEs: "Documentación en origen",
    section: "foreign",
    unitOfMeasure: "bl",
    unit: 1,
    unitPrice: 450,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "OSECU",
    conceptEn: "ORIGIN SECURITY",
    conceptZh: "起运港安保费",
    conceptEs: "Seguridad en origen",
    section: "foreign",
    unitOfMeasure: "container",
    unit: 1,
    unitPrice: 30,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "SEAL",
    conceptEn: "SEAL FEE",
    conceptZh: "铅封费",
    conceptEs: "Cargo de sello (precinto)",
    section: "foreign",
    unitOfMeasure: "container",
    unit: 1,
    unitPrice: 50,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "VGM",
    conceptEn: "VGM FEE",
    conceptZh: "VGM 称重申报费",
    conceptEs: "Cargo VGM",
    section: "foreign",
    unitOfMeasure: "container",
    unit: 1,
    unitPrice: 50,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "MANI",
    conceptEn: "MANIFEST FEE",
    conceptZh: "舱单费",
    conceptEs: "Cargo de manifiesto",
    section: "foreign",
    unitOfMeasure: "bl",
    unit: 1,
    unitPrice: 100,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "ECCLR",
    conceptEn: "EXPORT CUSTOMS CLEARANCE",
    conceptZh: "出口报关费",
    conceptEs: "Despacho de exportación",
    section: "foreign",
    unitOfMeasure: "bl",
    unit: 1,
    unitPrice: 100,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "PORT OF ORIGIN",
    code: "TLX",
    conceptEn: "TELEX RELEASE",
    conceptZh: "电放费",
    conceptEs: "Liberación telex (BL)",
    section: "foreign",
    unitOfMeasure: "bl",
    unit: 1,
    unitPrice: 450,
    currency: "USD",
    remark: ORIGIN_PENDING_FX_REMARK,
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  // --- MEXICO LOCAL CHARGES (Jose's 11 rows, unchanged) ---------------------
  {
    category: "SHIPPING LINE",
    code: "D/O FEE",
    conceptEn: "DELIVERY ORDER FEE",
    conceptZh: "换单费",
    unit: 1,
    unitPrice: "AT COST",
    currency: "MXN",
    remark: "Unreasonable shipping charges will be reimbursed.",
    isAtCost: true,
    source: "atcost",
    calcRef: null,
  },
  {
    category: "SHIPPING LINE",
    code: "DESTINATION HANDLING FEE",
    conceptEn: "DESTINATION HANDLING FEE",
    conceptZh: "换单服务费",
    unit: 1,
    unitPrice: 1000,
    currency: "MXN",
    remark: "per container",
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "SHIPPING LINE",
    code: "",
    conceptEn: "DESTINATION CONTAINER DETENTION",
    conceptZh: "目的港集装箱超期费",
    unit: 1,
    unitPrice: "AT COST",
    currency: "USD",
    remark: "The default free time for container usage is 21 days",
    isAtCost: true,
    source: "calc",
    calcRef: { module: "handover", field: "demurrage" },
  },
  {
    category: "PORT FEES",
    code: "DPCH",
    conceptEn: "DESTINATION PORT CHARGES",
    conceptZh: "目的港码头操作费",
    unit: 1,
    unitPrice: "AT COST",
    currency: "MXN",
    remark: "per container",
    isAtCost: true,
    source: "calc",
    calcRef: { module: "customs", field: "terminalFixed" },
  },
  {
    category: "PORT FEES",
    code: "DSTR",
    conceptEn: "DESTINATION YARD STORAGE FEE",
    conceptZh: "目的港堆存费",
    unit: 1,
    unitPrice: "AT COST",
    currency: "MXN",
    remark: "7 days free storage included. Charges apply beyond free time",
    isAtCost: true,
    source: "calc",
    calcRef: { module: "customs", field: "terminalStorage" },
  },
  {
    category: "CUSTOMS CLEARANCE",
    code: "CCLR",
    conceptEn: "IMPORT CUSTOMS CLEARANCE",
    conceptZh: "进口清关服务费",
    unit: 1,
    unitPrice: 6000,
    currency: "MXN",
    remark: "Each customs declaration / commercial invoice",
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "TRANSPORTATION",
    code: "",
    conceptEn: "SINGLE",
    conceptZh: "单拖",
    unit: 1,
    unitPrice: 68000,
    currency: "MXN",
    remark: "Weight ≤ 25 tons",
    isAtCost: false,
    source: "calc",
    calcRef: { module: "inland", field: "sencillo" },
  },
  {
    category: "TRANSPORTATION",
    code: "",
    conceptEn: "FULL",
    conceptZh: "双拖",
    unit: 1,
    unitPrice: 96000,
    currency: "MXN",
    remark: "Weight ≤ 45 tons",
    isAtCost: false,
    source: "calc",
    calcRef: { module: "inland", field: "full" },
  },
  {
    category: "TRANSPORTATION",
    code: "",
    conceptEn: "DESTINATION OVER WEIGHT CHARGE",
    conceptZh: "超重费",
    unit: 1,
    unitPrice: 5000,
    currency: "MXN",
    remark: "Per ton / Up to 5 tons",
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "TRANSPORTATION",
    code: "",
    conceptEn: "DESTINATION DETENTION",
    conceptZh: "压车费",
    unit: 1,
    unitPrice: 6000,
    currency: "MXN",
    remark: "12 hours of free loading/unloading time per container per day",
    isAtCost: false,
    source: "manual",
    calcRef: null,
  },
  {
    category: "DUTY",
    code: "PEDIMENTO",
    conceptEn: "PEDIMENTO",
    conceptZh: "进口税金",
    unit: null,
    unitPrice: "AT COST",
    currency: "",
    remark: "Payment to the customs broker / PECE",
    isAtCost: true,
    source: "atcost",
    calcRef: null,
  },
]);

const LEGACY_INSURANCE_NOTE = Object.freeze({
  en: "The transport fee excludes cargo insurance. If insurance is required, it will be 0.25% of the insured value plus 16% VAT.",
  zh: "运费不含货物保险；如需投保，按保额的 0.25% 加收，并另加 16% 增值税。",
  es: "",
});
const INSURANCE_NOTE = Object.freeze({
  en: "The transport fee excludes cargo insurance. Optional cargo insurance costs 0.4% of the cargo value plus 16% VAT.",
  zh: "运费不含货物保险。如需投保，保险费按货值的 0.4% 计收，另加 16% 增值税。",
  es: "El transporte no incluye el seguro de carga. El seguro opcional cuesta el 0.4% del valor de la mercancía más el 16% de IVA.",
});

// Drafts originally stored only note IDs. Keep the selected insurance wording
// consistent in the historical editor and PDF after the library is upgraded.
function quoteNotesForHeader(notes = [], header = {}) {
  const id = header.legacyInsuranceNoteId;
  if (!id) return notes;
  // An administrator may retire the library entry after migration. Keep it
  // available only to this draft. Its noteIds still decide whether it prints.
  if (!notes.some((note) => note.id === id)) return [...notes, { id, ...LEGACY_INSURANCE_NOTE }];
  return notes.map((note) => note.id === id ? { ...note, ...LEGACY_INSURANCE_NOTE } : note);
}

// Bilingual fixed clauses (spec §4). Decoupled from the app's zh/es i18n (D3):
// the quote document is always EN + 中文.
const QUOTE_NOTES = Object.freeze([
  {
    // K5 (20260614): provisional wording for the dual-currency display — PENDING
    // Jose's final confirmation at the review meeting. Coordinated with the VAT
    // clause in docs/BRAND_NOTES.md. Revert/adjust if Jose changes the wording.
    en: "Tax treatment follows the conditions stated in this quotation.",
    zh: "税费处理以本报价所列条件为准。",
  },
  {
    en: "Any costs not caused by our company will be charged based on actual expenses.",
    zh: "非我方原因产生的任何费用，将按实际发生金额收取。",
  },
  INSURANCE_NOTE,
  {
    en: "Any exchange rate differences will be settled based on the exchange rate on the invoicing date.",
    zh: "任何汇率差异均按开票当日汇率结算。",
  },
  {
    en: "This quotation is valid for 90 days.",
    zh: "本报价有效期为 90 天。",
  },
]);

// Q3-Q6 (20260617): header dropdown option sets. Standard trade codes — rendered
// as code = value = label (no translation needed) except department, which keeps
// its i18n labels. parseQuoteHeader normalizes against these; values not in the
// list are cleared. Cargo types below are legacy defaults; the current list and
// its display names are maintained in quote settings.
const QUOTE_DEPARTMENT_OPTIONS = Object.freeze(["OCEAN", "AIR", "INLAND"]);
const QUOTE_INCOTERM_OPTIONS = Object.freeze([
  "EXW", "FCA", "FAS", "FOB", "CFR", "CIF", "CPT", "CIP", "DAP", "DPU", "DDP", "DAT",
]);
const QUOTE_TRANSPORT_MODE_OPTIONS = Object.freeze([
  "AIR", "SEA", "FSA", "FAS", "ROA", "RAI", "COU",
]);
const QUOTE_CARGO_TYPE_OPTIONS = Object.freeze([
  "FCL", "LCL", "BBK", "AIR",
]);

function normalizeQuoteCargoCode(value) {
  if (typeof value !== "string") return "";
  const code = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(code) ? code.toUpperCase() : "";
}

// Validate before saving so a malformed editor request cannot partially replace
// the configured list. Normalization below is also safe for legacy stored data.
function validateQuoteCargoTypes(value) {
  if (!Array.isArray(value) || value.length > 100) return "invalid_cargo_types";
  const codes = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return "invalid_cargo_types";
    }
    const code = normalizeQuoteCargoCode(entry.code);
    if (!code) return "invalid_cargo_type_code";
    if (typeof entry.label !== "string" || !entry.label.trim() || entry.label.trim().length > 120) {
      return "invalid_cargo_type_label";
    }
    if (typeof entry.enabled !== "boolean") return "invalid_cargo_type_enabled";
    if (codes.has(code)) return "duplicate_cargo_type_code";
    codes.add(code);
  }
  return "";
}

function normalizeQuoteCargoTypes(value) {
  // An explicit empty list is an administrator's configuration, not a seed cue.
  if (!Array.isArray(value)) {
    return QUOTE_CARGO_TYPE_OPTIONS.map((code) => ({ code, label: code, enabled: true }));
  }
  const codes = new Set();
  const entries = [];
  for (const entry of value.slice(0, 100)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const code = normalizeQuoteCargoCode(entry.code);
    const label = typeof entry.label === "string" ? entry.label.trim().slice(0, 120) : "";
    if (!code || !label || codes.has(code)) continue;
    codes.add(code);
    entries.push({ code, label, enabled: entry.enabled === true });
  }
  return entries;
}

// Q7.3: unit of measure (separate from the numeric qty). Stored as a code;
// labels are resolved per language in the view via i18n (quote.uom_*).
const QUOTE_UOM_OPTIONS = Object.freeze([
  "container", "bl", "shipment", "truck", "kg", "ton", "cbm", "chargeable", "flat", "occurrence", "piece", "vehicle", "day",
]);

const DEFAULT_QUOTE_HEADER = Object.freeze({
  operation: "IMPORT",
  department: "OCEAN",
  transportMode: "SEA",
  incoterm: "CIF",
  pol: "CHINA",
  pod: "MANZANILLO",
  commodity: "",
  cargoType: "FCL",
  delivery: "",
});

function isAtCostValue(value) {
  return String(value ?? "").trim().toUpperCase() === "AT COST";
}

function toNumber(value, fallback = 0) {
  const parsed = Number(String(value ?? "").replace(/,/g, "").trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function roundMoney(value) {
  const cents = Number(value) * 100;
  return Math.round(cents + Number.EPSILON * Math.max(1, Math.abs(cents))) / 100;
}

function formatMoney(value) {
  return Number(roundMoney(value)).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

// --- Fee-code controlled vocabulary (docs/reference/fee-codes.csv) -----------
let feeCodesCache = null;
// Q8 (20260617): fee codes carry en + optional zh/es names. The base file
// (fee-codes.csv: code,en) stays the 345-row source of truth; ZH/ES translations
// live in an optional merge file (fee-code-i18n.csv: code,zh,es) so they can be
// filled/reviewed incrementally without rewriting the base. Missing zh/es fall
// back to en. `description` is kept = en for back-compat.
function loadFeeCodeI18n() {
  const out = new Map();
  const i18nPath = path.join(__dirname, "../../docs/reference/fee-code-i18n.csv");
  try {
    const raw = fs.readFileSync(i18nPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length);
    for (let i = 1; i < lines.length; i += 1) {
      const parts = lines[i].split(",");
      const code = (parts[0] || "").trim();
      if (!code) continue;
      out.set(code, {
        zh: (parts[1] || "").trim(),
        es: (parts[2] || "").trim(),
      });
    }
  } catch (_error) {
    // optional file
  }
  return out;
}

function loadFeeCodes() {
  if (feeCodesCache) {
    return feeCodesCache;
  }
  const csvPath = path.join(__dirname, "../../docs/reference/fee-codes.csv");
  try {
    const raw = fs.readFileSync(csvPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length);
    const i18n = loadFeeCodeI18n();
    const rows = [];
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      const comma = line.indexOf(",");
      if (comma < 0) {
        continue;
      }
      const code = line.slice(0, comma).trim();
      const en = line.slice(comma + 1).trim();
      if (code) {
        const tr = i18n.get(code) || {};
        rows.push({
          code,
          en,
          zh: tr.zh || "",
          es: tr.es || "",
          description: en, // back-compat
        });
      }
    }
    feeCodesCache = rows;
  } catch (_error) {
    feeCodesCache = [];
  }
  return feeCodesCache;
}

// Resolve a fee code's concept name for a language (zh/es fall back to en).
function feeConceptForLang(feeRow, lang) {
  if (!feeRow) return "";
  if (lang === "zh") return feeRow.zh || feeRow.en || "";
  if (lang === "es") return feeRow.es || feeRow.en || "";
  return feeRow.en || "";
}

// --- Quote number ------------------------------------------------------------
function generateQuoteNumber(settings = {}) {
  const prefix =
    typeof settings.quoteNumberPrefix === "string" ? settings.quoteNumberPrefix : "ELCMEX-SI-";
  const suffix =
    typeof settings.quoteNumberSuffix === "string" ? settings.quoteNumberSuffix : "E";
  const pad = Math.min(8, Math.max(1, Math.trunc(Number(settings.quoteNumberPad) || 3)));
  const nextSeq = Math.max(0, Math.trunc(Number(settings.lastQuoteSeq) || 0)) + 1;
  const number = `${prefix}${String(nextSeq).padStart(pad, "0")}${suffix}`;
  return { number, nextSeq };
}

// Seed a fresh set of editable line items (new ids) from the template rows.
// mexico_only drops the NO MEXICO (foreign) rows so a fresh quote = legacy 11
// rows; ocean_mexico keeps both sections (foreign first).
function buildInitialLineItems(quoteMode = "mexico_only", templates = QUOTE_TEMPLATE_ROWS) {
  const mode = normalizeQuoteMode(quoteMode);
  const rows =
    mode === "ocean_mexico"
      ? templates
      : templates.filter((row) => row.section !== "foreign");
  return rows.filter((row) => row.enabled !== false).map((row, index) => ({
    ...row,
    included: row.included ?? !row.selectionRequired,
    calcRef: row.calcRef ? { ...row.calcRef } : null,
    id: row.id || `li-${index + 1}`,
  }));
}

// Fresh copies (new ids) of just the NO MEXICO (foreign) preset rows.
function buildForeignLineItems(templates = QUOTE_TEMPLATE_ROWS) {
  return templates.filter((row) => row.section === "foreign" && row.enabled !== false).map(
    (row, index) => ({
      ...row,
      included: row.included ?? !row.selectionRequired,
      calcRef: row.calcRef ? { ...row.calcRef } : null,
      id: row.id || `li-fgn-${index + 1}`,
    })
  );
}

// Make an existing set of line items consistent with the selected mode:
// - mexico_only: drop every foreign row.
// - ocean_mexico: ensure the foreign block exists; when it is entirely missing
//   (e.g. switching up from mexico_only, or an old draft), prepend a fresh copy.
//   Idempotent: a recompute that already has foreign rows is left untouched so
//   operator edits to those rows survive.
function reconcileLineItemsForMode(lineItems = [], quoteMode = "mexico_only", templates = QUOTE_TEMPLATE_ROWS, preserveInactive = false) {
  const mode = normalizeQuoteMode(quoteMode);
  if (mode === "mexico_only") {
    return preserveInactive ? lineItems : lineItems.filter((row) => row.section !== "foreign");
  }
  if (lineItems.some((row) => row.section === "foreign")) {
    return lineItems;
  }
  return [...buildForeignLineItems(templates), ...lineItems];
}

// --- Currency conversion (indicative only) -----------------------------------
function convertAmount(amount, from, to, pairs = []) {
  if (!from || !to || from === to) {
    return amount;
  }
  const direct = pairs.find((pair) => pair.base === from && pair.quote === to);
  if (direct && Number.isFinite(Number(direct.rate))) {
    return amount * Number(direct.rate);
  }
  const inverse = pairs.find((pair) => pair.base === to && pair.quote === from);
  if (inverse && Number(inverse.rate)) {
    return amount / Number(inverse.rate);
  }
  return null;
}

// Per-row total + subtotals by currency. AT COST rows never contribute.
function computeQuoteTotals(lineItems = [], options = {}) {
  const pairs = options.exchangeRates?.pairs || [];
  const subtotals = {};
  const rows = lineItems.map((item) => {
    const pricing = calculateCharge(item);
    const atCost = Boolean(item.isAtCost) || isAtCostValue(item.unitPrice);
    const absent = (value) => value == null || String(value).trim() === "";
    const unit = absent(item.unit) ? null : toNumber(item.unit, null);
    const unitPrice = atCost || absent(item.unitPrice) ? null : toNumber(item.unitPrice, null);
    const total = pricing.total;
    const totalMax = pricing.totalMax;
    const hasRange = totalMax !== null;
    const contingent = item.chargeKind === "contingent";
    if (total !== null && !contingent && item.included !== false && !hasRange && item.currency) {
      subtotals[item.currency] = roundMoney((subtotals[item.currency] || 0) + total);
    }
    return {
      ...item,
      priceType: pricing.priceType,
      percentageRate: pricing.percentageRate,
      cargoValue: pricing.cargoValue,
      pricingStatus: pricing.status,
      pricingErrors: pricing.errors,
      rateLabel: pricing.rateLabel,
      isAtCost: atCost,
      unit,
      unitPrice: atCost ? "AT COST" : unitPrice,
      total,
      totalMax,
      totalLabel: pricing.status === "atcost" ? "AT COST" : total === null ? "—" : hasRange ? `${formatMoney(total)}–${formatMoney(totalMax)}` : formatMoney(total),
      unitPriceLabel: pricing.priceType === "percentage" ? pricing.rateLabel : atCost ? "AT COST" : unitPrice === null ? "—" : hasRange ? `${formatMoney(unitPrice)}–${formatMoney(item.unitPriceMax)}` : formatMoney(unitPrice),
    };
  });

  const subtotalList = Object.entries(subtotals).map(([currency, amount]) => ({
    currency,
    amount: roundMoney(amount),
    amountLabel: formatMoney(amount),
  }));

  let indicative = null;
  if (options.showIndicativeConversion && subtotalList.length) {
    const target = options.indicativeCurrency || "MXN";
    let sum = 0;
    let ok = true;
    for (const entry of subtotalList) {
      const converted = convertAmount(entry.amount, entry.currency, target, pairs);
      if (converted === null) {
        ok = false;
        break;
      }
      sum += converted;
    }
    if (ok) {
      indicative = {
        currency: target,
        amount: roundMoney(sum),
        amountLabel: formatMoney(sum),
        asOfDate: options.exchangeRates?.asOfDate || null,
      };
    }
  }

  // R4 dual-currency display (report layer). Additive: existing rows / subtotals
  // / indicative are unchanged. Convert every priced row to a single MXN base
  // (pretax), then present two prices with independent IVA toggles:
  //   MXN price = mxnBase x (1 + ivaMxn)        (default ivaMxn = 0,    sin IVA)
  //   USD price = mxnBase / fx(USD->MXN) x (1 + ivaUsd)  (default ivaUsd = 0.16, con IVA)
  // FX comes from the system rates (exchangeRates); when unavailable the USD
  // side degrades to null (rendered as "—") without blocking the MXN side.
  let dualTotals = null;
  if (options.dualCurrency) {
    const baseCurrency = options.baseCurrency || "MXN";
    const ivaMxn = Number.isFinite(Number(options.ivaMxn)) ? Number(options.ivaMxn) : 0;
    const ivaUsd = Number.isFinite(Number(options.ivaUsd)) ? Number(options.ivaUsd) : 0.16;

    let mxnBase = 0;
    let baseOk = true;
    for (const entry of subtotalList) {
      const converted = convertAmount(entry.amount, entry.currency, baseCurrency, pairs);
      if (converted === null) {
        baseOk = false;
        break;
      }
      mxnBase += converted;
    }
    mxnBase = roundMoney(mxnBase);

    const usdBase = baseOk ? convertAmount(mxnBase, baseCurrency, "USD", pairs) : null;
    const usdToMxn = pairs.find((p) => p.base === "USD" && p.quote === "MXN");
    dualTotals = {
      mxn: {
        base: mxnBase,
        iva: ivaMxn,
        shown: baseOk ? roundMoney(mxnBase * (1 + ivaMxn)) : null,
        shownLabel: baseOk ? formatMoney(mxnBase * (1 + ivaMxn)) : null,
      },
      usd: {
        iva: ivaUsd,
        shown: usdBase === null ? null : roundMoney(usdBase * (1 + ivaUsd)),
        shownLabel: usdBase === null ? null : formatMoney(usdBase * (1 + ivaUsd)),
      },
      fxRate: usdToMxn ? Number(usdToMxn.rate) : null,
      fxAsOf: options.exchangeRates?.asOfDate || null,
    };
  }

  return { rows, subtotals: subtotalList, indicative, dualTotals };
}

// --- Calculator pulls (D1) ---------------------------------------------------
// Calculators are injected by the caller (server.js) to keep this module free of
// require cycles. Fills calc-mapped rows in place; never throws on missing data.
function pullCalculatorValues({ shippingData, inputs = {}, lineItems = [], calculators = {}, t }) {
  const items = lineItems.map((item) => ({ ...item }));
  const setRow = (module, field, patch) => {
    const row = items.find(
      (item) => item.calcRef?.module === module && item.calcRef?.field === field
    );
    if (row) {
      Object.assign(row, patch);
    }
  };
  const quantity = Math.max(1, Math.trunc(toNumber(inputs.quantity, 1)) || 1);
  const containerKey = String(inputs.containerTypeKey || "").trim();
  const exchangeRates = shippingData?.exchangeRates;
  const tt = typeof t === "function" ? t : (key) => key;

  // #3 handover demurrage
  try {
    const handover = shippingData?.modules?.handover;
    const line =
      handover?.shippingLines?.find((entry) => entry.id === inputs.shippingLineId) ||
      handover?.shippingLines?.[0];
    if (handover && line && calculators.computeHandoverCalculator) {
      const groupKey =
        containerKey || handover.containerTypes?.[0]?.key || line.containerGroups?.[0]?.key || "";
      const result = calculators.computeHandoverCalculator(
        line,
        {
          shippingLineId: line.id,
          blCount: 1,
          demurrageDays: Math.max(0, Math.trunc(toNumber(inputs.demurrageDays, 0))),
          priceMode: "pretax",
          quoteCurrency: "USD",
          businessNature: "handover_only",
          taxOverrides: {},
          containerRows: [{ containerGroupKey: groupKey, quantity }],
        },
        {
          exchangeRates,
          settings: handover.settings,
          containerTypes: handover.containerTypes,
        },
        { t: tt }
      );
      const amount = result?.demurrage?.pretaxTotal;
      // Only fill when there is a real positive charge; otherwise keep the
      // template's AT COST default (e.g. demurrageDays=0 -> 0, not "0.00 USD").
      if (Number.isFinite(amount) && amount > 0) {
        setRow("handover", "demurrage", {
          unitPrice: roundMoney(amount),
          unit: 1,
          currency: result.quoteCurrency || "USD",
          isAtCost: false,
          source: "calc",
        });
      }
    }
  } catch (_error) {
    /* leave default on any calculator error */
  }

  // #4 customs terminalFixed + #5 customs terminalStorage
  try {
    const customs = shippingData?.modules?.customs;
    if (customs && calculators.computeCustomsCalculator && customs.ports?.length) {
      const line =
        customs.shippingLines?.find((entry) => entry.id === inputs.shippingLineId) ||
        customs.shippingLines?.[0];
      const port =
        customs.ports.find((entry) => entry.id === inputs.portId) || customs.ports[0];
      const terminal =
        port?.terminals?.find((entry) => entry.id === inputs.terminalId) ||
        port?.terminals?.[0];
      const groupKey = containerKey || customs.containerTypes?.[0]?.key || "";
      const result = calculators.computeCustomsCalculator(
        customs,
        {
          shippingLineId: line?.id || "",
          portId: port?.id || "",
          terminalId: terminal?.id || "",
          yardId: "",
          storageDays: Math.max(0, Math.trunc(toNumber(inputs.storageDays, 0))),
          priceMode: "pretax",
          quoteCurrency: "MXN",
          businessNature: "customs_only",
          taxOverrides: {},
          containerRows: [{ containerGroupKey: groupKey, quantity }],
        },
        { exchangeRates },
        { t: tt }
      );
      if (Number.isFinite(result?.terminalFixed?.pretaxTotal) && result.terminalFixed.pretaxTotal > 0) {
        setRow("customs", "terminalFixed", {
          unitPrice: roundMoney(result.terminalFixed.pretaxTotal),
          unit: 1,
          currency: result.quoteCurrency || "MXN",
          isAtCost: false,
          source: "calc",
        });
      }
      if (Number.isFinite(result?.terminalStorage?.pretaxTotal) && result.terminalStorage.pretaxTotal > 0) {
        setRow("customs", "terminalStorage", {
          unitPrice: roundMoney(result.terminalStorage.pretaxTotal),
          unit: 1,
          currency: result.quoteCurrency || "MXN",
          isAtCost: false,
          source: "calc",
        });
      }
    }
  } catch (_error) {
    /* leave defaults */
  }

  // #7 inland sencillo + #8 inland full
  try {
    const inland = shippingData?.modules?.inland;
    const destinationId = String(inputs.destinationId || "").trim();
    if (inland && destinationId && calculators.computeInlandCalculator) {
      for (const serviceType of ["sencillo", "full"]) {
        const result = calculators.computeInlandCalculator(
          inland,
          {
            destinationId,
            serviceType,
            quantity,
            priceMode: "pretax",
            taxRateOverride: "default",
            precisePointId: "",
          },
          { t: tt }
        );
        if (result && !result.noRate && Number.isFinite(result.maxRate) && result.maxRate > 0) {
          setRow("inland", serviceType, {
            unitPrice: roundMoney(result.maxRate),
            unit: quantity,
            currency: result.quoteCurrency || "MXN",
            isAtCost: false,
            source: "calc",
          });
        }
      }
    }
  } catch (_error) {
    /* leave defaults */
  }

  return items;
}

// Group computed rows for rendering, in the fixed category order.
function groupRowsForRender(rows = []) {
  return QUOTE_GROUP_ORDER.map((category) => ({
    category,
    items: rows.filter((row) => row.category === category),
  })).filter((group) => group.items.length);
}

// Q7.3: split rows into the NO MEXICO (origin/China side) and MEXICO LOCAL
// sections, each grouped by category. Sections with no rows are dropped.
const QUOTE_SECTION_ORDER = Object.freeze(["foreign", "mexico"]);
function groupRowsBySection(rows = []) {
  return QUOTE_SECTION_ORDER.map((section) => ({
    section,
    groups: groupRowsForRender(
      rows.filter((row) => (row.section === "foreign" ? "foreign" : "mexico") === section)
    ),
  })).filter((entry) => entry.groups.length);
}

// Resolve the cached driving route (origin -> destination) for a quote so the
// document can show distance / duration / via-cities. Pure data lookup over the
// inland module — no network. Returns null when the destination or its cached
// route is unknown (the document then renders a "—" placeholder, never crashes).
function resolveQuoteRoute(inlandModule = {}, destinationId, originId) {
  const destId = String(destinationId || "").trim();
  if (!destId) {
    return null;
  }
  const origins = inlandModule.origins || [];
  const origin = (originId && origins.find((o) => o.id === originId)) || origins[0] || null;
  const dest = (inlandModule.destinations || []).find((d) => d.id === destId) || null;
  const route = (inlandModule.routeCache || []).find(
    (rc) =>
      rc.destinationId === destId &&
      rc.targetType === "destination" &&
      (!origin || rc.originId === origin.id)
  );
  if (!route) {
    return null;
  }
  // S5: use EFFECTIVE values so an operator's manual override wins per-field.
  const eff = effectiveRoute(route);
  return {
    originName: origin ? origin.name : "",
    destName: dest ? dest.name : destId,
    distanceKm: eff.distanceKm ?? null,
    durationMin: eff.durationMin ?? null,
    viaCities: Array.isArray(eff.viaCities) ? eff.viaCities : [],
    hasFerry: Boolean(eff.hasFerry),
    stale: Boolean(eff.stale),
    source: eff.source,
  };
}

module.exports = {
  QUOTE_TEMPLATE_VERSION,
  QUOTE_GROUP_ORDER,
  QUOTE_TEMPLATE_ROWS,
  QUOTE_MODES,
  normalizeQuoteMode,
  QUOTE_NOTES,
  LEGACY_INSURANCE_NOTE,
  INSURANCE_NOTE,
  quoteNotesForHeader,
  DEFAULT_QUOTE_HEADER,
  QUOTE_DEPARTMENT_OPTIONS,
  QUOTE_INCOTERM_OPTIONS,
  QUOTE_TRANSPORT_MODE_OPTIONS,
  QUOTE_CARGO_TYPE_OPTIONS,
  normalizeQuoteCargoCode,
  normalizeQuoteCargoTypes,
  validateQuoteCargoTypes,
  QUOTE_UOM_OPTIONS,
  isAtCostValue,
  toNumber,
  roundMoney,
  formatMoney,
  loadFeeCodes,
  feeConceptForLang,
  generateQuoteNumber,
  buildInitialLineItems,
  buildForeignLineItems,
  reconcileLineItemsForMode,
  computeQuoteTotals,
  pullCalculatorValues,
  groupRowsForRender,
  groupRowsBySection,
  resolveQuoteRoute,
};
