// Server-side view layer: the request-shaping + EJS render-prep helpers for the
// workbench (handover/customs/inland/quote) and admin pages, plus the small
// shared accessors (baseView, getModuleData, loadShippingData, redirectWithFlash).
// Pure data/presentation transforms — extracted from server.js as a pure move
// (bodies are byte-for-byte the originals). Layer: lib. createApp assembles these
// into the per-route ctx objects.
//
// Public API: see module.exports at the bottom.

const { randomUUID } = require("node:crypto");
const { filterTaxNotes, validateQuoteNaming } = require("./quote-export");
const { effectiveRoute } = require("./inland-routes");
const {
  VEHICLE_TYPE_KEYS,
  normalizeVehicleType,
  getVehiclePrice,
} = require("./inland-vehicles");
const { refreshExchangeRatesIfStale } = require("./exchange-rates");
const {
  getLanguageOptions,
  getModulePresentation,
  getModulePresentations,
} = require("./i18n");
const { DEFAULT_MODULE_KEY, normalizeModuleKey } = require("./modules");
const {
  BUSINESS_NATURE_OPTIONS,
  CURRENCY_OPTIONS,
  DEMURRAGE_CUTOFF_OPTIONS,
  PRICE_MODE_OPTIONS,
  getDemurrageCutoffLabel,
  getTaxRateLabel,
  getLocalizedOptions,
  normalizeBusinessNature,
} = require("./options");
const {
  getShippingData,
  localizedInlandName,
  saveExchangeRates,
  RATE_GROUP_NAMES,
} = require("./store");
const {
  DEFAULT_QUOTE_HEADER,
  QUOTE_DEPARTMENT_OPTIONS,
  QUOTE_INCOTERM_OPTIONS,
  QUOTE_TRANSPORT_MODE_OPTIONS,
  QUOTE_CARGO_TYPE_OPTIONS,
  normalizeQuoteCargoTypes,
  QUOTE_UOM_OPTIONS,
  QUOTE_GROUP_ORDER,
  QUOTE_MODES,
  normalizeQuoteMode,
  buildInitialLineItems,
  reconcileLineItemsForMode,
  computeQuoteTotals,
  quoteNotesForHeader,
  groupRowsForRender,
  groupRowsBySection,
  generateQuoteNumber,
  resolveQuoteRoute,
} = require("./quote");
const { ensureArray, parseWholeNumber } = require("./rule-engine");
const { parseCargoPricing, parseCargoPricingByType, cargoCalculation, buildCargoChargeRows, activeQuoteRows, historicalQuoteCargoType } = require("./quote-workflow");
const { normalizeCargoPricingRules, QUOTE_CURRENCIES } = require("./quote-config");
const { requiresQuoteCurrency } = require("../../public/quote-charge-pricing");
const { normalizeQuoteType, normalizeRateCardsByType, parseRateCardsByType, createDefaultRateCard, buildRateCardView } = require("../../public/quote-rate-card");
const {
  formatTerminalMixSummary,
  buildTaxOverrides,
  buildDefaultContainerRows,
  buildHandoverFormData,
} = require("./handover-forms");

function redirectWithFlash(req, res, type, message, target) {
  req.session.flash = { type, message };
  return res.redirect(target);
}

function getModuleData(shippingData, moduleKey) {
  const normalizedModuleKey = normalizeModuleKey(moduleKey);
  return (
    shippingData.modules?.[normalizedModuleKey] ||
    shippingData.modules?.[DEFAULT_MODULE_KEY]
  );
}

async function loadShippingData(options = {}) {
  let shippingData = await getShippingData();
  const shouldRefreshRates =
    process.env.SKIP_FX_REFRESH === "1" ? false : options.refreshRates !== false;

  if (shouldRefreshRates) {
    const refreshed = await refreshExchangeRatesIfStale(shippingData, {
      force: options.forceRefreshRates,
    });
    if (refreshed.changed) {
      // Persist ONLY exchangeRates (targeted), so this frequent write cannot
      // clobber concurrent carrier/customs/inland edits. See saveExchangeRates.
      await saveExchangeRates(refreshed.data);
      shippingData = refreshed.data;
    }
  }
  return shippingData;
}

function buildModuleLinks(language) {
  return getModulePresentations(language).map((module) => ({
    ...module,
    salesHref: `/workbench/${module.key}`,
    adminSettingsHref: `/admin/${module.key}/settings`,
    adminShippingLinesHref: `/admin/${module.key}/shipping-lines`,
  }));
}

function getSafeReturnTo(rawPath) {
  const value = String(rawPath || "").trim();
  if (!value.startsWith("/")) {
    return `/workbench/${DEFAULT_MODULE_KEY}`;
  }
  return value;
}

function baseView(req, overrides = {}) {
  const currentModuleKey = overrides.currentModuleKey || null;
  const currentModule = currentModuleKey
    ? getModulePresentation(currentModuleKey, req.language)
    : null;

  return {
    currentPath: req.path,
    currentArea: overrides.currentArea || null,
    currentModuleKey,
    currentModule,
    currentAdminSection: overrides.currentAdminSection || null,
    user: req.session.user || null,
    userRoleLabel: req.session.user ? req.t(`roles.${req.session.user.role}`) : null,
    flash: req.flash || req.session.flash || null,
    lang: req.language,
    t: req.t,
    languageOptions: getLanguageOptions(req.language),
    languageReturnTo: overrides.languageReturnTo || req.originalUrl || "/",
    modules: buildModuleLinks(req.language),
    pageTitle: overrides.pageTitle || req.t("app.name"),
    ...overrides,
  };
}

function getSelectedLine(moduleData, selectedId) {
  const shippingLines = moduleData.shippingLines || [];
  return (
    shippingLines.find((entry) => entry.id === selectedId) ||
    shippingLines[0] ||
    null
  );
}

function buildDefaultHandoverFormData(moduleData, selectedLine, linkedContext = null) {
  return {
    shippingLineId: linkedContext?.shippingLineId || selectedLine?.id || "",
    blCount: 1,
    demurrageDays: linkedContext?.demurrageDays || 0,
    priceMode: linkedContext?.priceMode || moduleData.settings.defaultPriceMode,
    quoteCurrency:
      linkedContext?.quoteCurrency || moduleData.settings.defaultQuoteCurrency,
    businessNature: linkedContext?.businessNature || "handover_only",
    taxOverrides: linkedContext?.taxOverrides || {},
    containerRows:
      linkedContext?.containerRows?.length
        ? linkedContext.containerRows
        : buildDefaultContainerRows(moduleData.containerTypes),
  };
}

function resolveCustomsSelections(moduleData, partialFormData = {}) {
  const shippingLine =
    moduleData.shippingLines.find(
      (line) => line.id === partialFormData.shippingLineId
    ) ||
    moduleData.shippingLines[0] ||
    null;
  const port =
    moduleData.ports.find((entry) => entry.id === partialFormData.portId) ||
    moduleData.ports[0] ||
    null;
  const terminal =
    port?.terminals.find((entry) => entry.id === partialFormData.terminalId) ||
    port?.terminals[0] ||
    null;
  const availableYards = (moduleData.yards || []).filter(
    (yard) =>
      (!port || yard.portIds.includes(port.id)) &&
      (!shippingLine || yard.shippingLineIds.includes(shippingLine.id))
  );
  const yard =
    availableYards.find((entry) => entry.id === partialFormData.yardId) ||
    availableYards[0] ||
    null;

  return {
    shippingLine,
    port,
    terminal,
    availableYards,
    yard,
  };
}

function buildDefaultCustomsFormData(moduleData, linkedContext = null) {
  const defaults = resolveCustomsSelections(moduleData, linkedContext || {});
  return {
    shippingLineId: defaults.shippingLine?.id || "",
    portId: defaults.port?.id || "",
    terminalId: defaults.terminal?.id || "",
    yardId: defaults.yard?.id || "",
    storageDays: linkedContext?.storageDays || 0,
    priceMode: linkedContext?.priceMode || moduleData.settings.defaultPriceMode,
    quoteCurrency:
      linkedContext?.quoteCurrency || moduleData.settings.defaultQuoteCurrency,
    businessNature: linkedContext?.businessNature || "customs_only",
    taxOverrides: linkedContext?.taxOverrides || {},
    containerRows:
      linkedContext?.containerRows?.length
        ? linkedContext.containerRows
        : buildDefaultContainerRows(moduleData.containerTypes),
  };
}

function buildCustomsFormData(moduleData, body, linkedContext = null) {
  const groupKeys = ensureArray(body.containerGroupKey);
  const quantities = ensureArray(body.containerCount);
  const containerRows = groupKeys.map((groupKey, index) => ({
    containerGroupKey: groupKey,
    quantity: parseWholeNumber(quantities[index], 0),
  }));

  const preliminary = {
    shippingLineId:
      body.shippingLineId || linkedContext?.shippingLineId || moduleData.shippingLines?.[0]?.id || "",
    portId: body.portId || linkedContext?.portId || moduleData.ports?.[0]?.id || "",
    terminalId: body.terminalId || linkedContext?.terminalId || "",
    yardId: body.yardId || linkedContext?.yardId || "",
  };
  const selections = resolveCustomsSelections(moduleData, preliminary);

  return {
    shippingLineId: selections.shippingLine?.id || "",
    portId: selections.port?.id || "",
    terminalId:
      body.terminalId && selections.port?.terminals.some((terminal) => terminal.id === body.terminalId)
        ? body.terminalId
        : selections.terminal?.id || "",
    yardId:
      body.yardId && selections.availableYards.some((yard) => yard.id === body.yardId)
        ? body.yardId
        : selections.yard?.id || "",
    storageDays: parseWholeNumber(body.storageDays, linkedContext?.storageDays || 0),
    priceMode: body.priceMode || moduleData.settings.defaultPriceMode,
    quoteCurrency: body.quoteCurrency || moduleData.settings.defaultQuoteCurrency,
    businessNature: normalizeBusinessNature(
      body.businessNature,
      linkedContext?.businessNature || "customs_only"
    ),
    taxOverrides: buildTaxOverrides(body),
    containerRows: containerRows.length
      ? containerRows
      : buildDefaultContainerRows(moduleData.containerTypes),
  };
}

function rememberCalculatorState(req, moduleKey, formData) {
  const snapshots = req.session.lastCalculatorForms || {};
  snapshots[moduleKey] = formData;
  req.session.lastCalculatorForms = snapshots;
}

function rememberLinkedWorkflow(req, context = {}) {
  req.session.linkedWorkflow = {
    ...req.session.linkedWorkflow,
    ...context,
  };
}

function buildBusinessNatureOptions(moduleKey, t) {
  const allowedValues =
    moduleKey === "handover"
      ? ["handover_only", "handover_customs"]
      : moduleKey === "customs"
        ? ["customs_only", "handover_customs"]
        : ["customs_only"];

  return getLocalizedOptions(BUSINESS_NATURE_OPTIONS, t).filter((option) =>
    allowedValues.includes(option.value)
  );
}

function buildTaxOverrideOptions(moduleData, t) {
  return [
    { value: "default", label: t("tax.defaultOption") },
    ...(moduleData.taxRatePresets || []).map((preset) => ({
      value: String(preset.rate),
      label: preset.label,
    })),
  ];
}

function buildHandoverTaxControls(selectedLine, t) {
  if (!selectedLine) {
    return [];
  }

  const controls = (selectedLine.localCharges || []).map((charge) => ({
    key: `handover:charge:${charge.id}`,
    label: charge.concept,
    defaultLabel: getTaxRateLabel(charge.taxRate),
  }));

  controls.push({
    key: "handover:guarantee",
    label: t("calculator.guaranteeName"),
    defaultLabel: getTaxRateLabel(selectedLine.guarantee?.taxRate || 0),
  });

  controls.push({
    key: "handover:demurrage",
    label: t("categories.demurrage"),
    defaultLabel: getTaxRateLabel(
      selectedLine.demurrage?.ruleSets?.[0]?.rules?.[0]?.taxRate ||
        selectedLine.demurrage?.rulesByGroup?.[selectedLine.containerGroups?.[0]?.key]?.[0]?.taxRate ||
        0
    ),
  });

  return controls;
}

function buildCustomsTaxControls(customsContext, t) {
  const controls = [];

  for (const charge of customsContext.terminal?.fixedCharges || []) {
    controls.push({
      key: `customs:fixed:${charge.id}`,
      label: `${t("customs.categories.terminalFixed")} · ${charge.concept}`,
      defaultLabel: getTaxRateLabel(charge.taxRate),
    });
  }

  controls.push({
    key: "customs:storage",
    label: t("customs.categories.terminalStorage"),
    defaultLabel: getTaxRateLabel(
      customsContext.terminal?.storageRulesByContainer?.[
        customsContext.moduleData?.containerTypes?.[0]?.key
      ]?.[0]?.taxRate || 0
    ),
  });

  for (const charge of customsContext.yard?.dropoffCharges || []) {
    controls.push({
      key: `customs:dropoff:${charge.id}`,
      label: `${t("customs.categories.yardDropoff")} · ${charge.concept}`,
      defaultLabel: getTaxRateLabel(charge.taxRate),
    });
  }

  for (const charge of customsContext.yard?.customsCharges || []) {
    controls.push({
      key: `customs:yard:${charge.id}`,
      label: `${t("customs.categories.yardCustoms")} · ${charge.concept}`,
      defaultLabel: getTaxRateLabel(charge.taxRate),
    });
  }

  return controls;
}

function buildHandoverDependencyData(moduleData, t) {
  return {
    labels: {
      invoiceLockedYes: t("calculator.metadataInvoiceLockedYes"),
      invoiceLockedNo: t("calculator.metadataInvoiceLockedNo"),
      guaranteeOn: t("calculator.metadataGuaranteeOn"),
      guaranteeOff: t("calculator.metadataGuaranteeOff"),
    },
    taxOverrideOptions: buildTaxOverrideOptions(moduleData, t),
    containerTypes: moduleData.containerTypes || [],
    lines: (moduleData.shippingLines || []).map((line) => ({
      id: line.id,
      name: line.name,
      invoiceNote: line.invoiceNote || "",
      invoiceLabel: line.invoiceToConsigneeOnly
        ? t("calculator.metadataInvoiceLockedYes")
        : t("calculator.metadataInvoiceLockedNo"),
      cutoffLabel: getDemurrageCutoffLabel(line.demurrageCutoffHandledBy, t),
      guaranteeLabel: line.guarantee?.benefitEnabled
        ? t("calculator.metadataGuaranteeOn")
        : t("calculator.metadataGuaranteeOff"),
      terminalMixLabel: formatTerminalMixSummary(line.terminalMix || [], t),
      taxControls: buildHandoverTaxControls(line, t),
    })),
  };
}

function buildCustomsDependencyData(moduleData, t) {
  const firstContainerKey = moduleData.containerTypes?.[0]?.key || "";
  const compactCharge = (charge) => ({
    id: charge.id,
    concept: charge.concept,
    taxRate: charge.taxRate,
  });

  return {
    labels: {
      noYardsAvailable: t("customs.noYardsAvailable"),
      notConfigured: t("common.notConfigured"),
      terminalFixed: t("customs.categories.terminalFixed"),
      terminalStorage: t("customs.categories.terminalStorage"),
      yardDropoff: t("customs.categories.yardDropoff"),
      yardCustoms: t("customs.categories.yardCustoms"),
    },
    taxOverrideOptions: buildTaxOverrideOptions(moduleData, t),
    ports: (moduleData.ports || []).map((entry) => ({
      id: entry.id,
      name: entry.name,
      terminals: (entry.terminals || []).map((terminal) => ({
        id: terminal.id,
        name: terminal.name,
        fixedCharges: (terminal.fixedCharges || []).map(compactCharge),
        storageTaxRate:
          terminal.storageRulesByContainer?.[firstContainerKey]?.[0]?.taxRate ||
          0,
      })),
    })),
    yards: (moduleData.yards || []).map((entry) => ({
      id: entry.id,
      name: entry.name,
      portIds: entry.portIds || [],
      shippingLineIds: entry.shippingLineIds || [],
      dropoffCharges: (entry.dropoffCharges || []).map(compactCharge),
      customsCharges: (entry.customsCharges || []).map(compactCharge),
    })),
  };
}

function renderHandoverWorkbench(req, res, payload) {
  const moduleMeta = getModulePresentation(payload.moduleKey, req.language);
  const taxControls = buildHandoverTaxControls(payload.selectedLine, req.t);

  res.render(
    "workbench",
    baseView(req, {
      pageTitle: `${moduleMeta.title} | ${req.t("app.name")}`,
      currentArea: "sales",
      currentModuleKey: payload.moduleKey,
      selectedModule: moduleMeta,
      moduleData: payload.moduleData,
      shippingLines: payload.moduleData.shippingLines || [],
      selectedLine: payload.selectedLine || null,
      selectedLineTerminalMixLabel: formatTerminalMixSummary(
        payload.selectedLine?.terminalMix || [],
        req.t
      ),
      result: payload.result || null,
      formData: payload.formData || null,
      priceModeOptions: getLocalizedOptions(PRICE_MODE_OPTIONS, req.t),
      currencyOptions: CURRENCY_OPTIONS,
      businessNatureOptions: buildBusinessNatureOptions(payload.moduleKey, req.t),
      taxOverrideOptions: buildTaxOverrideOptions(payload.moduleData, req.t),
      taxControls,
      dependencyData: buildHandoverDependencyData(payload.moduleData, req.t),
      canContinueToCustoms:
        payload.result?.businessNature === "handover_customs",
      languageReturnTo: `/workbench/${payload.moduleKey}?restoreLast=1`,
    })
  );
}

function renderCustomsWorkbench(req, res, payload) {
  const moduleMeta = getModulePresentation(payload.moduleKey, req.language);
  const customsContext = {
    moduleData: payload.moduleData,
    shippingLine: payload.customsSelections.shippingLine,
    port: payload.customsSelections.port,
    terminal: payload.customsSelections.terminal,
    yard: payload.customsSelections.yard,
  };

  res.render(
    "workbench-customs",
    baseView(req, {
      pageTitle: `${moduleMeta.title} | ${req.t("app.name")}`,
      currentArea: "sales",
      currentModuleKey: payload.moduleKey,
      selectedModule: moduleMeta,
      moduleData: payload.moduleData,
      formData: payload.formData,
      result: payload.result || null,
      customsSelections: payload.customsSelections,
      priceModeOptions: getLocalizedOptions(PRICE_MODE_OPTIONS, req.t),
      currencyOptions: CURRENCY_OPTIONS,
      businessNatureOptions: buildBusinessNatureOptions(payload.moduleKey, req.t),
      taxOverrideOptions: buildTaxOverrideOptions(payload.moduleData, req.t),
      taxControls: buildCustomsTaxControls(customsContext, req.t),
      dependencyData: buildCustomsDependencyData(payload.moduleData, req.t),
      linkedHandoverContext: payload.linkedHandoverContext || null,
      languageReturnTo: `/workbench/${payload.moduleKey}?restoreLast=1`,
    })
  );
}

function buildDefaultInlandFormData(moduleData, destQuery) {
  const destinations = moduleData.destinations || [];
  const requested = destinations.find((dest) => dest.id === destQuery && dest.enabled);
  return {
    destinationId: requested ? requested.id : "",
    serviceType: "sencillo",
    quantity: 1,
    priceMode: moduleData.settings?.defaultPriceMode || "pretax",
    taxRateOverride: "default",
    precisePointId: "",
    includeBurreo: false,
  };
}

function buildInlandFormData(moduleData, body = {}) {
  return {
    destinationId: String(body.destinationId || "").trim(),
    serviceType: normalizeVehicleType(body.serviceType),
    quantity: parseWholeNumber(body.quantity, 1),
    priceMode: body.priceMode || moduleData.settings?.defaultPriceMode || "pretax",
    taxRateOverride: body.taxRateOverride || "default",
    precisePointId: String(body.precisePointId || "").trim(),
    includeBurreo: body.includeBurreo === "1" || body.includeBurreo === "true" || body.includeBurreo === true,
  };
}

// Compact map + quote payload for the front-end (client-side instant quoting).
// O5: data is scoped to the ACTIVE origin — rates/routes for other origins are
// filtered out so "rate follows origin" holds. A new (empty-shell) origin yields
// no rates yet. activeOriginId defaults to the first origin (Manzanillo seed).
function buildInlandMapData(moduleData, lang = "zh", activeOriginId = null) {
  const origins = moduleData.origins || [];
  const origin =
    origins.find((o) => o.id === activeOriginId) || origins[0] || null;
  const originId = origin ? origin.id : null;
  const entriesByDest = new Map();
  for (const entry of moduleData.rateEntries || []) {
    if (!entry.enabled) {
      continue;
    }
    if (originId && entry.originId && entry.originId !== originId) {
      continue;
    }
    if (!entriesByDest.has(entry.destinationId)) {
      entriesByDest.set(entry.destinationId, []);
    }
    entriesByDest.get(entry.destinationId).push(entry);
  }

  const pickMax = (entries, key) => {
    let best = null;
    for (const entry of entries) {
      const value = entry[key];
      if (value === null || value === undefined) {
        continue;
      }
      if (!best || Number(value) > Number(best[key])) {
        best = entry;
      }
    }
    return best;
  };

  // Highest burreo[service] across a destination's entries (null when none).
  const pickMaxBurreo = (entries, service) => {
    let best = null;
    for (const entry of entries) {
      const value = entry.burreo && entry.burreo[service];
      if (value === null || value === undefined) {
        continue;
      }
      if (best === null || Number(value) > best) {
        best = Number(value);
      }
    }
    return best;
  };

  // S2: highest price per vehicle tier across a destination's entries
  // ({ rate, provider } or null). sencillo/full read legacy fields; the rest read
  // vehiclePrices — all via getVehiclePrice.
  const pickMaxByVehicle = (entries) => {
    const out = {};
    for (const type of VEHICLE_TYPE_KEYS) {
      let best = null;
      for (const entry of entries) {
        const value = getVehiclePrice(entry, type);
        if (value === null || value === undefined) {
          continue;
        }
        if (best === null || Number(value) > Number(best.rate)) {
          best = { rate: Number(value), provider: entry.proveedor };
        }
      }
      out[type] = best;
    }
    return out;
  };

  const destinations = (moduleData.destinations || []).map((dest) => {
    const entries = entriesByDest.get(dest.id) || [];
    const maxSencillo = pickMax(entries, "sencillo");
    const maxFull = pickMax(entries, "full");
    return {
      id: dest.id,
      name: localizedInlandName(dest, lang),
      state: dest.state,
      lat: dest.lat,
      lng: dest.lng,
      enabled: dest.enabled,
      needsReview: dest.needsReview,
      entryCount: entries.length,
      maxSencillo: maxSencillo ? Number(maxSencillo.sencillo) : null,
      maxSencilloProvider: maxSencillo ? maxSencillo.proveedor : null,
      maxFull: maxFull ? Number(maxFull.full) : null,
      maxFullProvider: maxFull ? maxFull.proveedor : null,
      maxBurreoSencillo: pickMaxBurreo(entries, "sencillo"),
      maxBurreoFull: pickMaxBurreo(entries, "full"),
      maxByVehicle: pickMaxByVehicle(entries),
      imageUrls: Array.isArray(dest.imageUrls) ? dest.imageUrls : [],
      precisePoints: (dest.precisePoints || []).map((point) => ({
        id: point.id,
        name: localizedInlandName(point, lang),
        lat: point.lat,
        lng: point.lng,
        flatPrice: point.flatPrice == null ? null : Number(point.flatPrice),
      })),
      entries: entries.map((entry) => ({
        proveedor: entry.proveedor,
        sencillo: entry.sencillo,
        full: entry.full,
        cliente: entry.cliente,
        commodity: entry.commodity,
      })),
    };
  });

  // S4/S5: surface EFFECTIVE values (manual override wins per-field) + source.
  // O5: only routes from the active origin.
  const routes = (moduleData.routeCache || [])
    .filter((rc) => !originId || !rc.originId || rc.originId === originId)
    .map((rc) => {
      const eff = effectiveRoute(rc);
      return {
        destinationId: rc.destinationId,
        targetType: rc.targetType,
        targetId: rc.targetId,
        encodedPolyline: rc.encodedPolyline,
        distanceKm: eff.distanceKm,
        durationMin: eff.durationMin,
        viaCities: eff.viaCities,
        stale: eff.stale,
        hasFerry: eff.hasFerry,
        source: eff.source,
      };
    });

  return {
    origin,
    origins: origins.map((o) => ({ id: o.id, name: o.name, lat: o.lat, lng: o.lng })),
    activeOriginId: originId,
    destinations,
    routes,
  };
}

function renderInlandWorkbench(req, res, payload) {
  const moduleMeta = getModulePresentation(payload.moduleKey, req.language);
  // O5: front-end can route from a chosen origin (?origin=). Defaults to the first.
  const origins = payload.moduleData.origins || [];
  const activeOriginId =
    (origins.find((o) => o.id === req.query.origin) || origins[0] || {}).id || null;
  res.render(
    "workbench-inland",
    baseView(req, {
      pageTitle: `${moduleMeta.title} | ${req.t("app.name")}`,
      currentArea: "sales",
      currentModuleKey: payload.moduleKey,
      selectedModule: moduleMeta,
      moduleData: payload.moduleData,
      formData: payload.formData,
      result: payload.result || null,
      inlandMapData: buildInlandMapData(payload.moduleData, req.language, activeOriginId),
      inlandOrigins: origins,
      activeOriginId,
      vehicleTypeKeys: VEHICLE_TYPE_KEYS,
      priceModeOptions: getLocalizedOptions(PRICE_MODE_OPTIONS, req.t),
      taxRatePresets: payload.moduleData.taxRatePresets || [],
      languageReturnTo: `/workbench/${payload.moduleKey}?restoreLast=1`,
    })
  );
}

function renderWorkbench(req, res, payload) {
  if (payload.moduleKey === "customs") {
    return renderCustomsWorkbench(req, res, payload);
  }
  if (payload.moduleKey === "inland") {
    return renderInlandWorkbench(req, res, payload);
  }
  return renderHandoverWorkbench(req, res, payload);
}

function renderAdminSettings(req, res, payload) {
  const moduleMeta = getModulePresentation(payload.moduleKey, req.language);
  res.render(
    "admin-settings",
    baseView(req, {
      pageTitle: `${req.t("admin.settingsTitle")} | ${moduleMeta.title}`,
      currentArea: "admin",
      currentModuleKey: payload.moduleKey,
      currentAdminSection: "settings",
      selectedModule: moduleMeta,
      moduleData: payload.moduleData,
      exchangeRates: payload.exchangeRates,
      languageReturnTo: req.originalUrl,
      priceModeOptions: getLocalizedOptions(PRICE_MODE_OPTIONS, req.t),
      currencyOptions: CURRENCY_OPTIONS,
      rateGroupNames: RATE_GROUP_NAMES,
    })
  );
}

function renderAdminRules(req, res, payload) {
  const moduleMeta = getModulePresentation(payload.moduleKey, req.language);
  const commonView = {
    pageTitle:
      payload.moduleKey === "customs"
        ? `${req.t("customs.adminTitle")} | ${moduleMeta.title}`
        : `${req.t("admin.shippingLineTitle")} | ${moduleMeta.title}`,
    currentArea: "admin",
    currentModuleKey: payload.moduleKey,
    currentAdminSection: "shipping-lines",
    selectedModule: moduleMeta,
    moduleData: payload.moduleData,
    languageReturnTo: req.originalUrl,
    currencyOptions: CURRENCY_OPTIONS,
  };

  if (payload.moduleKey === "customs") {
    return res.render(
      "admin-customs",
      baseView(req, {
        ...commonView,
        businessModuleRules: payload.moduleData,
      })
    );
  }

  if (payload.moduleKey === "inland") {
    return res.render(
      "admin-inland",
      baseView(req, {
        ...commonView,
        inlandData: payload.moduleData,
      })
    );
  }

  return res.render(
    "admin-module",
    baseView(req, {
      ...commonView,
      shippingLines: payload.moduleData.shippingLines || [],
      selectedLine: payload.selectedLine || null,
      demurrageCutoffOptions: getLocalizedOptions(DEMURRAGE_CUTOFF_OPTIONS, req.t),
    })
  );
}

// Header values are controlled choices. Cargo types use the enabled admin
// configuration; the other fields continue to use their fixed option sets.
// Unknown/disabled submissions become empty rather than operator free text.
function pickFromOptions(value, options, fallback = "") {
  const normalized = String(value ?? "").trim().toUpperCase();
  return options.includes(normalized) ? normalized : fallback;
}

function parseQuoteHeader(body = {}, cargoTypes = normalizeQuoteCargoTypes()) {
  const code = pickFromOptions(body.cargoType, cargoTypes.filter((entry) => entry.enabled).map((entry) => entry.code), "");
  const cargoType = cargoTypes.find((entry) => entry.enabled && entry.code === code);
  return {
    operation: body.operation === "EXPORT" ? "EXPORT" : "IMPORT",
    department: pickFromOptions(
      body.department,
      QUOTE_DEPARTMENT_OPTIONS,
      DEFAULT_QUOTE_HEADER.department
    ),
    transportMode: pickFromOptions(
      body.transportMode,
      QUOTE_TRANSPORT_MODE_OPTIONS,
      ""
    ),
    incoterm: pickFromOptions(body.incoterm, QUOTE_INCOTERM_OPTIONS, ""),
    pol: body.pol ?? DEFAULT_QUOTE_HEADER.pol,
    pod: body.pod ?? DEFAULT_QUOTE_HEADER.pod,
    commodity: body.commodity || "",
    cargoType: code,
    quoteType: normalizeQuoteType(body.quoteType),
    showTotals: body.showTotals === "1" || body.showTotals === "on",
    notesSelectionExplicit: body.quoteFormPresent === "1",
    outputAudience: body.outputAudience === "internal" ? "internal" : "customer",
    taxTreatment: ["included", "excluded", "mexico_included"].includes(body.taxTreatment) ? body.taxTreatment : "unspecified",
    includeStamp: body.includeStamp === "1" || body.includeStamp === "on",
    customerCode: typeof body.customerCode === "string" ? body.customerCode.trim() : "",
    salesCode: typeof body.salesCode === "string" ? body.salesCode.trim() : "",
    revision: body.revision === undefined || body.revision === "" ? 1 : Number(body.revision),
    quoteEditorId: typeof body.quoteEditorId === "string" && /^[-A-Za-z0-9]{1,80}$/.test(body.quoteEditorId) ? body.quoteEditorId : randomUUID(),
    ...(cargoType ? { cargoTypeLabel: cargoType.label } : {}),
    importerQualification: ["own", "trading_company"].includes(body.importerQualification) ? body.importerQualification : "",
    specialImportQualification: ["yes", "no", "unknown"].includes(body.specialImportQualification) ? body.specialImportQualification : "",
    nomCertification: ["yes", "no", "unknown"].includes(body.nomCertification) ? body.nomCertification : "",
    ministryRegistration: ["yes", "no", "unknown"].includes(body.ministryRegistration) ? body.ministryRegistration : "",
    delivery: body.delivery || "",
    // Q7.2: ordered, addable/removable custom general-data rows (label/value).
    extraFields: parseQuoteExtraFields(body),
  };
}

// Q7.2: parse the dynamic general-data rows; drop blank-labelled rows.
function parseQuoteExtraFields(body = {}) {
  const labels = ensureArray(body.gd_label);
  const values = ensureArray(body.gd_value);
  return labels
    .map((label, index) => ({
      label: String(label || "").trim(),
      value: String(values[index] ?? "").trim(),
    }))
    .filter((row) => row.label);
}

function parsePricingErrors(value) {
  if (value === "" || value === undefined || value === null) return [];
  if (typeof value !== "string" || value.length > 8192) return ["pricingErrors:invalid_errors"];
  try {
    const errors = JSON.parse(value);
    if (!Array.isArray(errors) || errors.length > 30 || errors.some((error) => typeof error !== "string" || error.length > 120)) return ["pricingErrors:invalid_errors"];
    return [...new Set(errors)];
  } catch (_) { return ["pricingErrors:invalid_errors"]; }
}

function parseQuoteLineItems(body = {}) {
  const ids = ensureArray(body.li_id);
  const cell = (name, index) => ensureArray(body[name])[index] ?? "";
  return ids.map((id, index) => {
    if (String(id).startsWith("cargo-calculated-") || cell("li_source", index) === "cargo_pricing") return null;
    const calcModule = cell("li_calcModule", index);
    const calcField = cell("li_calcField", index);
    return {
      id: id || `li-${index + 1}`,
      // Q7.3: section splits MEXICO LOCAL vs NO MEXICO (origin/China side) charges.
      section: cell("li_section", index) === "foreign" ? "foreign" : "mexico",
      chargeKind: cell("li_chargeKind", index) === "contingent" ? "contingent" : "fixed",
      included: cell("li_included", index) !== "0",
      unitPriceMax: cell("li_unitPriceMax", index) === "" ? null : Number(cell("li_unitPriceMax", index)),
      appliesTo: cell("li_appliesTo", index) ? String(cell("li_appliesTo", index)).split(",").filter((code) => ["FCL", "LCL", "BBK", "AIR"].includes(code)) : ["FCL", "LCL", "BBK", "AIR"],
      category: cell("li_category", index),
      code: cell("li_code", index),
      conceptEn: cell("li_conceptEn", index),
      conceptZh: cell("li_conceptZh", index),
      conceptEs: cell("li_conceptEs", index),
      unit: cell("li_unit", index),
      // Q7.3: unit of measure (柜/提单/次/个/车型/天); `unit` stays the numeric qty.
      unitOfMeasure: cell("li_uom", index),
      unitPrice: cell("li_unitPrice", index),
      priceType: cell("li_priceType", index) || "amount",
      percentageRate: cell("li_percentageRate", index),
      cargoValue: cell("li_cargoValue", index),
      pricingErrors: parsePricingErrors(cell("li_pricingErrors", index)),
      currency: QUOTE_CURRENCIES.includes(cell("li_currency", index)) ? cell("li_currency", index) : "",
      remark: cell("li_remark", index),
      isAtCost: String(cell("li_atCost", index)) === "1",
      source: ["calc", "manual", "atcost"].includes(cell("li_source", index)) ? cell("li_source", index) : "manual",
      calcRef: calcModule && calcField ? { module: calcModule, field: calcField } : null,
    };
  }).filter(Boolean);
}

function parseQuotePullInputs(body = {}) {
  return {
    shippingLineId: body.pull_shippingLineId || "",
    portId: body.pull_portId || "",
    terminalId: body.pull_terminalId || "",
    destinationId: body.pull_destinationId || "",
    containerTypeKey: body.pull_containerTypeKey || "",
    quantity: parseWholeNumber(body.pull_quantity, 1) || 1,
    demurrageDays: parseWholeNumber(body.pull_demurrageDays, 0),
    storageDays: parseWholeNumber(body.pull_storageDays, 0),
  };
}

function buildQuoteSelectorData(shippingData) {
  const handover = getModuleData(shippingData, "handover");
  const customs = getModuleData(shippingData, "customs");
  const inland = getModuleData(shippingData, "inland");
  return {
    shippingLines: (handover.shippingLines || []).map((line) => ({
      id: line.id,
      name: line.name,
    })),
    containerTypes: (handover.containerTypes || []).map((type) => ({
      key: type.key,
      label: type.label,
    })),
    ports: (customs.ports || []).map((port) => ({
      id: port.id,
      name: port.name,
      terminals: (port.terminals || []).map((terminal) => ({
        id: terminal.id,
        name: terminal.name,
      })),
    })),
    destinations: (inland.destinations || [])
      .filter((dest) => dest.enabled)
      .map((dest) => ({ id: dest.id, name: dest.name, state: dest.state })),
  };
}

function quoteRateCardDefaults(quoteModule) {
  const configured = normalizeRateCardsByType(quoteModule.settings?.rateCardDefaults);
  const result = { ...configured };
  for (const type of QUOTE_CARGO_TYPE_OPTIONS) {
    if (!Object.prototype.hasOwnProperty.call(result, type)) {
      result[type] = createDefaultRateCard(type, quoteModule.settings?.feeTemplates || []);
    }
  }
  return result;
}

function assembleQuoteView(quoteModule, formData, shippingData) {
  const quoteSettings = quoteModule.settings || {};
  const quoteType = normalizeQuoteType(formData.header.quoteType);
  const isRateCard = quoteType === "long_term";
  const cardMap = normalizeRateCardsByType(formData.rateCardsByType || formData.header.rateCardsByType);
  const rateCard = isRateCard ? buildRateCardView(cardMap[formData.header.cargoType] || createDefaultRateCard(formData.header.cargoType, []), formData.quoteMode) : null;
  if (rateCard) {
    rateCard.errors = [...new Set([...(rateCard.errors || []), ...(cardMap._validationErrors || [])])];
    if (!QUOTE_CARGO_TYPE_OPTIONS.includes(formData.header.cargoType)) rateCard.errors.push("cargo_type_required");
  }
  const cargo = isRateCard ? { attempted: false, valid: true, rows: [], errors: [] }
    : cargoCalculation(formData.header.cargoType, formData.cargoPricing || formData.header.cargoPricing);
  const cargoChargeRows = buildCargoChargeRows(formData.header.cargoType, cargo);
  const activeRows = isRateCard ? [] : activeQuoteRows(formData.lineItems, formData.quoteMode, formData.header.cargoType,
    historicalQuoteCargoType(quoteModule, formData.draftId));
  const totals = computeQuoteTotals([...activeRows, ...cargoChargeRows], {
    exchangeRates: shippingData.exchangeRates,
    showIndicativeConversion: quoteSettings.showIndicativeConversion === true,
    indicativeCurrency: quoteSettings.indicativeCurrency,
    // Quote amounts are the entered selling prices. Do not infer taxes or
    // convert and add VAT again to an already tax-inclusive quotation.
    dualCurrency: false,
  });
  const route = resolveQuoteRoute(
    getModuleData(shippingData, "inland"),
    formData.pullInputs?.destinationId
  );
  return {
    number: formData.number,
    date: formData.date,
    header: formData.header,
    quoteMode: formData.quoteMode,
    quoteType,
    rateCard,
    showTotals: !isRateCard && formData.header.showTotals === true,
    outputAudience: formData.header.outputAudience === "internal" ? "internal" : "customer",
    taxTreatment: formData.header.taxTreatment || "unspecified",
    includeStamp: formData.header.includeStamp === true,
    pendingPercentage: totals.rows.some((row) => row.included !== false && row.chargeKind !== "contingent" && row.priceType === "percentage" && row.pricingStatus === "pending"),
    // Recompute currency errors on each preview/export. They are not stored
    // with parse failures and disappear immediately after choosing a currency.
    pricingErrors: [
      ...totals.rows.filter((row) => row.included !== false).flatMap((row) => (row.pricingErrors || []).map((error) => `${row.id}:${error}`)),
      ...totals.rows.filter(requiresQuoteCurrency).map((row) => `${row.id}:currency:required`),
    ],
    namingErrors: validateQuoteNaming(formData.header),
    rows: totals.rows,
    editableRows: computeQuoteTotals(formData.lineItems).rows.map((row, index) => ({
      ...row,
      // Preserve rejected raw text for correction; calculated labels/errors
      // remain authoritative. Stored normalized errors roundtrip separately.
      percentageRate: formData.lineItems[index]?.percentageRate ?? row.percentageRate,
      cargoValue: formData.lineItems[index]?.cargoValue ?? row.cargoValue,
    })),
    cargoCalculation: cargo,
    cargoChargeRows,
    chargeSections: ["fixed", "contingent"].map((chargeKind) => ({
      chargeKind,
      sections: groupRowsBySection(totals.rows.filter((row) => (row.chargeKind === "contingent" ? "contingent" : "fixed") === chargeKind && (chargeKind === "contingent" || row.included !== false))),
    })),
    groups: groupRowsForRender(totals.rows),
    sections: groupRowsBySection(totals.rows),
    subtotals: totals.subtotals,
    indicative: totals.indicative,
    dualTotals: totals.dualTotals,
    route,
    notes: filterTaxNotes(selectQuoteNotes(quoteNotesForHeader(quoteModule.notes, formData.header), formData.noteIds), formData.header.taxTreatment),
    language: formData.language || "",
  };
}

// Q11: resolve the ordered subset of remarks to print. When no selection is
// recorded, print the whole library (back-compat with quotes/drafts pre-Q11).
function selectQuoteNotes(library = [], selectedIds) {
  if (!Array.isArray(selectedIds)) {
    return library;
  }
  const byId = new Map(library.map((n) => [n.id, n]));
  const picked = selectedIds.map((id) => byId.get(id)).filter(Boolean);
  return picked;
}

function buildQuoteFormData(quoteModule, body = {}, options = {}) {
  const hasPostedRows = body.quoteFormPresent === "1" || ensureArray(body.li_id).length > 0;
  // Quote mode (round11): posted value wins; a fresh quote falls back to the
  // admin default preset, then mexico_only (legacy behavior / back-compat).
  const quoteMode = normalizeQuoteMode(
    body.quoteMode || quoteModule.settings?.headerDefaults?.quoteMode || "mexico_only"
  );
  // Fresh quote -> seed rows for the mode. Posted quote -> keep the operator's
  // rows but reconcile against the (possibly just-changed) mode: mexico_only
  // drops foreign rows; ocean_mexico injects the foreign block when missing.
  const lineItems = hasPostedRows
    ? body.quoteFormPresent === "1" ? parseQuoteLineItems(body)
      : reconcileLineItemsForMode(parseQuoteLineItems(body), quoteMode, quoteModule.settings?.feeTemplates, true)
    : buildInitialLineItems(quoteMode, quoteModule.settings?.feeTemplates);
  const number =
    (body.quotationNumber || "").trim() || generateQuoteNumber(quoteModule.settings).number;
  const today = new Date().toISOString().slice(0, 10);
  // Q11: ordered subset of remark-library ids to print. A fresh quote (nothing
  // posted) defaults to ALL remarks selected.
  const libraryIds = (quoteModule.notes || []).map((n) => n.id);
  const postedNoteIds = ensureArray(body.note_sel).map(String);
  const language = pickFromOptions(body.quoteLang, ["EN", "ZH", "ES"], "");
  const cargoTypes = normalizeQuoteCargoTypes(quoteModule.settings?.cargoTypes);
  const existingDraft = (quoteModule.drafts || []).find((entry) => entry.id === body.draftId);
  const historicalCode = existingDraft?.header?.cargoType;
  if (historicalCode) {
    const existingChoice = cargoTypes.find((entry) => entry.code === historicalCode);
    if (existingChoice) {
      existingChoice.enabled = true;
      existingChoice.label = existingDraft.header.cargoTypeLabel || existingChoice.label;
    } else cargoTypes.push({ code: historicalCode, label: existingDraft.header.cargoTypeLabel || historicalCode, enabled: true });
  }
  const header = parseQuoteHeader(body, cargoTypes);
  if (existingDraft?.header?.legacyInsuranceNoteId) header.legacyInsuranceNoteId = existingDraft.header.legacyInsuranceNoteId;
  if (!hasPostedRows && !existingDraft) {
    if (body.taxTreatment === undefined) header.taxTreatment = "mexico_included";
    if (body.includeStamp === undefined) header.includeStamp = true;
  }
  if (existingDraft && body.quoteEditorId === undefined && existingDraft.header.quoteEditorId) header.quoteEditorId = existingDraft.header.quoteEditorId;
  // S5: pre-fill a fresh quote's header from the admin default preset.
  if (!hasPostedRows) {
    const hd = quoteModule.settings?.headerDefaults || {};
    if (body.quoteType === undefined) header.quoteType = normalizeQuoteType(hd.quoteType);
    if (hd.department) header.department = hd.department;
    if (hd.transportMode) header.transportMode = hd.transportMode;
    if (hd.incoterm) header.incoterm = hd.incoterm;
    if (body.cargoType === undefined && hd.cargoType) {
      const defaultCargo = cargoTypes.find((entry) => entry.enabled && entry.code === hd.cargoType);
      if (defaultCargo) {
        header.cargoType = defaultCargo.code;
        header.cargoTypeLabel = defaultCargo.label;
      }
    }
  }
  const pricingRules = normalizeCargoPricingRules(quoteModule.settings?.cargoPricingRules);
  const cargoPricingByType = parseCargoPricingByType(body, header.cargoType);
  const legacyType = historicalQuoteCargoType(quoteModule, body.draftId);
  const legacyPricing = legacyType && legacyType === header.cargoType &&
    !Object.keys(body).some((name) => name.startsWith("cargo_")) ? existingDraft?.header?.cargoPricing : null;
  const cargoPricing = cargoPricingByType[header.cargoType] || legacyPricing || parseCargoPricing(body, header.cargoType);
  if (!hasPostedRows) {
    const rule = pricingRules[header.cargoType];
    if (rule) Object.assign(cargoPricing, rule);
    if (body.cargo_currency === undefined) cargoPricing.currency = quoteModule.settings?.defaultCurrencyByCategory?.TRANSPORTATION || "MXN";
  }
  if (QUOTE_CARGO_TYPE_OPTIONS.includes(header.cargoType)) cargoPricingByType[header.cargoType] = cargoPricing;
  header.cargoPricing = cargoPricing;
  header.cargoPricingByType = cargoPricingByType;
  const rateCardsByType = body.rateCardsByType === undefined
    ? normalizeRateCardsByType(existingDraft?.header?.rateCardsByType)
    : parseRateCardsByType(body.rateCardsByType);
  if (header.quoteType === "long_term" && QUOTE_CARGO_TYPE_OPTIONS.includes(header.cargoType) && !Object.prototype.hasOwnProperty.call(rateCardsByType, header.cargoType)) {
    rateCardsByType[header.cargoType] = structuredClone(quoteRateCardDefaults(quoteModule)[header.cargoType]);
  }
  header.rateCardsByType = rateCardsByType;
  return {
    draftId: typeof body.draftId === "string" ? body.draftId.slice(0, 100) : "",
    number,
    date: (body.date || "").trim() || options.date || today,
    header,
    cargoPricing,
    cargoPricingByType,
    quoteType: header.quoteType,
    rateCardsByType,
    showTotals: header.showTotals,
    outputAudience: header.outputAudience,
    taxTreatment: header.taxTreatment,
    includeStamp: header.includeStamp,
    customerCode: header.customerCode,
    salesCode: header.salesCode,
    revision: header.revision,
    quoteMode,
    lineItems,
    noteIds: hasPostedRows ? postedNoteIds : libraryIds,
    language, // Q7: "" = bilingual EN+中 (legacy); EN/ZH/ES = single language
    pullInputs: parseQuotePullInputs(body),
  };
}

function renderQuoteWorkbench(req, res, payload) {
  const moduleMeta = getModulePresentation(payload.moduleKey, req.language);
  const cargoChoices = normalizeQuoteCargoTypes(payload.quoteModule.settings?.cargoTypes).filter((entry) => entry.enabled);
  const savedDraft = (payload.quoteModule.drafts || []).find((entry) => entry.id === payload.formData.draftId);
  const savedCode = savedDraft?.header?.cargoType;
  if (savedCode && !cargoChoices.some((entry) => entry.code === savedCode)) {
    cargoChoices.push({ code: savedCode, label: savedDraft.header.cargoTypeLabel || savedCode, enabled: false, historical: true });
  }
  res.render(
    "workbench-quote",
    baseView(req, {
      pageTitle: `${moduleMeta.title} | ${req.t("app.name")}`,
      currentArea: "sales",
      currentModuleKey: payload.moduleKey,
      selectedModule: moduleMeta,
      quoteSettings: payload.quoteModule.settings,
      pricingRules: normalizeCargoPricingRules(payload.quoteModule.settings?.cargoPricingRules),
      rateCardDefaults: quoteRateCardDefaults(payload.quoteModule),
      historicalCargoType: historicalQuoteCargoType(payload.quoteModule, payload.formData.draftId),
      drafts: (payload.quoteModule.drafts || []).map(({ id, number, date }) => ({ id, number, date })).reverse(),
      feeCurrencyDefaults: payload.quoteModule.settings?.defaultCurrencyByCategory || {},
      quoteTemplates: payload.quoteModule.settings?.feeTemplates || [],
      quoteView: payload.quoteView,
      formData: payload.formData,
      quoteNotes: quoteNotesForHeader(payload.quoteModule.notes, payload.formData.header),
      selectorData: payload.selectorData,
      feeCodes: payload.feeCodes,
      currencyOptions: QUOTE_CURRENCIES.map((code) => ({ code, label: code })),
      headerOptions: {
        department: QUOTE_DEPARTMENT_OPTIONS,
        transportMode: QUOTE_TRANSPORT_MODE_OPTIONS,
        incoterm: QUOTE_INCOTERM_OPTIONS,
        cargoType: cargoChoices,
      },
      categoryOptions: QUOTE_GROUP_ORDER,
      quoteModes: QUOTE_MODES,
      uomOptions: QUOTE_UOM_OPTIONS,
      languageReturnTo: `/workbench/${payload.moduleKey}`,
    })
  );
}

module.exports = {
  redirectWithFlash,
  getModuleData,
  loadShippingData,
  buildModuleLinks,
  getSafeReturnTo,
  baseView,
  getSelectedLine,
  buildDefaultHandoverFormData,
  resolveCustomsSelections,
  buildDefaultCustomsFormData,
  buildCustomsFormData,
  rememberCalculatorState,
  rememberLinkedWorkflow,
  buildBusinessNatureOptions,
  buildTaxOverrideOptions,
  buildHandoverTaxControls,
  buildCustomsTaxControls,
  buildHandoverDependencyData,
  buildCustomsDependencyData,
  renderHandoverWorkbench,
  renderCustomsWorkbench,
  buildDefaultInlandFormData,
  buildInlandFormData,
  buildInlandMapData,
  renderInlandWorkbench,
  renderWorkbench,
  renderAdminSettings,
  renderAdminRules,
  pickFromOptions,
  parseQuoteHeader,
  parseQuoteExtraFields,
  parseQuoteLineItems,
  parseQuotePullInputs,
  buildQuoteSelectorData,
  assembleQuoteView,
  selectQuoteNotes,
  buildQuoteFormData,
  renderQuoteWorkbench,
};
