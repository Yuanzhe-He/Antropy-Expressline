(function quoteBuilder() {
  const form = document.querySelector('[data-quote-form]');
  if (!form) return;
  const readJson = (id, fallback) => {
    try { return JSON.parse(document.getElementById(id)?.textContent || 'null') ?? fallback; }
    catch (_) { return fallback; }
  };
  const labels = readJson('quote-ui-labels', {});
  const settings = readJson('quote-fee-settings', { currencyDefaults: {}, templates: [] });
  const cargoStateData = readJson('quote-cargo-state-data', { states: {}, rules: {} });
  const cargoStates = { ...(cargoStateData.states || {}) };
  const cargoTypes = ['FCL', 'LCL', 'BBK', 'AIR'];
  const feeCodes = readJson('quote-fee-codes', []);
  const quoteCurrencies = ['MXN', 'USD', 'CNY'];
  const modeSelect = form.querySelector('[data-quote-mode]');
  const quoteTypeSelect = form.querySelector('[data-quote-type]');
  const cargoSelect = form.querySelector('[data-cargo-type]');
  const rateEditor = window.QuoteRateCardEditors?.get('quote-rate-card');
  const isLongTerm = () => quoteTypeSelect?.value === 'long_term';
  const singleDisabledBefore = new WeakMap();
  const pricingResult = form.querySelector('[data-cargo-result]');
  const byName = (parent, name) => parent.querySelector(`[name="${name}"]`);
  const val = (parent, name) => byName(parent, name)?.value ?? '';
  const number = (value) => {
    if (value == null || String(value).trim() === '') return null;
    const result = Number(value);
    return Number.isFinite(result) ? result : null;
  };
  const roundMoney = (value) => { const cents = value * 100; return Math.round(cents + Number.EPSILON * Math.max(1, Math.abs(cents))) / 100; };
  const fmtMoney = (v) => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtQty = (v) => Number(v).toLocaleString('en-US', { maximumFractionDigits: 6 });
  const currencyDefault = (category) => settings.currencyDefaults?.[category] || (category === 'SHIPPING LINE' ? 'USD' : 'MXN');
  let cargoCalculation = null;
  let initialSubtotalBasis = null;
  const removedTemplateIds = new Set();
  const deletedRows = { fixed: [], contingent: [] };
  function refreshUndo(kind) {
    const button = form.querySelector(`[data-quote-undo="${kind}"]`);
    if (button) button.disabled = !deletedRows[kind].length;
  }
  function deleteFeeRow(row) {
    const kind = val(row, 'li_chargeKind[]') === 'contingent' ? 'contingent' : 'fixed';
    const anchor = document.createComment('deleted quote fee');
    row.before(anchor);
    deletedRows[kind].push({ row, anchor });
    const id = val(row, 'li_id[]');
    if (id) removedTemplateIds.add(id);
    row.remove(); refreshUndo(kind); recomputeAll();
    form.querySelector(`[data-quote-undo="${kind}"]`)?.focus();
  }
  form.querySelectorAll('[data-quote-undo]').forEach((button) => button.addEventListener('click', () => {
    const kind = button.dataset.quoteUndo;
    const entry = deletedRows[kind]?.at(-1);
    if (!entry) return;
    const id = val(entry.row, 'li_id[]');
    const duplicate = id && [...form.querySelectorAll('[data-quote-row]')].find((row) => val(row, 'li_id[]') === id);
    const status = form.querySelector(`[data-quote-undo-status="${kind}"]`);
    if (duplicate) {
      if (!window.confirm(labels.undoDuplicate)) return;
      duplicate.remove();
    }
    deletedRows[kind].pop();
    if (entry.anchor.isConnected) entry.anchor.replaceWith(entry.row);
    else form.querySelector(`[data-quote-rows="${kind}"]`).append(entry.row);
    removedTemplateIds.delete(id); refreshUndo(kind); recomputeAll();
    if (status) status.textContent = labels.undoRestored;
    entry.row.querySelector('.concept-cell input')?.focus();
  }));
  let activeCargoType = cargoSelect?.value || '';

  function collectCargoPricing(type = activeCargoType) {
    return {
      containers: type === 'FCL' ? [...form.querySelectorAll('[data-cargo-container-row]')].map((row) => ({
        containerType: val(row, 'cargo_containerType[]'), quantity: val(row, 'cargo_containerQuantity[]'),
        unitPrice: val(row, 'cargo_containerPrice[]'), currency: val(row, 'cargo_containerCurrency[]'),
      })) : [],
      packages: type !== 'FCL' ? [...form.querySelectorAll('[data-cargo-package-row]')].map((row) => ({
        lengthCm: val(row, 'cargo_lengthCm[]'), widthCm: val(row, 'cargo_widthCm[]'), heightCm: val(row, 'cargo_heightCm[]'),
        packageCount: val(row, 'cargo_packageCount[]'), weightKg: val(row, 'cargo_weightKg[]'), weightCount: val(row, 'cargo_weightCount[]'),
      })) : [],
      unitPrice: type === 'FCL' ? '' : val(form, 'cargo_unitPrice'),
      currency: type === 'FCL' ? '' : val(form, 'cargo_currency'),
      method: type === 'FCL' ? 'raw_max' : val(form, 'cargo_method'),
      manualChargeable: type === 'FCL' ? '' : val(form, 'cargo_manualChargeable'),
      volumeDivisor: type === 'FCL' ? '' : val(form, 'cargo_volumeDivisor'),
      ...(Array.isArray(cargoStates[type]?.validationErrors) ? { validationErrors: [...cargoStates[type].validationErrors] } : {}),
    };
  }

  function saveCargoState() {
    if (cargoTypes.includes(activeCargoType)) cargoStates[activeCargoType] = collectCargoPricing(activeCargoType);
    // These type markers describe current local errors. Rebuild them instead
    // of propagating an old context error into otherwise valid modalities.
    const cacheErrors = (Array.isArray(cargoStates._validationErrors) ? cargoStates._validationErrors : []).filter((error) => !/^cargoPricingByType:(FCL|LCL|BBK|AIR):invalid_state$/.test(error));
    for (const type of cargoTypes) {
      const state = cargoStates[type];
      if (!Array.isArray(state?.validationErrors)) continue;
      state.validationErrors = state.validationErrors.filter((error) => !error.startsWith('cargoPricingByType:'));
      if (state.validationErrors.some((error) => error.startsWith('pricing:') || /:(?:invalid_rows|too_many_rows|invalid_row)$/.test(error))) cacheErrors.push(`cargoPricingByType:${type}:invalid_state`);
    }
    if (cacheErrors.length || cargoStates._validationErrors) cargoStates._validationErrors = [...new Set(cacheErrors)];
    const field = byName(form, 'cargoPricingByType');
    if (field) field.value = JSON.stringify(cargoStates);
  }

  function newCargoState(type) {
    const rule = cargoStateData.rules?.[type] || {};
    return { containers: [{ currency: currencyDefault('TRANSPORTATION') }], packages: [{}],
      unitPrice: '', currency: currencyDefault('TRANSPORTATION'), method: rule.method || (type === 'AIR' ? 'manual' : 'raw_max'),
      volumeDivisor: rule.volumeDivisor ?? '', manualChargeable: '' };
  }

  function clearCargoFieldErrors(input) {
    const state = cargoStates[activeCargoType];
    if (!Array.isArray(state?.validationErrors) || !input?.name) return;
    let field = input.name.replace(/^cargo_/, '').replace(/\[\]$/, '');
    const container = input.closest('[data-cargo-container-row]');
    const pkg = input.closest('[data-cargo-package-row]');
    if (container) {
      field = { containerType: 'containerType', containerQuantity: 'quantity', containerPrice: 'unitPrice', containerCurrency: 'currency' }[field];
      const index = [...container.parentNode.querySelectorAll('[data-cargo-container-row]')].indexOf(container);
      field = `containers.${index}.${field}`;
    } else if (pkg) {
      const index = [...pkg.parentNode.querySelectorAll('[data-cargo-package-row]')].indexOf(pkg);
      field = `packages.${index}.${field}`;
    }
    state.validationErrors = state.validationErrors.filter((error) => !error.startsWith(field + ':'));
  }

  function clearCargoRowErrors(kind, index, removed) {
    const state = cargoStates[activeCargoType];
    if (!Array.isArray(state?.validationErrors)) return;
    const prefix = kind === 'container' ? 'containers' : 'packages';
    state.validationErrors = state.validationErrors.flatMap((error) => {
      const match = error.match(/^(containers|packages)\.(\d+)([.:].*)$/);
      if (!match || match[1] !== prefix) return [error];
      const rowIndex = Number(match[2]);
      if (rowIndex === index) return [];
      return [removed && rowIndex > index ? `${prefix}.${rowIndex - 1}${match[3]}` : error];
    });
  }

  function appendResult(label, amount, suffix = '') {
    const item = document.createElement('span');
    item.append(document.createTextNode(label + ': '));
    const value = document.createElement('strong');
    value.textContent = amount + (suffix ? ' ' + suffix : '');
    item.append(value);
    pricingResult.append(item);
  }

  function recomputeCargo() {
    const cargoType = cargoSelect?.value || '';
    const method = val(form, 'cargo_method');
    saveCargoState();
    if (isLongTerm()) {
      form.querySelectorAll('[data-cargo-panel]').forEach((panel) => {
        panel.hidden = true;
        panel.querySelectorAll('input,select,button').forEach((input) => { input.disabled = true; });
      });
      if (pricingResult) { pricingResult.hidden = true; pricingResult.replaceChildren(); }
      const recovery = form.querySelector('[data-cargo-recovery]');
      if (recovery) recovery.hidden = true;
      cargoCalculation = null;
      return;
    }
    const pricing = collectCargoPricing();
    const cacheErrors = Array.isArray(cargoStates._validationErrors) ? cargoStates._validationErrors : [];
    // Map-level failures block the preview, but are not copied into individual
    // states: correcting one broken modality must not corrupt another one.
    const calculationPricing = cacheErrors.length ? { ...pricing, validationErrors: [...new Set([...(pricing.validationErrors || []), ...cacheErrors])] } : pricing;
    const attempted = window.QuotePricing?.cargoPricingAttempted
      ? window.QuotePricing.cargoPricingAttempted(cargoType, calculationPricing)
      : (cargoType === 'FCL' ? pricing.containers.some((row) => String(row.unitPrice).trim() !== '') : String(pricing.unitPrice).trim() !== '');
    const title = form.querySelector('[data-cargo-package-title]');
    if (title) title.textContent = labels.cargoTitles?.[cargoType] || cargoType;
    const typeHint = form.querySelector('[data-cargo-type-hint]');
    if (typeHint) typeHint.textContent = labels.cargoTypeHints?.[cargoType] || '';
    const methodHint = form.querySelector('[data-cargo-method-hint]');
    if (methodHint) methodHint.textContent = labels.cargoMethodHints?.[method] || '';
    form.querySelectorAll('[data-cargo-method-field]').forEach((field) => { field.hidden = field.dataset.cargoMethodField !== method; });
    form.querySelectorAll('[data-cargo-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.cargoPanel === 'FCL' ? cargoType !== 'FCL' : !['LCL', 'BBK', 'AIR'].includes(cargoType);
      // The JSON field preserves inactive modes. Only the active legacy inputs
      // submit, so hidden invalid numbers cannot block a different workflow.
      panel.querySelectorAll('input,select,button').forEach((input) => { input.disabled = panel.hidden; });
      panel.querySelectorAll('input[type="number"]').forEach((input) => {
        for (const attribute of ['min', 'step']) {
          const savedKey = attribute === 'min' ? 'cargoMin' : 'cargoStep';
          if (input.dataset[savedKey] == null) input.dataset[savedKey] = input.getAttribute(attribute) || '';
          if (panel.hidden || !attempted || input.closest('[data-cargo-method-field][hidden]') || (method === 'manual' && input.closest('[data-cargo-package-row]'))) {
            if (attribute === 'step') input.setAttribute('step', 'any');
            else input.removeAttribute(attribute);
          }
          else if (input.dataset[savedKey]) input.setAttribute(attribute, input.dataset[savedKey]);
        }
      });
    });
    const savedErrors = cargoStates[cargoType]?.validationErrors || [];
    const typeCacheError = cacheErrors.includes(`cargoPricingByType:${cargoType}:invalid_state`);
    const globalCacheError = cacheErrors.some((error) => error !== `cargoPricingByType:${cargoType}:invalid_state`);
    const recovery = form.querySelector('[data-cargo-recovery]');
    if (recovery) {
      recovery.hidden = !savedErrors.length && !typeCacheError && !globalCacheError;
      const structural = savedErrors.some((error) => /:(?:invalid_rows|too_many_rows|invalid_row|invalid_object)$/.test(error));
      recovery.querySelector('[data-cargo-recovery-message]').textContent = globalCacheError ? labels.cargoInvalidCache : (structural || typeCacheError ? labels.cargoInvalidRows : labels.cargoInvalidSaved);
      if (!globalCacheError && !structural && !typeCacheError) {
        const fields = [...new Set(savedErrors.map((error) => {
          const path = error.split(':')[0];
          const rowField = path.match(/^(containers|packages)\.(\d+)\.(\w+)$/);
          if (rowField && labels.cargoFieldNames?.[rowField[3]]) return `${rowField[1] === 'containers' ? labels.cargoContainerRow : labels.cargoPackageRow} ${Number(rowField[2]) + 1} · ${labels.cargoFieldNames[rowField[3]]}`;
          return labels.cargoFieldNames?.[path] || '';
        }).filter(Boolean))];
        if (fields.length) recovery.querySelector('[data-cargo-recovery-message]').append(document.createTextNode(` ${labels.cargoCheckFields}: ${fields.slice(0, 6).join('、')}${fields.length > 6 ? '…' : ''}`));
      }
      recovery.querySelector('[data-cargo-reset]').hidden = globalCacheError;
      recovery.querySelector('[data-cargo-reset-all]').hidden = !globalCacheError;
    }
    if (!pricingResult) return;
    pricingResult.replaceChildren();
    pricingResult.hidden = !cargoType;
    cargoCalculation = null;
    if (!cargoType || !window.QuotePricing) return;
    cargoCalculation = window.QuotePricing.calculateCargoPricing(cargoType, calculationPricing);
    pricingResult.dataset.valid = String(cargoCalculation.valid);
    if (['LCL', 'BBK', 'AIR'].includes(cargoType)) {
      if (cargoCalculation.totalWeightKg != null) appendResult(labels.weight, fmtQty(cargoCalculation.totalWeightKg), 'kg');
      if (cargoCalculation.totalVolumeCm3 != null) appendResult(labels.volume, fmtQty(cargoCalculation.totalVolumeCm3), 'cm³');
      if (cargoCalculation.chargeableValue != null) appendResult(labels.chargeable, fmtQty(cargoCalculation.chargeableValue));
    }
    form.querySelectorAll('[data-cargo-container-row]').forEach((row) => {
      const qty = number(val(row, 'cargo_containerQuantity[]'));
      const price = number(val(row, 'cargo_containerPrice[]'));
      const cell = row.querySelector('[data-cargo-container-total]');
      const complete = val(row, 'cargo_containerType[]').trim() && qty > 0 && Number.isInteger(qty) && price != null && price >= 0 && val(row, 'cargo_containerCurrency[]');
      if (cell) cell.textContent = complete ? fmtMoney(roundMoney(qty * price)) : '—';
    });
    if (cargoCalculation.valid) {
      (cargoCalculation.subtotals || []).forEach((subtotal) => appendResult(labels.pricingTotal, fmtMoney(subtotal.amount), subtotal.currency));
    }
    const hint = document.createElement('p');
    hint.className = 'quote-hint';
    const hasAmounts = cargoCalculation.valid && (cargoCalculation.subtotals || []).length > 0;
    hint.textContent = hasAmounts ? labels.cargoIncluded : (!attempted ? labels.emptyCargo : labels.pending);
    pricingResult.append(hint);
  }

  function applicability(row) {
    const modes = val(row, 'li_appliesTo[]').split(',').map((c) => c.trim()).filter(Boolean);
    const activeCargo = cargoSelect?.value || '';
    const geo = val(row, 'li_section[]') !== 'foreign' || modeSelect?.value === 'ocean_mexico';
    const historical = activeCargo && activeCargo === cargoStateData.historicalCargoType && !cargoTypes.includes(activeCargo);
    return geo && (historical || !activeCargo || !modes.length || modes.includes(activeCargo));
  }

  function savedPricingErrors(row) {
    try {
      const errors = JSON.parse(val(row, 'li_pricingErrors[]') || '[]');
      return Array.isArray(errors) && errors.every((error) => typeof error === 'string') ? errors : ['pricingErrors:invalid_errors'];
    } catch (_) { return ['pricingErrors:invalid_errors']; }
  }

  function clearSavedPricingErrors(row, target) {
    const prefixesByField = {
      'li_priceType[]': ['priceType:', 'percentage:'],
      'li_percentageRate[]': ['percentageRate:', 'total:'],
      'li_cargoValue[]': ['cargoValue:', 'total:'],
      'li_unitPrice[]': ['unitPrice:', 'total:', 'percentage:at_cost_conflict'],
      'li_unitPriceMax[]': ['unitPriceMax:', 'total:', 'percentage:range_conflict'],
      'li_unit[]': ['unit:', 'total:'],
    };
    const prefixes = target.matches('[data-quote-atcost-toggle]') ? ['percentage:at_cost_conflict', 'unitPrice:', 'total:'] : prefixesByField[target.name];
    if (!prefixes) return;
    const field = byName(row, 'li_pricingErrors[]');
    if (field) field.value = JSON.stringify(savedPricingErrors(row).filter((error) => !prefixes.some((prefix) => error.startsWith(prefix))));
  }

  function recomputeRow(row) {
    const cell = row.querySelector('[data-quote-rowtotal]');
    row.hidden = !applicability(row);
    const atCost = val(row, 'li_atCost[]') === '1';
    const included = val(row, 'li_included[]') !== '0';
    const contingent = val(row, 'li_chargeKind[]') === 'contingent';
    const percentage = val(row, 'li_priceType[]') === 'percentage';
    const retainedErrors = savedPricingErrors(row);
    row.classList.toggle('quote-row-excluded', !contingent && !included);
    cell.classList.toggle('quote-atcost', atCost);
    const priceInput = row.querySelector('[data-quote-price]');
    if (priceInput) priceInput.readOnly = atCost || percentage;
    row.querySelector('[data-quote-amount-fields]').hidden = percentage;
    row.querySelector('[data-quote-percent-fields]').hidden = !percentage && !retainedErrors.some((error) => /^(percentageRate|cargoValue):/.test(error));
    row.querySelector('[data-quote-unit]').readOnly = percentage;
    row.querySelector('[data-quote-base-currency]').textContent = val(row, 'li_currency[]');
    const unitLabel = row.querySelector('[data-quote-unit-label]');
    if (unitLabel) unitLabel.textContent = val(row, 'li_uom[]').trim().toLowerCase() === 'shipment' ? (labels.uiLang === 'zh' ? '按票' : 'Por embarque') : '';
    const maxField = row.querySelector('[data-quote-price-max]');
    const rangeEditor = row.querySelector('[data-quote-range-edit]');
    // A conflicting stored range remains editable so it can be corrected explicitly.
    if (rangeEditor) rangeEditor.hidden = !maxField.value.trim() && document.activeElement !== maxField;
    const chargeInput = {
      currency: val(row, 'li_currency[]'), included, chargeKind: val(row, 'li_chargeKind[]'),
      priceType: val(row, 'li_priceType[]') || 'amount',
      percentageRate: val(row, 'li_percentageRate[]'), cargoValue: val(row, 'li_cargoValue[]'),
      unit: val(row, 'li_unit[]'), unitPrice: val(row, 'li_unitPrice[]'),
      unitPriceMax: val(row, 'li_unitPriceMax[]'), isAtCost: atCost, pricingErrors: retainedErrors,
    };
    const charge = window.QuoteChargePricing?.calculateCharge(chargeInput);
    const needsCurrency = !row.hidden && !isLongTerm() && window.QuoteChargePricing?.requiresQuoteCurrency?.(chargeInput);
    row.querySelector('[data-quote-currency]').setAttribute('aria-invalid', String(!!needsCurrency));
    const status = row.querySelector('[data-quote-fee-status]');
    row.dataset.pricingStatus = needsCurrency ? 'invalid' : (charge?.status || 'invalid');
    if (status) {
      status.hidden = !needsCurrency && charge?.status !== 'invalid' && !(percentage && charge?.status === 'pending');
      status.textContent = needsCurrency ? labels.currencyRequired : charge?.status === 'invalid' ? labels.feeInvalid : labels.feePending;
    }
    if (needsCurrency) { cell.textContent = '—'; return null; }
    if (!charge || charge.status === 'invalid' || charge.status === 'pending') {
      cell.textContent = percentage && charge?.status === 'pending' ? labels.feePending : '—';
      return null;
    }
    if (charge.status === 'atcost') { cell.textContent = 'AT COST'; return null; }
    const isRange = charge.totalMax != null && charge.totalMax > charge.total;
    cell.textContent = fmtMoney(charge.total) + (isRange ? ' – ' + fmtMoney(charge.totalMax) : '');
    if (contingent || !included || row.hidden || isRange) return null;
    return { total: charge.total, currency: val(row, 'li_currency[]') };
  }

  function recomputeAll() {
    recomputeCargo();
    const subtotals = {};
    let hasCnyFee = false;
    form.querySelectorAll('[data-quote-row]').forEach((row) => {
      const amount = recomputeRow(row);
      if (!row.hidden && val(row, 'li_currency[]') === 'CNY') hasCnyFee = true;
      if (amount?.currency) subtotals[amount.currency] = roundMoney((subtotals[amount.currency] || 0) + amount.total);
    });
    if (cargoCalculation?.valid) {
      (cargoCalculation.subtotals || []).forEach(({ currency, amount }) => {
        subtotals[currency] = roundMoney((subtotals[currency] || 0) + amount);
      });
    }
    const subtotalBasis = JSON.stringify(quoteCurrencies.map((currency) => Math.round((subtotals[currency] || 0) * 100)));
    if (initialSubtotalBasis === null) initialSubtotalBasis = subtotalBasis;
    const indicative = form.querySelector('[data-quote-indicative]');
    // This conversion is server-rendered. Do not show an old FX total after
    // local edits change its underlying amounts.
    if (indicative) indicative.hidden = !!form.querySelector('[data-quote-currency][aria-invalid="true"]') ||
      subtotalBasis !== initialSubtotalBasis ||
      Object.keys(subtotals).some((currency) => !['MXN', 'USD'].includes(currency));
    refreshTemplateChoices();
    quoteCurrencies.forEach((currency) => {
      const el = form.querySelector(`[data-quote-subtotal-${currency.toLowerCase()}]`);
      if (el) el.textContent = fmtMoney(subtotals[currency] || 0);
      if (el && currency === 'CNY') el.parentElement.hidden = !hasCnyFee && subtotals.CNY == null;
    });
    syncQuoteTypeUi();
  }

  function syncQuoteTypeUi() {
    const longTerm = isLongTerm();
    form.querySelectorAll('[data-quote-single-only]').forEach((section) => {
      section.hidden = longTerm;
      section.querySelectorAll('input:not([type="hidden"]),select,button').forEach((control) => {
        if (longTerm) {
          if (!singleDisabledBefore.has(control)) singleDisabledBefore.set(control, control.disabled);
          control.disabled = true;
        } else if (singleDisabledBefore.has(control)) {
          control.disabled = singleDisabledBefore.get(control); singleDisabledBefore.delete(control);
        }
      });
    });
    const matrixSection = form.querySelector('[data-quote-long-term]');
    if (matrixSection) matrixSection.hidden = !longTerm;
    rateEditor?.setCargoType(cargoSelect?.value || '');
    rateEditor?.setQuoteMode(modeSelect?.value || 'mexico_only');
    rateEditor?.setEnabled(longTerm);
    rateEditor?.sync();
    syncSingleMirrors();
  }

  function syncSingleMirrors() {
    form.querySelector('[data-quote-single-mirrors]')?.remove();
    if (!isLongTerm()) return;
    const holder = document.createElement('div'); holder.hidden = true; holder.dataset.quoteSingleMirrors = '';
    // Keep the existing li_* contract when its editor is disabled. Each field
    // is mirrored in row order; existing hidden metadata continues to submit.
    form.querySelectorAll('[data-fee-section] [data-quote-row]').forEach((row) => {
      row.querySelectorAll('input:not([type="hidden"])[name],select[name]').forEach((control) => {
        const mirror = document.createElement('input'); mirror.type = 'hidden'; mirror.name = control.name; mirror.value = control.value; holder.append(mirror);
      });
    });
    const totals = byName(form, 'showTotals');
    if (totals?.checked) {
      const mirror = document.createElement('input'); mirror.type = 'hidden'; mirror.name = 'showTotals'; mirror.value = '1'; holder.append(mirror);
    }
    form.append(holder);
  }

  // The reference dictionary supplies official codes. Applicable configured
  // templates take precedence, but multiple matches require an explicit pick.
  const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  function codeChoices(row) {
    const kind = val(row, 'li_chargeKind[]');
    const configured = (settings.templates || [])
      .filter((t) => templateApplies(t, kind))
      .map((t) => ({ code: (t.code || '').trim(), zh: t.conceptZh, en: t.conceptEn, es: t.conceptEs, category: t.category }));
    const overrides = new Set(configured.map((fee) => fold(fee.code)).filter(Boolean));
    return [...configured, ...feeCodes.filter((fee) => !overrides.has(fold(fee.code)))];
  }

  function applyCode(row, fee) {
    // This is a code/name lookup, not a replacement of the quoted terms.
    const input = byName(row, 'li_code[]');
    // Choosing an uncoded template clears any former, unrelated code. Never
    // substitute a template ID, a translated name or the search text.
    input.value = fee.code;
    input.dataset.originalCode = fee.code;
    const category = byName(row, 'li_category[]');
    if (fee.category && [...category.options].some((option) => option.value === fee.category)) category.value = fee.category;
    for (const suffix of ['En', 'Zh', 'Es']) {
      const field = byName(row, `li_concept${suffix}[]`);
      if (field) field.value = fee[suffix.toLowerCase()] || fee.en || fee.description || '';
    }
  }

  // One floating list for the entire form. Keep it outside the horizontally
  // scrolling table so the last row and mobile users can see all suggestions.
  const codeList = document.createElement('div');
  codeList.hidden = true;
  codeList.id = 'quote-code-matches';
  codeList.className = 'quote-code-list';
  codeList.setAttribute('role', 'listbox');
  codeList.setAttribute('aria-label', labels.uiLang === 'zh' ? '费用代码搜索结果' : 'Códigos de cargos');
  form.append(codeList);
  let search = null;
  function closeCodeList() {
    search?.input.setAttribute('aria-expanded', 'false');
    search?.input.removeAttribute('aria-activedescendant');
    codeList.hidden = true;
    search = null;
  }
  function positionCodeList() {
    if (!search || codeList.hidden) return;
    const box = search.input.getBoundingClientRect();
    const below = window.innerHeight - box.bottom;
    const above = below < 190 && box.top > below;
    codeList.style.maxHeight = Math.min(282, Math.max(0, (above ? box.top : below) - 12)) + 'px';
    codeList.style.left = Math.max(8, Math.min(box.left, window.innerWidth - codeList.offsetWidth - 12)) + 'px';
    codeList.style.top = (above ? box.top - codeList.offsetHeight - 4 : box.bottom + 4) + 'px';
  }
  function showCodeList(input) {
    if (search?.input !== input) {
      closeCodeList();
      search = { input, options: codeChoices(input.closest('[data-quote-row]')) };
    }
    const query = fold(input.value);
    const terms = query.split(/\s+/);
    const matches = search.options.filter((fee) => {
      if (!query && !fee.code) return false;
      const text = fold([fee.code, fee.en, fee.zh, fee.es, fee.description].join(' '));
      return terms.every((word) => text.includes(word));
    });
    // Rank exact matches ahead of prefixes, then translations or fragments.
    const score = (fee) => fold(fee.code) === query ? 0 : fold(fee.code).startsWith(query) ? 1 : 2;
    search.results = matches.sort((a, b) => score(a) - score(b)).slice(0, 40);
    search.index = -1;
    input.removeAttribute('aria-activedescendant');
    codeList.replaceChildren();
    search.results.forEach((fee, index) => {
      const option = document.createElement('div');
      option.id = codeList.id + '-' + index;
      option.dataset.quoteCodeIndex = index;
      option.setAttribute('role', 'option');
      const code = document.createElement('strong');
      code.textContent = fee.code || (labels.uiLang === 'zh' ? '未设代码' : 'Sin código');
      const title = document.createElement('span');
      const names = [...new Set([fee[labels.uiLang], fee.en || fee.description, fee.zh, fee.es].filter(Boolean))];
      title.textContent = names.shift() || '';
      const info = document.createElement('small');
      const clearsCode = !fee.code && input.dataset.originalCode?.trim()
        ? (labels.uiLang === 'zh' ? '选择后清空原代码' : 'Se quitará el código anterior') : '';
      info.textContent = [...names, fee.category, clearsCode].filter(Boolean).join(' / ');
      title.append(info);
      option.append(code, title);
      codeList.append(option);
    });
    if (!matches.length) codeList.textContent = labels.uiLang === 'zh' ? '未匹配，保留手填代码' : 'Sin coincidencias. Se conserva el código manual.';
    codeList.scrollTop = 0;
    codeList.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    positionCodeList();
  }
  function chooseCode(index) {
    if (!search?.results[index]) return;
    applyCode(search.input.closest('[data-quote-row]'), search.results[index]);
    closeCodeList();
    recomputeAll();
  }
  codeList.addEventListener('mousedown', (event) => event.preventDefault());
  codeList.addEventListener('click', (event) => {
    const option = event.target.closest('[data-quote-code-index]');
    if (option) chooseCode(Number(option.dataset.quoteCodeIndex));
  });
  window.addEventListener('resize', positionCodeList);
  document.addEventListener('scroll', (event) => {
    if (search && event.target !== codeList) positionCodeList();
  }, true);
  function wireCode(input) {
    input.removeAttribute('list'); // Keep native datalist as a no-JS fallback.
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-controls', codeList.id);
    input.addEventListener('focus', () => {
      input.dataset.originalCode = input.value;
      showCodeList(input);
    });
    input.addEventListener('click', () => { if (!search) showCodeList(input); });
    input.addEventListener('input', () => { if (document.activeElement === input) showCodeList(input); });
    input.addEventListener('blur', closeCodeList);
    input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (!search) showCodeList(input);
        const count = search.results.length;
        if (!count) return;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        codeList.children[search.index]?.removeAttribute('aria-selected');
        search.index = search.index < 0 ? (step === 1 ? 0 : count - 1) : (search.index + step + count) % count;
        const current = codeList.children[search.index];
        current.setAttribute('aria-selected', 'true');
        input.setAttribute('aria-activedescendant', current.id);
        current.scrollIntoView({ block: 'nearest' });
      } else if (search && event.key === 'Enter') {
        event.preventDefault();
        if (search.index >= 0 || (input.value.trim() && search.results.length)) chooseCode(Math.max(0, search.index));
        else closeCodeList();
      } else if (search && event.key === 'Escape') {
        input.value = input.dataset.originalCode;
        closeCodeList();
      }
    });
  }

  function wireRow(row) {
    wireCode(row.querySelector('[data-quote-code]'));
    row.addEventListener('input', (event) => { clearSavedPricingErrors(row, event.target); recomputeAll(); });
    row.addEventListener('change', (event) => {
      clearSavedPricingErrors(row, event.target);
      if (event.target.matches('[data-quote-atcost-toggle]')) byName(row, 'li_atCost[]').value = event.target.checked ? '1' : '0';
      if (event.target.matches('[data-quote-included-toggle]')) byName(row, 'li_included[]').value = event.target.checked ? '1' : '0';
      if (event.target.name === 'li_category[]') byName(row, 'li_currency[]').value = currencyDefault(event.target.value);
      if (event.target.matches('[data-quote-code]') && event.target.value.trim()) {
        const matches = codeChoices(row).filter((fee) => fold(fee.code) === fold(event.target.value));
        if (matches.length === 1) applyCode(row, matches[0]);
      }
      if (event.target.matches('[data-quote-language]')) {
        row.querySelector(`[data-quote-language-field="${event.target.dataset.quoteLanguage}"]`).hidden = !event.target.checked;
      }
      recomputeAll();
    });
    row.querySelector('[data-quote-remove]')?.addEventListener('click', () => deleteFeeRow(row));
  }

  function buildRow(kind, data = {}) {
    const source = document.querySelector('#quote-row-template')?.content.querySelector('[data-quote-row]');
    if (!source) return null;
    const row = source.cloneNode(true);
    const fields = {
      section: data.section || 'mexico', category: data.category || 'SHIPPING LINE',
      conceptEn: data.conceptEn || '', conceptZh: data.conceptZh || '', conceptEs: data.conceptEs || '', code: data.code || '',
      pricingErrors: JSON.stringify(Array.isArray(data.pricingErrors) ? data.pricingErrors : []),
      priceType: data.priceType || 'amount', percentageRate: data.percentageRate ?? '', cargoValue: data.cargoValue ?? '',
      unit: data.defaultQuantity ?? data.unit ?? '', uom: data.unitOfMeasure || data.uom || '', unitPrice: data.unitPrice ?? '', unitPriceMax: data.unitPriceMax ?? '',
      currency: data.currency || currencyDefault(data.category || 'SHIPPING LINE'), remark: data.remark || '', atCost: data.isAtCost ? '1' : '0',
      id: data.id || ('li-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)), source: data.source || 'manual',
      chargeKind: kind, appliesTo: Array.isArray(data.appliesTo) ? data.appliesTo.join(',') : (data.appliesTo || ''),
      included: kind !== 'contingent' && data.included !== false && !(data.included == null && data.selectionRequired) ? '1' : '0',
    };
    Object.entries(fields).forEach(([key, value]) => { const field = byName(row, `li_${key}[]`); if (field) field.value = String(value); });
    row.dataset.chargeKind = kind;
    row.querySelector('[data-quote-atcost-toggle]').checked = fields.atCost === '1';
    const inclusion = row.querySelector('[data-quote-included-toggle]');
    if (kind === 'contingent') inclusion?.closest('label').remove();
    else if (inclusion) inclusion.checked = fields.included === '1';
    return row;
  }

  function templateApplies(template, kind, existingIds) {
    if (template.enabled !== true || !template.id || existingIds?.has(template.id)) return false;
    if ((template.chargeKind === 'contingent' ? 'contingent' : 'fixed') !== kind) return false;
    if (template.section === 'foreign' && modeSelect?.value !== 'ocean_mexico') return false;
    const modes = Array.isArray(template.appliesTo) ? template.appliesTo : [];
    return !cargoSelect?.value || !modes.length || modes.includes(cargoSelect.value);
  }

  function refreshTemplateChoices() {
    const existingIds = new Set([...form.querySelectorAll('[name="li_id[]"]')].map((field) => field.value));
    form.querySelectorAll('[data-quote-template-picker]').forEach((select) => {
      const kind = select.dataset.quoteTemplatePicker;
      const previous = select.value;
      const available = (settings.templates || []).filter((template) => templateApplies(template, kind, existingIds));
      select.replaceChildren();
      const placeholder = document.createElement('option');
      placeholder.value = ''; placeholder.textContent = available.length ? labels.templateSelect : labels.templateEmpty;
      select.append(placeholder);
      for (const template of available) {
        const option = document.createElement('option'); option.value = template.id;
        option.textContent = (labels.uiLang === 'zh' ? template.conceptZh : template.conceptEs) || template.conceptEn || template.code || template.id;
        select.append(option);
      }
      select.value = available.some((template) => template.id === previous) ? previous : '';
      select.disabled = !available.length;
      const button = form.querySelector(`[data-quote-add-template="${kind}"]`);
      if (button) button.disabled = !select.value;
    });
  }

  form.querySelectorAll('[data-quote-template-picker]').forEach((select) => select.addEventListener('change', () => {
    const button = form.querySelector(`[data-quote-add-template="${select.dataset.quoteTemplatePicker}"]`);
    if (button) button.disabled = !select.value;
  }));
  form.querySelectorAll('[data-quote-add-template]').forEach((button) => button.addEventListener('click', () => {
    const kind = button.dataset.quoteAddTemplate;
    const picker = form.querySelector(`[data-quote-template-picker="${kind}"]`);
    const template = (settings.templates || []).find((entry) => entry.id === picker?.value);
    const existing = new Set([...form.querySelectorAll('[name="li_id[]"]')].map((field) => field.value));
    if (!template || !templateApplies(template, kind, existing)) return;
    const row = buildRow(kind, template);
    if (!row) return;
    form.querySelector(`[data-quote-rows="${kind}"]`).append(row);
    removedTemplateIds.delete(template.id);
    wireRow(row); recomputeAll();
    row.querySelector('.concept-cell input[type="text"]')?.focus();
  }));

  function seedForeignTemplates() {
    if (modeSelect?.value !== 'ocean_mexico') return;
    const existing = new Set([...form.querySelectorAll('[name="li_id[]"]')].map((f) => f.value));
    for (const template of settings.templates || []) {
      if (template.section !== 'foreign' || template.enabled !== true || existing.has(template.id) || removedTemplateIds.has(template.id)) continue;
      const kind = template.chargeKind === 'contingent' ? 'contingent' : 'fixed';
      const row = buildRow(kind, template);
      if (row) { form.querySelector(`[data-quote-rows="${kind}"]`)?.append(row); existing.add(template.id); wireRow(row); }
    }
  }
  form.querySelectorAll('[data-quote-row]').forEach(wireRow);
  form.querySelectorAll('[data-quote-add]').forEach((button) => button.addEventListener('click', () => {
    const kind = button.dataset.quoteAdd === 'contingent' ? 'contingent' : 'fixed';
    const row = buildRow(kind, { unit: 1, appliesTo: cargoTypes.includes(activeCargoType) ? [activeCargoType] : cargoTypes });
    if (!row) return;
    form.querySelector(`[data-quote-rows="${kind}"]`).append(row);
    wireRow(row); recomputeAll();
    row.querySelector('.concept-cell input[type="text"]')?.focus();
  }));
  modeSelect?.addEventListener('change', () => { if (!isLongTerm()) seedForeignTemplates(); recomputeAll(); });
  quoteTypeSelect?.addEventListener('change', recomputeAll);
  cargoSelect?.addEventListener('change', () => {
    saveCargoState();
    activeCargoType = cargoSelect.value;
    if (cargoTypes.includes(activeCargoType)) restoreCargoState(activeCargoType, cargoStates[activeCargoType] || newCargoState(activeCargoType));
    if (cargoTypes.includes(activeCargoType)) {
      const department = byName(form, 'department');
      const transportMode = byName(form, 'transportMode');
      if (department) department.value = activeCargoType === 'AIR' ? 'AIR' : 'OCEAN';
      if (transportMode) transportMode.value = activeCargoType === 'AIR' ? 'AIR' : 'SEA';
    }
    recomputeAll();
  });

  const cargoRows = {
    container: { list: form.querySelector('[data-cargo-container-rows]'), selector: '[data-cargo-container-row]' },
    package: { list: form.querySelector('[data-cargo-package-rows]'), selector: '[data-cargo-package-row]' },
  };
  const cargoRowTemplates = Object.fromEntries(Object.entries(cargoRows).map(([kind, collection]) => [kind, collection.list?.querySelector(collection.selector)?.cloneNode(true)]));
  function restoreCargoState(type, state) {
    const kind = type === 'FCL' ? 'container' : 'package';
    const collection = cargoRows[kind];
    const fields = kind === 'container'
      ? { containerType: 'cargo_containerType[]', quantity: 'cargo_containerQuantity[]', unitPrice: 'cargo_containerPrice[]', currency: 'cargo_containerCurrency[]' }
      : Object.fromEntries(['lengthCm', 'widthCm', 'heightCm', 'packageCount', 'weightKg', 'weightCount'].map((key) => [key, `cargo_${key}[]`]));
    const entries = state[kind === 'container' ? 'containers' : 'packages'];
    const rows = Array.isArray(entries) && entries.length ? entries : [kind === 'container' ? { currency: state.currency || currencyDefault('TRANSPORTATION') } : {}];
    if (collection.list && cargoRowTemplates[kind]) {
      collection.list.replaceChildren(...rows.map((entry) => {
        const row = cargoRowTemplates[kind].cloneNode(true);
        for (const [key, name] of Object.entries(fields)) byName(row, name).value = entry[key] ?? '';
        const total = row.querySelector('[data-cargo-container-total]');
        if (total) total.textContent = '—';
        return row;
      }));
    }
    if (type !== 'FCL') {
      for (const key of ['unitPrice', 'currency', 'manualChargeable', 'volumeDivisor']) {
        const field = byName(form, `cargo_${key}`);
        if (field) field.value = state[key] ?? '';
      }
      byName(form, 'cargo_method').value = state.method || (type === 'AIR' ? 'manual' : 'raw_max');
    }
  }
  function clearCargoRow(row) {
    row.querySelectorAll('input,select').forEach((input) => { input.value = ''; });
    const currency = byName(row, 'cargo_containerCurrency[]');
    if (currency) currency.value = currencyDefault('TRANSPORTATION');
    const total = row.querySelector('[data-cargo-container-total]');
    if (total) total.textContent = '—';
  }
  form.querySelectorAll('[data-cargo-add]').forEach((button) => button.addEventListener('click', () => {
    const collection = cargoRows[button.dataset.cargoAdd];
    const row = collection?.list.querySelector(collection.selector)?.cloneNode(true);
    if (!row) return;
    clearCargoRow(row); collection.list.append(row); recomputeAll(); row.querySelector('input')?.focus();
  }));
  Object.entries(cargoRows).forEach(([kind, { list, selector }]) => {
    const update = (event) => { clearCargoFieldErrors(event.target); recomputeAll(); };
    list?.addEventListener('input', update);
    list?.addEventListener('change', update);
    list?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-cargo-remove]');
      if (!button) return;
      const row = button.closest(selector);
      const rows = [...list.querySelectorAll(selector)];
      clearCargoRowErrors(kind, rows.indexOf(row), rows.length > 1);
      if (rows.length > 1) row.remove(); else clearCargoRow(row);
      recomputeAll();
    });
  });
  ['cargo_unitPrice', 'cargo_currency', 'cargo_method', 'cargo_manualChargeable', 'cargo_volumeDivisor'].forEach((name) => {
    const update = (event) => { clearCargoFieldErrors(event.target); recomputeAll(); };
    byName(form, name)?.addEventListener('input', update);
    byName(form, name)?.addEventListener('change', update);
  });
  form.querySelector('[data-cargo-reset]')?.addEventListener('click', () => {
    if (!cargoTypes.includes(activeCargoType)) return;
    cargoStates[activeCargoType] = newCargoState(activeCargoType);
    if (Array.isArray(cargoStates._validationErrors)) cargoStates._validationErrors = cargoStates._validationErrors.filter((error) => error !== `cargoPricingByType:${activeCargoType}:invalid_state`);
    for (const type of cargoTypes) {
      if (Array.isArray(cargoStates[type]?.validationErrors)) cargoStates[type].validationErrors = cargoStates[type].validationErrors.filter((error) => error !== `cargoPricingByType:${activeCargoType}:invalid_state`);
    }
    restoreCargoState(activeCargoType, cargoStates[activeCargoType]);
    recomputeAll();
  });
  form.querySelector('[data-cargo-reset-all]')?.addEventListener('click', () => {
    Object.keys(cargoStates).forEach((key) => { delete cargoStates[key]; });
    if (cargoTypes.includes(activeCargoType)) {
      cargoStates[activeCargoType] = newCargoState(activeCargoType);
      restoreCargoState(activeCargoType, cargoStates[activeCargoType]);
    }
    recomputeAll();
  });
  form.querySelector('[data-quote-address]')?.addEventListener('change', (event) => {
    const delivery = byName(form, 'delivery');
    if (!delivery || !event.target.value.trim()) return;
    delivery.value = event.target.value;
    event.target.value = '';
    delivery.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const draftPicker = form.querySelector('[data-quote-draft-picker]');
  const openDraft = form.querySelector('[data-quote-open-draft]');
  draftPicker?.addEventListener('change', () => { if (openDraft) openDraft.disabled = !draftPicker.value; });
  openDraft?.addEventListener('click', () => {
    if (draftPicker?.value) window.location.assign('/workbench/quote?draft=' + encodeURIComponent(draftPicker.value));
  });
  const codeFields = ['customerCode', 'salesCode'].map((name) => byName(form, name));
  function validateCodes() {
    const mismatch = Boolean(codeFields[0]?.value.trim()) !== Boolean(codeFields[1]?.value.trim());
    codeFields.forEach((field) => field?.setCustomValidity(mismatch ? labels.codesPair : ''));
  }
  codeFields.forEach((field) => field?.addEventListener('input', validateCodes));
  validateCodes();
  form.addEventListener('submit', (event) => {
    saveCargoState(); rateEditor?.sync(); syncSingleMirrors();
    if (isLongTerm() && event.submitter?.getAttribute('formaction')?.endsWith('/pdf') && rateEditor?.validate({ forExport: true }).length) {
      event.preventDefault();
      const errors = form.querySelector('[data-rate-card-errors]');
      if (errors) { errors.tabIndex = -1; errors.focus(); }
    }
  });

  const gdRows = form.querySelector('[data-gd-rows]');
  form.querySelector('[data-gd-add]')?.addEventListener('click', () => {
    const row = document.createElement('div');
    row.className = 'quote-extra-row'; row.dataset.gdRow = '';
    for (const [name, title, placeholder] of [['gd_label[]', labels.fieldName, labels.fieldExample], ['gd_value[]', labels.fieldValue, labels.valueExample]]) {
      const label = document.createElement('label'); label.className = 'quote-field';
      const caption = document.createElement('span'); caption.textContent = title;
      const input = document.createElement('input'); input.type = 'text'; input.name = name; input.placeholder = placeholder;
      label.append(caption, input); row.append(label);
    }
    const button = document.createElement('button'); button.type = 'button'; button.className = 'ghost-button compact-button';
    button.dataset.gdRemove = ''; button.textContent = '×'; button.setAttribute('aria-label', labels.remove || 'Remove');
    row.append(button); gdRows.append(row); row.querySelector('input').focus();
  });
  gdRows?.addEventListener('click', (event) => event.target.closest('[data-gd-remove]')?.closest('[data-gd-row]')?.remove());

  const remarkList = form.querySelector('[data-remark-list]');
  if (remarkList) {
    let dragging = null;
    remarkList.addEventListener('dragstart', (event) => { dragging = event.target.closest('[data-remark-item]'); if (dragging && event.dataTransfer) event.dataTransfer.effectAllowed = 'move'; });
    remarkList.addEventListener('dragend', () => { dragging = null; });
    remarkList.addEventListener('dragover', (event) => {
      if (!dragging) return;
      event.preventDefault(); const over = event.target.closest('[data-remark-item]');
      if (!over || over === dragging) return;
      const rect = over.getBoundingClientRect();
      remarkList.insertBefore(dragging, event.clientY > rect.top + rect.height / 2 ? over.nextSibling : over);
    });
  }
  if (cargoTypes.includes(activeCargoType) && cargoStates[activeCargoType]) restoreCargoState(activeCargoType, cargoStates[activeCargoType]);
  recomputeAll();
})();
