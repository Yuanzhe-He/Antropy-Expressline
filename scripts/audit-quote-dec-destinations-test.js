"use strict";
// Explicit shared destinations, three separate currency ledgers and historical
// draft isolation. Only the temporary JSON directory below is changed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quote-address-"));
Object.assign(process.env, { DATA_DIR: tmp, STORAGE_DRIVER: "json", SKIP_FX_REFRESH: "1", DATABASE_URL: "" });
fs.writeFileSync(path.join(tmp, "shipping-lines.json"), '{"modules":{}}');
const { createApp } = require("../src/server");
const { BoundedSessionStore } = require("../src/lib/bounded-session-store");
const { getShippingData, normalizeShippingData, saveModule } = require("../src/lib/store");
const { decompose, assemble } = require("../src/lib/db/relational-map");
const { computeQuoteTotals } = require("../src/lib/quote");
const { calculateCargoPricing } = require("../public/quote-pricing");
const { createDefaultRateCard, validateRateCard } = require("../public/quote-rate-card");
const { DEFAULT_CURRENCY_BY_CATEGORY } = require("../src/lib/quote-config");

async function main() {
  const sessions = new BoundedSessionStore();
  const server = createApp({ sessionStore: sessions }).listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    const admin = "/admin/quote/settings";
    const sales = "/workbench/quote";
    const send = async (form, endpoint = admin) => {
      const body = new URLSearchParams();
      for (const [key, item] of Object.entries(form)) {
        for (const value of [].concat(item)) body.append(key, value);
      }
      const response = await fetch(base + endpoint, { method: "POST", body, redirect: "manual" });
      await response.text();
      return response.status;
    };
    const read = async () => (await getShippingData()).modules.quote;
    const a = "Planta A & B, Puerta 1", b = 'Planta <Norte> "Q"';
    assert.deepEqual((await read()).settings.deliveryAddresses, []);
    const categories = Object.keys(DEFAULT_CURRENCY_BY_CATEGORY);
    assert.equal(await send({
      deliveryAddresses: "  " + a + " \r\n\n" + b + "\n" + a, currencyDefaultsPresent: "1",
      "currency_category[]": categories, "currency_value[]": categories.map(() => "CNY"),
    }), 302);
    assert.deepEqual((await read()).settings.deliveryAddresses, [a, b]);
    assert.equal((await read()).settings.defaultCurrencyByCategory.TRANSPORTATION, "CNY");
    const html = await (await fetch(base + sales)).text();
    assert.ok(html.includes("Planta &lt;Norte&gt;") && !html.includes("Planta <Norte>"));
    assert.match(html, /data-quote-address/);
    assert.equal(await send({ quoteNumberPad: "4" }), 302);
    assert.equal(await send({ "deliveryAddresses[]": ["bad1", "bad2"] }), 400);
    assert.deepEqual((await read()).settings.deliveryAddresses, [a, b]);
    console.log("PASS address deduplication, encoding, old clients and malformed payloads");

    const delivery = a + ", acceso 2";
    assert.equal(await send({
      action: "saveDraft", quoteFormPresent: "1", quoteEditorId: randomUUID(), cargoType: "FCL", delivery,
      "li_id[]": "qa", "li_category[]": "SHIPPING LINE", "li_conceptEn[]": "Destination",
      "li_unit[]": "2", "li_uom[]": "shipment", "li_unitPrice[]": "100", "li_currency[]": "CNY",
      "li_included[]": "1", "li_section[]": "mexico", "li_chargeKind[]": "fixed",
    }, sales), 200);
    const normalized = await getShippingData();
    const persisted = normalizeShippingData(assemble(JSON.parse(JSON.stringify(decompose(normalized)))));
    assert.deepEqual(persisted.modules.quote.settings.deliveryAddresses, [a, b]);
    const saved = persisted.modules.quote.drafts[0];
    assert.equal(saved.header.delivery, delivery);
    assert.equal(saved.lineItems[0].currency, "CNY");
    assert.equal(await send({ deliveryAddresses: "" }), 302);
    assert.deepEqual((await read()).settings.deliveryAddresses, []);
    const reopened = await (await fetch(base + sales + "?draft=" + encodeURIComponent(saved.id))).text();
    assert.match(reopened, /Planta A &amp; B, Puerta 1, acceso 2/);
    assert.match(reopened, /data-quote-subtotal-cny>200\.00/);
    console.log("PASS relational map, manual address edit, draft reopen after address book removal");

    // An older draft selected all notes implicitly. A removed insurance clause
    // still belongs to that draft, unless the user explicitly deselected it.
    const history = await getShippingData();
    history.modules.quote.notes = [{ id: "remaining", en: "Other note" }];
    const draft = history.modules.quote.drafts[0];
    draft.header.legacyInsuranceNoteId = "retired-insurance";
    draft.header.notesSelectionExplicit = false;
    draft.noteIds = [];
    await saveModule("quote", history);
    const openDraft = () => fetch(base + sales + "?draft=" + encodeURIComponent(draft.id)).then(r => r.text());
    const implicit = await openDraft();
    assert.ok(implicit.includes('value="retired-insurance" checked'));
    assert.ok(implicit.includes("0.25%"));
    draft.header.notesSelectionExplicit = true;
    await saveModule("quote", history);
    const cleared = await openDraft();
    assert.ok(cleared.includes('value="retired-insurance"'));
    assert.ok(!cleared.includes('value="retired-insurance" checked'));
    assert.ok(!(await (await fetch(base + sales)).text()).includes('value="retired-insurance"'));
    console.log("PASS reopened draft uses its own legacy insurance selection after library retirement");

    const totals = computeQuoteTotals(["USD", "CNY", "MXN"].map((currency, i) => ({
      unit: 1, unitPrice: (i + 1) * 10, currency,
    })), { showIndicativeConversion: true, exchangeRates: { pairs: [{ base: "USD", quote: "MXN", rate: 18 }] } });
    assert.deepEqual(totals.subtotals.map(t => [t.currency, t.amount]), [["USD", 10], ["CNY", 20], ["MXN", 30]]);
    assert.equal(totals.indicative, null);
    const fcl = calculateCargoPricing("FCL", { containers: [{ containerType: "40HQ", quantity: 2, unitPrice: 55, currency: "CNY" }] });
    assert.equal(fcl.valid, true);
    assert.deepEqual(fcl.subtotals, [{ currency: "CNY", amount: 110 }]);
    const card = createDefaultRateCard("FCL", (await read()).settings.feeTemplates);
    assert.ok(card.rows.length);
    card.rows[0].currency = "CNY";
    assert.deepEqual(validateRateCard(card), []);
    console.log("PASS CNY transport, rate cards and separate subtotals without partial FX");
  } finally {
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
    sessions.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
