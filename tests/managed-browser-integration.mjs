import assert from "node:assert/strict";
import fs from "node:fs";

const app = fs.readFileSync("backend/app/static/app.js", "utf8");
const dashboard = fs.readFileSync("backend/app/static/dashboard.js", "utf8");
const html = fs.readFileSync("backend/app/static/index.html", "utf8");
assert.match(app, /crypto\.subtle\.encrypt/);
assert.match(app, /\/api\/orders\/create/);
assert.match(app, /\/run/);
assert.match(app, /encrypted_identity/);
assert.match(app, /encrypted_payment/);
assert.match(dashboard, /WebSocket/);
assert.match(dashboard, /\/decision/);
assert.match(dashboard, /data-action/);
assert.match(fs.readFileSync("backend/app/static/dashboard.html", "utf8"), /data-action="pause"/);
assert.match(fs.readFileSync("backend/app/static/dashboard.html", "utf8"), /data-action="resume"/);
assert.match(fs.readFileSync("backend/app/static/dashboard.html", "utf8"), /data-action="stop"/);
assert.match(html, /synthetic_authorized/);
console.log("managed-browser integration contract: 1 passed");
