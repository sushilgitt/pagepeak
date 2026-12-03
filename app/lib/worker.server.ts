/**
 * Registers every job handler, then starts the worker. Imported once from
 * entry.server.tsx. Each feature module calls registerJob() when loaded, so
 * a new job type is one import line here.
 */
import "./audit/audit.server";
import "./meta.server";
import "./alt.server";
import "./auto.server";
import "./images.server";
import "./speed.server";
import { startWorker } from "./jobs.server";

startWorker();
