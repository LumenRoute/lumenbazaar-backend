import { resolveStatementTimeoutMs, serviceName } from "@lumenbazaar/shared";

import { createWorkerApp } from "./worker.js";

const worker = createWorkerApp();
const timeouts = {
  worker: resolveStatementTimeoutMs(worker.config.database.statementTimeoutMs, "worker"),
  maintenance: resolveStatementTimeoutMs(worker.config.database.statementTimeoutMs, "maintenance")
};

await worker.start();

console.log(
  JSON.stringify({
    event: "worker.ready",
    service: serviceName,
    databaseStatementTimeoutMs: timeouts
  })
);
