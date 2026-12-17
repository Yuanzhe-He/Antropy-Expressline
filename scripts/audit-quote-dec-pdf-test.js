// Isolated quote views, with optional real Chromium output via --pdf PATH.
const assert = require("node:assert/strict");
process.env.STORAGE_DRIVER = "json";
process.env.SKIP_FX_REFRESH = "1";
const { normalizeQuoteModuleData, normalizeQuoteDraft } = require("../src/lib/store/normalize-quote");
const { buildQuoteFormData, assembleQuoteView } = require("../src/lib/views");
const { renderQuoteHtml, renderQuotePdf, closeQuoteBrowser } = require("../src/lib/quote-pdf");

const quote = normalizeQuoteModuleData({ settings: { showIndicativeConversion: true, indicativeCurrency: "MXN" } });
const data = { modules: { quote, inland: {} }, exchangeRates: { pairs: [{ base: "USD", quote: "MXN", rate: 20 }] } };
const body = {
  quoteFormPresent: "1", quotationNumber: "TEST-FCL-001", quoteType: "single", date: "2026-12-17",
  cargoType: "FCL", showTotals: "1", incoterm: "CIF", transportMode: "SEA",
  commodity: "Sample cargo", pol: "Sample origin", pod: "Manzanillo", delivery: "Test destination",
  cargo_containerType: ["20GP", "40HQ"], cargo_containerQuantity: ["1", "2"],
  cargo_containerPrice: ["", ""], cargo_containerCurrency: ["USD", "MXN"],
  li_id: ["filing", "port", "local", "inspection"], li_unit: ["1", "3", "3", "1"],
  li_category: ["CUSTOMS CLEARANCE", "PORT FEES", "SHIPPING LINE", "CUSTOMS CLEARANCE"],
  li_conceptEn: ["MV Electronic Filing Fee", "Terminal Handling Fee", "Local charge", "Customs Inspection Fee"],
  li_conceptZh: ["MV 电子货值申报费", "码头费", "船公司本地费", "海关查验费"],
  li_uom: ["bl", "container", "container", "container"], li_chargeKind: ["fixed", "fixed", "fixed", "contingent"],
  li_unitPrice: ["1500", "120", "200", "8000"], li_unitPriceMax: ["", "", "", "10000"],
  li_currency: ["MXN", "USD", "CNY", "MXN"], li_code: ["PRIVATE-CODE", "", "", ""],
  li_remark: ["Filing on request", "", "", "AT COST / 实报实销"],
  note_sel: quote.notes.map((note) => note.id), taxTreatment: "mexico_included",
};

function viewFor(change = {}) {
  return assembleQuoteView(quote, buildQuoteFormData(quote, { ...body, ...change }), data);
}

async function htmlFor(view) {
  return (await renderQuoteHtml(view)).replace(/data:[^"'\s>]+/g, "data:omitted");
}

async function run() {
  const descriptive = viewFor();
  assert.equal(descriptive.cargoCalculation.attempted, false);
  assert.equal(descriptive.cargoChargeRows.length, 0);
  const html = await htmlFor(descriptive);
  assert.match(html, /CONTAINERS \/ 箱型及数量/);
  assert.match(html, /20GP × 1, 40HQ × 2/);
  assert.doesNotMatch(html, /Selected fixed charges|已选定的服务固定费用|PRIVATE-CODE/);
  assert.match(html, /FIXED CHARGES/);
  assert.match(html, /Filing on request/);
  assert.match(html, /These charges apply only/);
  assert.match(html, /8,000\.00–10,000\.00/);

  // Three separate currency subtotals, no partial reference conversion without CNY FX.
  assert.equal(quote.settings.showIndicativeConversion, true);
  assert.equal(descriptive.indicative, null);
  assert.doesNotMatch(html, /Reference conversion only/);
  assert.match(html, /MXN FIXED SUBTOTAL: <b>1,500\.00 MXN/);
  assert.match(html, /USD FIXED SUBTOTAL: <b>360\.00 USD/);
  assert.match(html, /CNY FIXED SUBTOTAL: <b>600\.00 CNY/);
  const draft = normalizeQuoteDraft(JSON.parse(JSON.stringify(buildQuoteFormData(quote, body))), "test-draft");
  const reopened = await htmlFor(assembleQuoteView(quote, draft, data));
  assert.match(reopened, /20GP × 1, 40HQ × 2/);
  assert.match(reopened, /CNY FIXED SUBTOTAL: <b>600\.00 CNY/);

  const priced = viewFor({ cargo_containerPrice: ["0", "90"], outputAudience: "internal", quoteLang: "ES" });
  assert.equal(priced.cargoCalculation.valid, true);
  assert.equal(priced.cargoChargeRows.length, 2);
  assert.equal(priced.subtotals.find((s) => s.currency === "MXN").amount, 1680);
  const internal = await htmlFor(priced);
  assert.match(internal, /CONTENEDORES/);
  assert.match(internal, /20GP × 1, 40HQ × 2/);
  assert.match(internal, /PRIVATE-CODE/);
  assert.doesNotMatch(internal, /Cargos fijos seleccionados/);

  const partial = await htmlFor(viewFor({ cargo_containerType: ["", "40RF <A>"], cargo_containerQuantity: ["3", ""], quoteLang: "ZH" }));
  assert.match(partial, /箱型及数量/);
  assert.match(partial, /40RF &lt;A&gt;<\/td>/);
  assert.doesNotMatch(partial, / × 3|40RF <A>/);
  const empty = await htmlFor(viewFor({ cargo_containerType: ["", ""] }));
  assert.doesNotMatch(empty, /class="container-list"/);
  const cached = { FCL: { containers: [{ containerType: "40OT", quantity: 9 }] } };
  const other = await htmlFor(viewFor({ cargoType: "AIR", cargoPricingByType: JSON.stringify(cached) }));
  assert.doesNotMatch(other, /class="container-list"|40OT|40HQ × 2/);
  const longTerm = await htmlFor(viewFor({ quoteType: "long_term" }));
  assert.doesNotMatch(longTerm, /class="container-list"|40HQ × 2|FIXED SUBTOTAL/);
  assert.match(longTerm, /class="specification"/);
  assert.match(longTerm, /40HQ/);

  if (process.argv[2] === "--pdf") {
    try {
      require("node:fs").writeFileSync(process.argv[3], await renderQuotePdf(descriptive), { flag: "wx" });
    } finally {
      await closeQuoteBrowser();
    }
  }
  console.log("audit-quote-dec-pdf-test-ok");
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
