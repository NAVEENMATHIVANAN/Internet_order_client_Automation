import assert from "node:assert/strict";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export async function runExtensionLifecycle({ chromium, origin, pages, root, order, identity, card, compactPricing }) {
    const profile = await mkdtemp(join(tmpdir(), "order-extension-test-"));
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const extension = resolve("extension");
    const redemptions = [];
    let receiptNavigations = 0;
    const fixtureNavigations = [];
    // Route extension service-worker requests through an isolated fixture, never the real backend.
    const proxy = createServer(async (request, response) => {
        const json = (status, value) => response.writeHead(status, {
            "content-type": "application/json", "cache-control": "no-store"
        }).end(JSON.stringify(value));
        const deny = () => json(400, { detail: "Invalid fixture request" });
        try {
            const url = new URL(request.url);
            if (url.origin !== "http://127.0.0.1:8000") return deny();
            if (url.pathname === "/health") return json(200, { status: "healthy" });
            if (url.pathname === "/api/secure-data/public-key") {
                return response.writeHead(200, { "content-type": "text/plain" })
                    .end(publicKey.export({ type: "spki", format: "pem" }));
            }
            const endpoint = "/api/client-automation/orders/" + order.order_id;
            if (request.headers.authorization !== "Bearer fixture-token") return deny();
            if (url.pathname === endpoint && request.method === "GET") {
                return json(200, { ...order, customer_data: order.customer });
            }
            const purpose = url.pathname === endpoint + "/simulator-input/credit" ? "credit" :
                url.pathname === endpoint + "/simulator-input/payment" ? "payment" : null;
            if (!purpose || request.method !== "POST" || redemptions.includes(purpose)) return deny();
            let rawBody = "";
            for await (const chunk of request) rawBody += chunk;
            const body = JSON.parse(rawBody);
            if (body.synthetic_authorized !== true) return deny();
            const ciphertext = purpose === "credit" ? body.encrypted_identity :
                { ...body.encrypted_payment, encrypted_cvv: body.encrypted_cvv };
            const values = Object.fromEntries(Object.entries(ciphertext).map(([name, raw]) =>
                [name.replace(/^encrypted_/, ""), privateDecrypt({
                    key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256"
                }, Buffer.from(raw, "base64")).toString("utf8")]));
            assert.deepEqual(values, purpose === "credit" ? identity : card);
            redemptions.push(purpose);
            return json(200, values);
        } catch {
            return deny(); // Never include decrypted fixture data in a test error.
        }
    });
    proxy.on("connect", (_, socket) => socket.destroy());
    let context;
    try {
        await new Promise((ready, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", ready));
        context = await chromium.launchPersistentContext(profile, {
            channel: "chromium",
            executablePath: process.env.EXTENSION_CHROMIUM_PATH || undefined,
            args: [
                `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
                `--proxy-server=http://127.0.0.1:${proxy.address().port}`, "--proxy-bypass-list=<-loopback>"
            ]
        });
        await context.route(origin + "/**", async route => {
            const path = new URL(route.request().url()).pathname;
            if (path === "/allconnect/order-confirmation/") receiptNavigations++;
            const content = pages.get(path);
            if (content && route.request().isNavigationRequest()) fixtureNavigations.push(path);
            return content ? route.fulfill({ contentType: "text/html", body: content }) : route.abort();
        });
        const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
        await worker.evaluate(() => {
            chrome.runtime.onMessage.addListener((message, sender) => {
                if (message.type === "AUTHORIZE_NAVIGATION" && message.destination === "ORDER_CONFIRMATION") {
                    globalThis.fixtureSummarySenderUrlWasStale = sender.url !== sender.tab?.url;
                }
            });
        });
        const popupURL = new URL("popup.html", worker.url()).href;
        const portal = context.pages()[0] ?? await context.newPage();
        await portal.goto(origin + root);
        const openPopup = async () => {
            const popup = await context.newPage();
            await popup.goto(popupURL);
            await portal.bringToFront(); // Prepare must bind the actual active simulator tab.
            return popup;
        };
        let popup = await openPopup();
        const button = (name, tab = popup) => tab.getByRole("button", { name, exact: true });
        const token = () => popup.locator("#api-token").fill("fixture-token");
        const status = (value, tab = popup) => tab.locator("#session-status").getByText(value, { exact: true });
        await popup.locator("#order-id").fill(order.order_id);
        await token();
        await button("Check Backend Connection").click();
        await button("Retrieve Order").click();
        await popup.locator("#retrieved-order-id").getByText(order.order_id, { exact: false }).waitFor();
        await token();
        await button("Prepare Automation").click();
        await status("READY").waitFor();
        const sessionSnapshot = async () => (await worker.evaluate(() =>
            chrome.storage.session.get("client_automation_session"))).client_automation_session;
        const preparedDocument = (await sessionSnapshot()).documentId;
        await token();
        await popup.locator("#synthetic-mode").check();
        if (order.checkout.ez_enroll !== true) {
            for (const [name, value] of Object.entries(identity)) await popup.locator(`[name="${name}"]`).fill(value);
        }
        const optionalCard = popup.locator('[name="optional_card"]');
        if (await optionalCard.isVisible()) await optionalCard.check();
        const cardFields = popup.locator('[name="card_number"]');
        if (await cardFields.isVisible()) {
            for (const [name, value] of Object.entries(card)) {
                if (name !== "card_type") await popup.locator(`[name="${name}"]`).fill(value);
            }
            await popup.locator('[name="billing_same"]').check();
        }
        await button("Start Automation").click();
        await status("RUNNING").waitFor();
        assert.deepEqual(redemptions, []);
        for (const name of ["ssn", "dob", "card_number", "cvv"]) {
            assert.equal(await popup.locator(`[name="${name}"]`).inputValue() === "", true);
        }
        // Routine approvals are automatic; answer only genuine exception decisions.
        const deadline = Date.now() + 150000;
        let retried = false, approved = false;
        while (Date.now() < deadline) {
            const session = await sessionSnapshot();
            if (session.status === "COMPLETED") break;
            assert.equal(session.status, "RUNNING", JSON.stringify({ status: session.status, step: session.currentStep, error: session.error }));
            if (!retried && await button("Retry test payment").isVisible()) {
                await button("Retry test payment").click(); retried = true;
            }
            if (!approved && await button("Submit Order").isVisible()) {
                assert.equal(compactPricing, true, "Unexpected routine submission decision");
                await button("Submit Order").click(); approved = true;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        await status("COMPLETED").waitFor({ timeout: 1000 });
        assert.match(await popup.locator("#session-step").textContent(), /SIM-300001/);
        assert.deepEqual(redemptions, order.checkout.ez_enroll === true ? ["payment"] : ["credit", "payment"]);
        const session = await sessionSnapshot();
        if (compactPricing) {
            await portal.waitForURL("**/allconnect/order-confirmation/");
            assert.equal(receiptNavigations, 1);
        }
        const checkout = "/allconnect-frame/checkout/";
        const expected = order.checkout.ez_enroll === true
            ? ["qualification", "installation", "payment", "review"]
            : ["qualification", "credit", "approved", "payment", "review"];
        let previous = -1;
        for (const stage of expected) {
            const index = fixtureNavigations.indexOf(checkout + stage, previous + 1);
            assert.ok(index > previous, `Missing or out-of-order fixture stage: ${stage}; observed: ${JSON.stringify(fixtureNavigations)}`);
            previous = index;
        }
        assert.doesNotMatch(JSON.stringify(session), /encrypted_identity|encrypted_payment|encrypted_ssn|encrypted_cvv/);
        const stale = await worker.evaluate(() => globalThis.fixtureSummarySenderUrlWasStale);
        assert.equal(typeof stale, "boolean");
        console.log(`Unpacked MV3 extension passed: credit/card redemption and confirmation (stale sender URL: ${stale}).`);
    } finally {
        await context?.close();
        await new Promise(ready => proxy.close(ready));
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}
