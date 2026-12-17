"use strict";
// December quote editor — actual browser, synthetic JSON data, localhost only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const puppeteer = require("puppeteer");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quote-dec-editor-"));
Object.assign(process.env, { STORAGE_DRIVER: "json", DATA_DIR: tmp, DATABASE_URL: "", SKIP_FX_REFRESH: "1" });
fs.writeFileSync(path.join(tmp, "shipping-lines.json"), '{"modules":{}}');
const { createApp } = require("../src/server");
const { BoundedSessionStore } = require("../src/lib/bounded-session-store");
const { getShippingData, saveModule } = require("../src/lib/store");

async function main() {
  const sessions = new BoundedSessionStore();
  let browser, server;
  try {
    const data = await getShippingData();
    const address = "Planta A & B, puerta 2";
    const settings = data.modules.quote.settings;
    settings.deliveryAddresses = [address];
    Object.assign(settings.feeTemplates.find(t => t.id === "pre-inspection"), {
      code: "QA-01", conceptEn: "Test pre-inspection", conceptZh: "检验测试", conceptEs: "Inspección de prueba",
    });
    // Only one contingent template has an empty code. Clearing an input must
    // not silently select it just because it is the sole blank match.
    for (const t of settings.feeTemplates) {
      if (t.chargeKind === "contingent" && t.id !== "container-cleaning") t.code = "QA-" + t.id;
    }
    await saveModule("quote", data);
    server = createApp({ sessionStore: sessions }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox"] });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.setViewport({ width: 1480, height: 960 });
    await page.goto(base + "/workbench/quote?lang=zh");
    const val = selector => page.$eval(selector, field => field.value);
    const first = '[data-quote-rows="fixed"] tr:not([hidden]):first-child ';
    const row = '[data-quote-rows="fixed"] tr:last-child ';
    const code = row + '[data-quote-code]';
    const feeColor = selector => page.$eval(selector, field => getComputedStyle(field).backgroundColor);
    const colors = { USD: "rgb(255, 236, 152)", MXN: "rgb(173, 240, 199)", CNY: "rgb(255, 195, 195)" };
    const transport = '[name="cargo_containerCurrency[]"]';
    const rateRow = '[data-rate-row]:not([hidden]) ';
    const rateCard = rateRow + 'select:has(> option[value="CNY"])';
    await page.select("[data-cargo-type]", "FCL");
    await page.select(transport, "CNY");
    assert.equal(await feeColor(transport), colors.CNY);
    await page.select("[data-quote-type]", "long_term");
    await page.select(rateCard, "CNY");
    assert.equal(await feeColor(rateCard), colors.CNY);
    await page.click(rateRow + ".quote-language-choices input");
    assert.ok(await page.$eval(rateRow + ".quote-language-field", field => field.offsetHeight > 0));
    await page.select("[data-quote-type]", "single");
    await page.select("[data-quote-address]", address);
    assert.equal(await val('[name="delivery"]'), address);
    assert.equal(await val("[data-quote-address]"), "");
    await page.type('[name="delivery"]', " QA");
    await page.select("[data-quote-address]", "");
    assert.equal(await val('[name="delivery"]'), address + " QA");
    assert.equal(await feeColor(first + "[data-quote-currency]"), colors.USD);
    await page.click('[data-quote-add="fixed"]');
    // Paste each amount atomically: app.js selects numeric text on the next tick after focus.
    await page.focus(row + "[data-quote-price]");
    await page.keyboard.sendCharacter("123");
    for (const [cur, color] of Object.entries(colors)) {
      await page.select(row + "[data-quote-currency]", cur);
      assert.equal(await feeColor(row + "[data-quote-currency]"), color);
    }
    assert.equal(await page.$eval("[data-quote-subtotal-cny]", el => el.innerText), "123.00");
    await page.select(row + "[data-quote-currency]", "");
    assert.equal(await page.$eval(row + "[data-quote-currency]", el => el.getAttribute("aria-invalid")), "true");
    assert.match(await page.$eval(row + "[data-quote-fee-status]", el => el.innerText), /补选币种/);
    assert.equal(await page.$eval(row + "[data-quote-rowtotal]", el => el.innerText), "—");
    const missingCurrency = await page.evaluate(async () => {
      const body = new URLSearchParams(new FormData(document.querySelector("#quote-form")));
      const response = await fetch("/workbench/quote/pdf", { method: "POST", body });
      return [response.status, (await response.text()).includes("请补齐币种")];
    });
    assert.deepEqual(missingCurrency, [400, true]);
    assert.equal((await getShippingData()).modules.quote.drafts.length, 0);
    await page.select(row + "[data-quote-currency]", "CNY");
    assert.ok(await page.$eval(row + "[data-quote-fee-status]", el => el.hidden));
    assert.equal(await page.$eval("[data-quote-subtotal-cny]", el => el.innerText), "123.00");
    const search = async (query, field = code) => {
      await page.click(field, { clickCount: 3 });
      await page.keyboard.press("Backspace");
      if (query) await page.keyboard.sendCharacter(query);
    };
    await search("检验测试");
    await page.click('#quote-code-matches [role="option"]');
    assert.equal(await val(code), "QA-01");
    assert.equal(await val(row + '[name="li_category[]"]'), "CUSTOMS CLEARANCE");
    assert.equal(await val(row + "[data-quote-price]"), "123");
    assert.equal(await val(row + "[data-quote-currency]"), "CNY");
    await search("importacion");
    assert.ok(await page.$$eval('#quote-code-matches [role="option"]', els => els.some(el => el.innerText.includes("CCLR"))));
    await page.keyboard.press("Escape");
    assert.equal(await val(code), "QA-01");
    await search("MV Electronic Filing");
    const result = '#quote-code-matches [role="option"]';
    const filing = await page.$eval(result, el => el.innerText);
    assert.match(filing, /未设代码/);
    assert.match(filing, /选择后清空原代码/);
    assert.match(filing, /MV Electronic Filing Fee/);
    await page.click(result);
    assert.equal(await val(code), "");
    assert.equal(await val(row + '[name="li_conceptZh[]"]'), "MV 电子货值申报费");
    assert.equal(await val(row + "[data-quote-price]"), "123");
    assert.equal(await val(row + "[data-quote-unit]"), "1");
    assert.equal(await val(row + "[data-quote-currency]"), "CNY");
    await search("cclr");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.equal(await val(code), "CCLR");
    assert.equal(await val(row + '[name="li_conceptZh[]"]'), "进口清关");
    for (const [suffix, value] of [["En","Import Customs Clearance"], ["Es","Despacho de importación"]]) {
      const toggle = row + '[data-quote-language="' + suffix + '"]';
      const field = row + '[name="li_concept' + suffix + '[]"]';
      await page.click(toggle);
      assert.ok(await page.$eval(field, input => input.offsetHeight > 0));
      assert.equal(await val(field), value);
      await page.type(field, " QA");
      await page.click(toggle);
      assert.equal(await page.$eval(field, input => input.offsetHeight), 0);
      assert.equal(await val(field), value + " QA");
    }
    await page.click('[data-quote-add="contingent"]');
    const conditional = '[data-quote-rows="contingent"] tr:last-child ';
    const conditionalCode = conditional + '[data-quote-code]';
    await search("MV Electronic Filing", conditionalCode);
    assert.equal(await page.$(result), null, "fixed templates must not appear under contingent charges");
    await search("", conditionalCode);
    await page.keyboard.press("Tab");
    assert.equal(await val(conditional + '[name="li_conceptEn[]"]'), "");
    await search("集装箱清洁费", conditionalCode);
    await page.click(result);
    assert.equal(await val(conditionalCode), "");
    assert.equal(await val(conditional + '[name="li_conceptEn[]"]'), "Container Cleaning Fee");
    await page.click(conditional + '[data-quote-language="Es"]');
    await page.click(conditional + '[name="li_conceptEs[]"]', { clickCount: 3 });
    await page.type(conditional + '[name="li_conceptEs[]"]', "Ejemplo");
    await page.select(conditional + "[data-quote-currency]", "CNY");
    await page.focus(conditional + "[data-quote-price]");
    await page.keyboard.sendCharacter("999");
    assert.equal(await page.$eval("[data-quote-subtotal-cny]", el => el.innerText), "123.00");
    await Promise.all([page.waitForNavigation(), page.click('[name="action"][value="saveDraft"]')]);
    const draft = (await getShippingData()).modules.quote.drafts[0];
    const saved = draft.lineItems.find(fee => fee.code === "CCLR");
    assert.equal(saved.conceptEs, "Despacho de importación QA");
    assert.equal(saved.conceptEn, "Import Customs Clearance QA");
    assert.equal(saved.currency, "CNY");
    assert.equal(saved.unitPrice, 123);
    assert.equal(draft.header.delivery, address + " QA");
    assert.ok(draft.lineItems.some(fee => fee.conceptEs === "Ejemplo" && fee.chargeKind === "contingent"
      && fee.code === "" && fee.unitPrice === 999 && fee.currency === "CNY"));
    await page.goto(base + "/workbench/quote?lang=es&draft=" + encodeURIComponent(draft.id));
    await page.setViewport({ width: 390, height: 844 });
    assert.ok(await page.$eval("body", body => body.scrollWidth <= 390));
    await page.click(code);
    assert.ok(await page.$eval("#quote-code-matches", el => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth;
    }));
    assert.deepEqual(errors, []);
    console.log("PASS address reuse, multilingual code searches, prices, colors, CNY subtotal, language toggles and draft round trip");
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    sessions.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
