// December terms, catalog upgrades and destination settings. Synthetic data
// only. No file writes, server, live FX, database or production dependencies.
"use strict";
const assert = require("node:assert/strict");
process.env.STORAGE_DRIVER = "json";
process.env.SKIP_FX_REFRESH = "1";
const { normalizeQuoteModuleData: normalize } = require("../src/lib/store/normalize-quote");
const { normalizeDeliveryAddresses, getQuoteDefaultCurrency, validateQuoteFeeTemplates } = require("../src/lib/quote-config");
const { computeQuoteTotals, LEGACY_INSURANCE_NOTE, quoteNotesForHeader } = require("../src/lib/quote");
const { buildQuoteFormData, assembleQuoteView } = require("../src/lib/views");
const { decompose, assemble } = require("../src/lib/db/relational-map");
const { renderQuoteHtml } = require("../src/lib/quote-pdf");

const byId = (rows, id) => rows.find((row) => row.id === id);
const view = (quote, form) => assembleQuoteView(quote, form, { modules: { quote, inland: {} } });
const fresh = normalize({});
const fees = fresh.settings.feeTemplates;
const cleaning = byId(fees, "container-cleaning");
const inspection = byId(fees, "customs-inspection");
const filing = byId(fees, "mv-filing");
assert.equal(filing.unitOfMeasure, "bl");
assert.equal(filing.conceptEn, "MV Electronic Filing Fee");
assert.equal(byId(fees, "customs-service").unitOfMeasure, "container");
for (const fee of [cleaning, inspection]) {
  assert.match(fee.remark, /AT COST.*实报实销/);
  assert.equal(fee.chargeKind, "contingent");
}
const ranges = computeQuoteTotals([cleaning, inspection]);
assert.deepEqual(ranges.subtotals, []);
assert.deepEqual(ranges.rows.map((row) => row.unitPriceLabel), ["800.00–2,000.00", "8,000.00–10,000.00"]);

const previous = structuredClone(fresh);
previous.settings.feeTemplateConfigVersion = 3;
const card = previous.settings.rateCardDefaults.FCL;
for (const rows of [previous.settings.feeTemplates, card.rows]) {
  byId(rows, "mv-filing").unitOfMeasure = "container";
  byId(rows, "container-cleaning").remark = cleaning.remark.slice(cleaning.remark.indexOf("Charged by"));
  byId(rows, "customs-inspection").remark = "海关查验费由码头收取，金额未含税。Charged by the terminal before VAT.";
}
byId(previous.settings.feeTemplates, "mv-filing").unitPrice = 1250;
byId(card.rows, "mv-filing").cells["20GP"].unitPrice = 1020;
const insurance = { id: "insurance", ...LEGACY_INSURANCE_NOTE };
previous.notes = [insurance];
previous.drafts = [
  { id: "historic", header: { cargoType: "FCL", rateCardsByType: { FCL: card }, delivery: "Old address" },
    lineItems: previous.settings.feeTemplates, noteIds: [insurance.id] },
  { id: "no-notes", header: { notesSelectionExplicit: true }, noteIds: [] },
  { id: "implicit", header: {}, noteIds: [] },
];
previous.settings.deliveryAddresses = ["  Door 1 ", null, 42, " ", "Door 2", "Door 1"];
const upgraded = normalize(previous);
assert.deepEqual(upgraded.settings.deliveryAddresses, ["Door 1", "Door 2"]);
assert.deepEqual(fresh.settings.deliveryAddresses, []);
assert.deepEqual(normalizeDeliveryAddresses("invalid"), []);
for (const rows of [upgraded.settings.feeTemplates, upgraded.settings.rateCardDefaults.FCL.rows]) {
  assert.equal(byId(rows, "mv-filing").unitOfMeasure, "bl");
  assert.equal(byId(rows, "container-cleaning").remark, cleaning.remark);
  assert.equal(byId(rows, "customs-inspection").remark, inspection.remark);
}
assert.equal(byId(upgraded.settings.feeTemplates, "mv-filing").unitPrice, 1250);
assert.equal(byId(upgraded.settings.rateCardDefaults.FCL.rows, "mv-filing").cells["20GP"].unitPrice, 1020);
const [historical, cleared, implicit] = upgraded.drafts;
assert.equal(historical.header.delivery, "Old address");
for (const rows of [historical.lineItems, historical.header.rateCardsByType.FCL.rows]) {
  assert.equal(byId(rows, "mv-filing").unitOfMeasure, "container");
  assert.doesNotMatch(byId(rows, "container-cleaning").remark, /AT COST/);
}
assert.equal(cleared.header.legacyInsuranceNoteId, undefined);
assert.equal(implicit.header.legacyInsuranceNoteId, insurance.id);
assert.deepEqual(quoteNotesForHeader(upgraded.notes, historical.header), [insurance]);
const posted = { quoteFormPresent: "1", note_sel: [insurance.id], taxTreatment: "mexico_included" };
const reopened = buildQuoteFormData(upgraded, { ...posted, draftId: historical.id });
assert.match(view(upgraded, reopened).notes[0].en, /0\.25% of the insured value plus 16% VAT/);
const current = view(upgraded, buildQuoteFormData(upgraded, { ...posted, legacyInsuranceNoteId: insurance.id }));
assert.match(current.notes[0].en, /0\.4% of the cargo value plus 16% VAT/);
assert.match(current.notes[0].zh, /货值的 0\.4%.*另加 16% 增值税/);
assert.match(current.notes[0].es, /0\.4%.*16% de IVA/);
assert.deepEqual(current.subtotals, []);
assert.deepEqual(view(upgraded, buildQuoteFormData(upgraded, { ...posted, note_sel: [] })).notes, []);

const custom = structuredClone(previous);
custom.notes[0].es = "Condición personalizada";
byId(custom.settings.feeTemplates, "mv-filing").unitOfMeasure = "shipment";
byId(custom.settings.feeTemplates, "container-cleaning").remark = "";
byId(custom.settings.feeTemplates, "customs-inspection").remark = "Custom";
custom.settings.rateCardDefaults.FCL.rows = [];
const preserved = normalize(custom);
assert.deepEqual(preserved.notes, custom.notes);
assert.deepEqual(preserved.settings.feeTemplates, custom.settings.feeTemplates);
assert.deepEqual(preserved.settings.rateCardDefaults.FCL.rows, []);
assert.deepEqual(normalize({ settings: { feeTemplateConfigVersion: 3, feeTemplates: [] } }).settings.feeTemplates, []);
assert.deepEqual(normalize({ ...previous, settings: upgraded.settings }).notes, [insurance], "no repeat migration");

const cny = normalize({ settings: { ...upgraded.settings, defaultQuoteCurrency: "CNY",
  defaultCurrencyByCategory: { "PORT OF ORIGIN": "CNY" }, feeTemplates: [{ ...filing, currency: "CNY" }] },
  drafts: [...upgraded.drafts, { id: "price", lineItems: [{ ...filing, currency: "CNY", unitPrice: 42 }] }] });
assert.equal(getQuoteDefaultCurrency("PORT OF ORIGIN", cny.settings), "CNY");
assert.equal(cny.settings.defaultQuoteCurrency, "CNY");
assert.equal(validateQuoteFeeTemplates(cny.settings.feeTemplates), "");
assert.equal(cny.settings.feeTemplates[0].currency, "CNY");
const totals = computeQuoteTotals(cny.drafts.at(-1).lineItems, { showIndicativeConversion: true, indicativeCurrency: "MXN" });
assert.deepEqual(totals.subtotals.map((row) => [row.currency, row.amount]), [["CNY", 42]]);
assert.equal(totals.indicative, null);
for (const source of [upgraded, cny]) {
  assert.equal(JSON.stringify(normalize(source)), JSON.stringify(source), "byte-stable normalized state");
  const tables = JSON.parse(JSON.stringify(decompose({ modules: { quote: source } })));
  assert.deepEqual(normalize(assemble(tables).modules.quote), source, "relational JSONB round-trip");
}

async function checkExport() {
  const freshView = view(fresh, buildQuoteFormData(fresh, { cargoType: "FCL", quoteLang: "EN" }));
  const html = await renderQuoteHtml(freshView);
  assert.ok(html.includes("0.4% of the cargo value plus 16% VAT"));
  assert.ok(html.includes(cleaning.remark) && html.includes(inspection.remark));
  const oldHtml = await renderQuoteHtml(view(upgraded, reopened));
  assert.ok(oldHtml.includes("0.25% of the insured value plus 16% VAT") && !oldHtml.includes("0.4% of the cargo value"));
  console.log("audit-quote-dec-terms-test: passed (terms, fee templates, snapshots, destinations, CNY, JSONB, export)");
}
checkExport().catch((error) => { console.error(error); process.exitCode = 1; });
