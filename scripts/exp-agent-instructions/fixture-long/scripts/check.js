// build check: every module imports and exports resolve
import * as lib from "../src/index.js";
const missing = Object.entries(lib).filter(([, v]) => typeof v !== "function");
if (missing.length) { console.error("bad exports", missing); process.exit(1); }
console.log("build ok:", Object.keys(lib).length, "exports");
