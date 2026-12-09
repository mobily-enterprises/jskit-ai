// @jskit-ai/jskit-catalog/test-time-bounds: what a tool that reads an app's test-time-bounds.json needs. Each bound is
// a number of milliseconds or `{ "ms": ..., "reason": "..." }`: boundOf() gives its milliseconds, and readTestTimeBounds()
// the whole file over JSKIT's defaults, each bound resolved to its milliseconds.
export { boundOf, readTestTimeBounds } from "./testing/time-report.mjs";
