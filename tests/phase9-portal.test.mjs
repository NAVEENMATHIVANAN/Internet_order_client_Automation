// Run with: node --experimental-vm-modules --test tests/phase9-portal.test.mjs
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { ensurePortalReady, isSupportedPortal } from "../extension/automation/portal.js";
import { startExecution, stopExecution, handleNavigationHandshake, recordExecutionEvent }
    from "../extension/automation/lifecycle.js";

const origin = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net";
const extension = new URL("../extension/", import.meta.url);
const read = file => readFileSync(new URL(file, extension), "utf8");
const content = read("content.js");
const manifest = JSON.parse(read("manifest.json"));

test("portal configuration and runner import graph agree", async () => {
    const script = manifest.content_scripts.find(entry => entry.js.includes("content.js"));
    assert.deepEqual(script.matches, [origin + "/allconnect", origin + "/allconnect/*"]);
    assert.equal(script.all_frames, false);
    assert.ok(manifest.permissions.includes("scripting"));
    assert.ok(manifest.host_permissions.includes(origin + "/*"));
    const resources = manifest.web_accessible_resources.find(entry => entry.resources.includes("automation/engine/*.js"));
    assert.deepEqual(resources.matches, [origin + "/*"]);
    assert.ok(isSupportedPortal(origin + "/allconnect/"));
    assert.ok(!isSupportedPortal(origin + "/allconnected"));
    assert.ok(!isSupportedPortal(origin.replace("0915", "0925") + "/allconnect/"));
    assert.equal(content.match(/ENGINE_VERSION = "([^"]+)"/)[1], manifest.version);
    assert.equal(read("automation/portal.js").match(/ENGINE_VERSION = "([^"]+)"/)[1], manifest.version);
    assert.equal(content.match(/PORTAL_PROTOCOL = (\d+)/)[1],
        read("automation/portal.js").match(/PORTAL_PROTOCOL = (\d+)/)[1]);
    assert.equal(manifest.background.type, "module");
    assert.ok(existsSync(new URL(manifest.background.service_worker, extension)));
    const runner = await import("../extension/automation/engine/runner.js");
    assert.equal(runner.ENGINE_VERSION, manifest.version);
    assert.equal(typeof runner.detectStage, "function");
});

test("real content listener: recovery, stale context, late replacement and Stop", async t => {
    const url = origin + "/allconnect/";
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    let stage = "idle", clicks = 0, injections = 0, context, nativeId, hidden;
    let session, injectionError, messageError, imports = 0;
    const listeners = new Set();
    const starts = [];
    const extensionURL = file => new URL(file, extension).href;
    const runtime = {
        id: "test-extension",
        getURL: extensionURL,
        onMessage: {
            addListener: listener => listeners.add(listener),
            hasListener: listener => listeners.has(listener)
        },
        async sendMessage(message) {
            const sender = { frameId: 0, tab: { id: 1 }, documentId: nativeId, url };
            const handler = message.type.endsWith("_NAVIGATION") ? handleNavigationHandshake : recordExecutionEvent;
            return { success: await handler(message, sender) };
        }
    };
    function newDocument() {
        hidden?.();
        listeners.clear();
        nativeId = crypto.randomUUID();
        context = vm.createContext({
            location: new URL(url),
            document: { readyState: "complete" },
            crypto, AbortController, setInterval, clearInterval,
            chrome: { runtime },
            window: {
                addEventListener: (name, listener) => { if (name === "pagehide") hidden = listener; },
                removeEventListener: (name, listener) => { if (name === "pagehide" && hidden === listener) hidden = null; }
            }
        });
    }
    function initialize() {
        vm.runInContext(content, context, {
            importModuleDynamically: specifier => {
                imports++;
                return import(specifier);
            }
        });
    }
    globalThis.getComputedStyle = () => ({ visibility: "visible" });
    globalThis.document = {
        querySelectorAll: () => [],
        querySelector(selector) {
            if (selector !== (stage === "idle" ? "#startCall" : "#forward")) return null;
            return {
                matches: () => false,
                getBoundingClientRect: () => ({ width: 10, height: 10 }),
                click() { clicks++; }
            };
        }
    };
    globalThis.chrome = {
        tabs: {
            get: async () => ({ url, status: "complete" }),
            async sendMessage(_, request, target) {
                if (messageError) throw new Error(messageError);
                if (!listeners.size || (target.documentId && target.documentId !== nativeId)) {
                    throw new Error("Could not establish connection. Receiving end does not exist.");
                }
                if (request.type === "START_EXECUTION") starts.push(structuredClone(request));
                return new Promise(resolve => {
                    [...listeners][0](request, { id: runtime.id }, resolve);
                });
            }
        },
        scripting: {
            async executeScript({ target, files }) {
                assert.deepEqual(target, { tabId: 1, frameIds: [0] });
                assert.deepEqual(files, ["content.js"]);
                injections++;
                if (injectionError) throw new Error(injectionError);
                initialize();
                return [{ frameId: 0, documentId: nativeId }];
            }
        },
        storage: {
            session: {
                get: async key => ({ [key]: session }),
                set: async entries => { session = Object.values(entries)[0]; }
            }
        }
    };
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
            order_id: "TEST", ready_for_automation: true, execution_mode: "CLIENT_SIDE",
            customer_data: { first_name: "Test", last_name: "Customer" },
            service_address: {
                zip_code: "12345", address_line_1: "1 Example Street", city: "Example", state: "NY",
                dwelling_type: "HOUSE", ownership: "OWN", moving_status: false
            },
            lead_id: "TEST-LEAD", customer_type: "NEW", provider: "ProviderXX",
            internet_speed_mbps: 300, pricing_term: "1_YEAR"
        })
    });

    newDocument();
    injectionError = "Cannot access contents of the page. Host permission required.";
    await assert.rejects(ensurePortalReady(1), /Chrome denied simulator script injection/);
    injectionError = null;
    const [first, parallel] = await Promise.all([ensurePortalReady(1), ensurePortalReady(1)]);
    assert.equal(first.documentId, parallel.documentId);
    assert.equal(injections, 2);
    initialize();
    assert.equal(listeners.size, 1);
    assert.equal((await ensurePortalReady(1)).documentId, first.documentId);
    assert.equal(imports, 0, "PING must not load the runner");
    messageError = "Extension context invalidated.";
    await assert.rejects(ensurePortalReady(1), /context is stale/);
    assert.equal(injections, 2);
    messageError = null;
    listeners.clear(); // A stale initialization marker remains in the isolated world.
    const repaired = await ensurePortalReady(1);
    assert.notEqual(repaired.documentId, first.documentId);
    assert.equal(listeners.size, 1);

    session = { sessionId: "test-session", orderId: "TEST", tabId: 1, documentId: repaired.documentId, status: "READY" };
    assert.equal((await startExecution(session.sessionId, "synthetic")).success, true);
    for (let i = 0; i < 100 && clicks === 0; i++) await wait(10);
    assert.equal(clicks, 1);
    const now = Date.now.bind(Date);
    t.mock.method(Date, "now", () => now() + 31000);
    newDocument();
    stage = "greetings";
    for (let i = 0; i < 100 && clicks < 2; i++) await wait(10);
    assert.equal(clicks, 2);
    assert.notEqual(session.documentId, repaired.documentId);
    assert.equal(starts.length, 2);
    assert.equal(starts[0].data.customer_type, "NEW");
    assert.equal(starts[0].data.internet_speed_mbps, 300);
    assert.equal(starts[1].resumeStage, "GREETINGS");
    assert.equal(starts[1].documentId, session.documentId);
    assert.deepEqual(starts[1].data, starts[0].data);
    assert.equal(injections, 4);
    assert.equal((await stopExecution(session.sessionId)).success, true);
    assert.equal(session.status, "STOPPED");
    assert.equal((await ensurePortalReady(1)).running, false);
});
