// CJS-compatible entry: Passenger loads this (registry startup file app.js), which dynamic-imports the ESM app.
import('./main.mjs').catch((e) => { console.error(e); process.exit(1); });
