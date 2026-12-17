// December terms, catalog upgrades and destination settings. Synthetic data
// only. No file writes, server, live FX, database or production dependencies.
"use strict";
const assert = require("node:assert/strict");
process.env.STORAGE_DRIVER = "json";
process.env.SKIP_FX_REFRESH = "1";
const { normalizeQuoteModuleData: normalize, normalizeQuoteLineItem } = require("../src/lib/store/normalize-quote");
const { normalizeDeliveryAddresses, getQuoteDefaultCurrency, validateQuoteFeeTemplates } = require("../src/lib/quote-config");
const { computeQuoteTotals, LEGACY_INSURANCE_NOTE, quoteNotesForHeader } = require("../src/lib/quote");
const { buildQuoteFormData, assembleQuoteView } = require("../src/lib/views");
const { decompose, assemble } = require("../src/lib/db/relational-map");
const { renderQuoteHtml } = require("../src/lib/quote-pdf");
const { filterTaxNotes } = require("../src/lib/quote-export");
const { requiresQuoteCurrency } = require("../public/quote-charge-pricing");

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

// Retirement in the admin library must not silently alter a historic PDF.
const retired = normalize({ ...upgraded, notes: [{ id: "other", en: "Other note" }] });
const previousDraft = retired.drafts[0];
assert.deepEqual(quoteNotesForHeader(retired.notes, previousDraft.header).map((n) => n.id), ["other", insurance.id]);
assert.deepEqual(view(retired, previousDraft).notes, [insurance]);
const repost = buildQuoteFormData(retired, { ...posted, draftId: previousDraft.id });
assert.match(view(retired, repost).notes[0].en, /0\.25% of the insured value/);
const deselected = buildQuoteFormData(retired, { ...posted, draftId: previousDraft.id, note_sel: [] });
assert.deepEqual(view(retired, deselected).notes, []);
assert.deepEqual(view(retired, buildQuoteFormData(retired, { ...posted, draftId: cleared.id })).notes, []);
assert.deepEqual(view(retired, buildQuoteFormData(retired, {})).notes.map((note) => note.id), ["other"]);
assert.deepEqual(retired.notes.map((note) => note.id), ["other"]);

const cnyExcluded = { en: "CNY price excludes VAT.", zh: "人民币价未含税。", es: "El precio en CNY no incluye IVA." };
for (const policy of ["mexico_included", "included"]) {
  assert.deepEqual(filterTaxNotes([cnyExcluded], policy), []);
}
assert.deepEqual(filterTaxNotes([cnyExcluded], "excluded"), [cnyExcluded]);
assert.deepEqual(filterTaxNotes([{ en: "CNY price includes VAT.", zh: "人民币价已含税。", es: "El precio en CNY incluye IVA." }], "excluded"), []);
assert.deepEqual(filterTaxNotes([{ es: "El precio en CNY excluye el IVA." }], "included"), []);
const outsideMexico = {
  en: "The CNY price outside Mexico excludes VAT.",
  zh: "墨西哥境外人民币价未含税。",
  es: "El precio en CNY fuera de México no incluye IVA.",
};
const conditional = { en: "CNY insurance price excludes VAT.", zh: "人民币保险费未含税。", es: "El seguro en CNY no incluye IVA." };
for (const note of [outsideMexico, conditional]) {
  assert.deepEqual(filterTaxNotes([note], "mexico_included"), [note]);
}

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

// Explicitly clearing CNY must not turn that price into MXN on reopening.
const unpricedCurrency = {
  quoteFormPresent: "1", cargoType: "FCL", li_id: ["delivery"], li_category: ["TRANSPORTATION"],
  li_unit: ["2"], li_unitPrice: ["100"], li_currency: [""], li_conceptEn: ["Delivery"],
};
const currencyForm = (overrides) => buildQuoteFormData(fresh, { ...unpricedCurrency, ...overrides });
const currencyView = (overrides) => view(fresh, currencyForm(overrides));
const noCurrencyError = ["delivery:currency:required"];
const savedIncomplete = normalize({ ...fresh, drafts: [{ id: "incomplete", ...currencyForm() }] });
const savedFee = savedIncomplete.drafts[0].lineItems[0];
assert.equal(savedFee.currency, "");
assert.deepEqual(savedFee.pricingErrors, [], "the currency error must not stick after correction");
assert.deepEqual(view(savedIncomplete, savedIncomplete.drafts[0]).pricingErrors, noCurrencyError);
assert.deepEqual(normalizeQuoteLineItem({ unit: 1, unitPrice: 35 }).currency, "MXN", "legacy missing field");
assert.equal(normalizeQuoteLineItem({ unitPrice: 35, currency: "unknown" }).currency, "");
for (const overrides of [{}, { li_currency: ["unknown"] }, { li_unitPrice: ["0"] },
  { li_chargeKind: ["contingent"], li_included: ["0"] },
  { li_priceType: ["percentage"], li_percentageRate: ["5"], li_cargoValue: ["1000"] }]) {
  assert.deepEqual(currencyView(overrides).pricingErrors, noCurrencyError);
}
for (const overrides of [{ li_included: ["0"] }, { li_section: ["foreign"] }, { li_appliesTo: ["AIR"] },
  { li_atCost: ["1"] }, { li_unitPrice: [""] }, { quoteType: "long_term" },
  { li_priceType: ["percentage"], li_percentageRate: ["5"], li_cargoValue: [""] }]) {
  assert.deepEqual(currencyView(overrides).pricingErrors, []);
}
for (const currency of ["CNY", "MXN", "USD"]) {
  const fixed = currencyView({ li_currency: [currency] });
  assert.deepEqual(fixed.pricingErrors, []);
  assert.deepEqual(fixed.subtotals.map((item) => [item.currency, item.amount]), [[currency, 200]]);
}
assert.equal(requiresQuoteCurrency({ currency: "", unitPrice: "  " }), false);
assert.equal(requiresQuoteCurrency({ currency: "", unitPrice: "AT COST" }), false);
assert.equal(requiresQuoteCurrency({ currency: "", unitPrice: 0 }), true);
for (const source of [upgraded, cny, savedIncomplete]) {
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
  assert.ok((await renderQuoteHtml(view(retired, repost))).includes("0.25% of the insured value plus 16% VAT"));
  assert.ok(!(await renderQuoteHtml(view(retired, deselected))).includes("0.25% of the insured value"));
  console.log("audit-quote-dec-terms-test: passed (terms, fee templates, snapshots, destinations, CNY, JSONB, export)");
}
checkExport().catch((error) => { console.error(error); process.exitCode = 1; });
