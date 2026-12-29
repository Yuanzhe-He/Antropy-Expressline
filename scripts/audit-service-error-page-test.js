// The "contact the administrator" page: what a user sees when the database is
// unreachable, never answers, refuses the query (paused / read-only / over its
// plan limit) or drops the connection. Uses fake local servers only: the env is
// pinned to 127.0.0.1 before the app loads, so a real DATABASE_URL is never read.

const assert = require("node:assert/strict");
const net = require("node:net");

process.env.STORAGE_DRIVER = "postgres";
process.env.STORAGE_MODE = "relational";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
process.env.DATABASE_CONNECT_TIMEOUT_MS = "300";
process.env.SKIP_FX_REFRESH = "1";

const { createApp } = require("../src/server");
const { closeDatabase } = require("../src/lib/db");

const ZH = "如果还是不行，请联系管理员";
const ES = "contacta al administrador";
const LEAKS = /ECONNREFUSED|timeout|read-only|node_modules|src\/|at async|127\.0\.0\.1/i;

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const message = (type, body = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};

// Just enough of the Postgres protocol: accept the login, refuse every query.
function refusingPostgres(sockets) {
  const ready = message("Z", Buffer.from("I"));
  const refusal = message(
    "E",
    Buffer.from("SERROR\0C25006\0Mcannot execute SELECT in a read-only transaction\0\0")
  );
  return net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let loggedIn = false;
    socket.on("data", (chunk) => {
      if (!loggedIn) {
        loggedIn = true;
        socket.write(Buffer.concat([message("R", Buffer.alloc(4)), ready]));
      } else if (["Q", "S", "P"].includes(String.fromCharCode(chunk[0]))) {
        socket.write(Buffer.concat([refusal, ready]));
      }
    });
  });
}

async function main() {
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.map(String).join(" "));

  const app = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => app.once("listening", resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  const open = async (path, options = {}) => {
    const response = await fetch(base + path, { redirect: "manual", ...options });
    return { status: response.status, headers: response.headers, html: await response.text() };
  };
  const post = (path, fields, headers = {}) =>
    open(path, { method: "POST", body: new URLSearchParams(fields), headers });
  const expectPage = (page, text, status = 500) => {
    assert.equal(page.status, status);
    assert.ok(page.html.includes(text), `page says: ${text}`);
    assert.ok(page.html.includes("data-service-error"));
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.doesNotMatch(page.html, LEAKS, "no technical detail reaches the user");
  };
  const useDatabase = async (port) => {
    await closeDatabase();
    process.env.DATABASE_URL = `postgres://test:test@127.0.0.1:${port}/test`;
  };

  const silent = net.createServer(() => {});
  const sockets = new Set();
  const refusing = refusingPostgres(sockets);

  try {
    // 1. Database unreachable: every kind of page, in both languages.
    expectPage(await open("/workbench/quote"), ZH);
    expectPage(await open("/workbench/quote?lang=es"), ES);
    expectPage(await open("/admin/handover/settings?lang=es"), ES);
    expectPage(await post("/workbench/quote", { quoteAction: "saveDraft" }), ZH);
    expectPage(
      await post("/workbench/handover", { lang: "es" }, { "X-Requested-With": "XMLHttpRequest" }),
      ES
    );
    assert.ok(
      logged.some((line) => line.includes("[REQUEST-ERROR] GET /workbench/quote")),
      "the cause is kept in the server log"
    );
    assert.equal((await open("/healthz")).status, 200, "health check does not need the database");

    // 2. A form the server refuses to read fails before session/language exist.
    expectPage(await post("/workbench/quote?lang=es", { x: "y".repeat(11 * 1024 * 1024) }), ES, 413);

    // 3. Database accepts the connection but never answers: no endless spinner.
    await useDatabase(await listen(silent));
    const started = Date.now();
    expectPage(await open("/workbench/quote"), ZH);
    assert.ok(Date.now() - started < 5000, "gives up after the connection limit");

    // 4. Database answers but refuses, then drops the idle connection: the app
    //    keeps running and still shows the page.
    await useDatabase(await listen(refusing));
    expectPage(await open("/workbench/quote"), ZH);
    assert.ok(sockets.size > 0);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(logged.some((line) => line.includes("[DB] idle connection dropped")));
    expectPage(await open("/workbench/quote?lang=es"), ES);
  } finally {
    console.error = originalError;
    for (const socket of sockets) socket.destroy();
    await closeDatabase().catch(() => {});
    silent.close();
    refusing.close();
    app.closeAllConnections();
    app.close();
  }
  console.log("audit-service-error-page-test-ok");
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
