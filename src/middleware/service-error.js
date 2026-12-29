// Last error handler. When a route throws (the database is unreachable, paused or
// over its plan limit, or there is an unexpected bug) the user gets a short page
// that says to contact the administrator, instead of Express's raw error output.
// The details go to the server log only. Rendering this page never needs the
// database.
//
// Public API: { serviceErrorHandler }.

const { buildTranslator, normalizeLanguage } = require("../lib/i18n");
const { baseView } = require("../lib/views");

function getErrorStatus(error) {
  const status = Number(error?.status || error?.statusCode);
  return status >= 400 && status <= 599 ? status : 500;
}

function serviceErrorHandler(error, req, res, next) {
  console.error(`[REQUEST-ERROR] ${req.method} ${req.path}`, error);
  if (res.headersSent) {
    return next(error);
  }

  // An error raised while the form body is being read (e.g. an oversized form)
  // arrives before the session and language middleware have run.
  req.session = req.session || {};
  req.language = req.language || normalizeLanguage(req.query?.lang);
  req.t = req.t || buildTranslator(req.language);

  res.status(getErrorStatus(error)).set("Cache-Control", "no-store");
  return res.render(
    "service-error",
    baseView(req, {
      pageTitle: req.t("system.serviceErrorTitle"),
      // A failed POST has no page of its own to come back to.
      languageReturnTo: req.method === "GET" ? req.originalUrl : "/",
      statusCode: res.statusCode,
    }),
    (renderError, html) => {
      if (renderError) {
        console.error("[REQUEST-ERROR] error page failed to render", renderError);
        return res
          .type("text")
          .send(
            `${req.t("system.serviceErrorTitle")}\n${req.t("system.serviceErrorDescription")}`
          );
      }
      return res.send(html);
    }
  );
}

module.exports = { serviceErrorHandler };
