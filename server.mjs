/**
 * Production server: what react-router-serve does, plus `trust proxy`.
 *
 * In production PagePeak sits behind Caddy, which terminates HTTPS and talks
 * plain HTTP to this process. React Router rejects form submissions whose
 * browser Origin (https://…) doesn't match the request URL, so the server has
 * to know the original scheme and host from Caddy's X-Forwarded-* headers.
 * Only private-network peers (Caddy on the Docker network, or localhost) are
 * trusted; the app port is never published to the internet.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequestHandler } from "@react-router/express";
import compression from "compression";
import express from "express";
import morgan from "morgan";

const buildPath = path.resolve("build/server/index.js");
const build = await import(pathToFileURL(buildPath).href);
const clientDir = path.resolve("build/client");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", "loopback, uniquelocal");
app.use(compression());
app.use("/assets", express.static(path.join(clientDir, "assets"), { immutable: true, maxAge: "1y" }));
app.use(express.static(clientDir));
app.use(express.static("public", { maxAge: "1h" }));
app.use(morgan("tiny"));
app.all("*", createRequestHandler({ build, mode: process.env.NODE_ENV }));

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, process.env.HOST, () => console.log(`[pagepeak] listening on http://localhost:${port}`));
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close(console.error));
