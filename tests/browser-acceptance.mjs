// Opt-in: node tests/browser-acceptance.mjs [Playwright package path]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { createSecureInputVault, validateSecureInput } from "../extension/automation/secure-input.js";
import { createDecisionQueue } from "../extension/automation/decision-queue.js";
import { checkoutRequirements } from "../extension/automation/secure-form.js";
import { card, identity, syntheticOrder } from "./fixtures/synthetic-order.mjs";
import { runExtensionLifecycle } from "./extension-lifecycle.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.argv[2] ? resolve(process.argv[2]) : "playwright");
const origin = "https://lemon-forest-0915c3c1e.6.azurestaticapps.net";
const syntheticMode = process.argv.includes("--synthetic");
const nonEz = process.argv.includes("--non-ez");
const identityAlias = process.argv.includes("--identity-alias");
const noCard = process.argv.includes("--no-card");
const deposit = process.argv.includes("--deposit");
const declineCredit = process.argv.includes("--decline-credit");
const operatorReject = process.argv.includes("--operator-reject");
const fullExtension = process.argv.includes("--full-extension");
const compactPricing = process.argv.includes("--compact-pricing");
const changedSummary = process.argv.includes("--changed-summary");
const missingConfirmation = process.argv.includes("--missing-confirmation");
const missingPrice = process.argv.includes("--missing-price");
const root = "/allconnect";
const checkout = "/allconnect-frame/checkout/";
const form = [
    '<input id="firstName" required><input id="lastName" required><input id="ssZipCode" required>',
    '<input id="address1" required disabled><input id="city" required><input id="zipcode" required>',
    '<select id="stateList"><option>New York</option></select>',
    '<select id="serviceAddressTypeList"><option>Apartment</option></select>',
    '<select id="rentOwnList"><option>Rent</option></select><input id="rvCallID" required>',
    '<select id="customerMove"><option>No</option></select>',
    '<button id="basicInfoForward" disabled>Forward</button>'
].join("");
const radio = (name, label, value = label) => `<label><input type="radio" name="${name}" value="${value}">${label}</label>`;
const yesNo = name => radio(name, "Yes") + radio(name, "No");
const read = '<label><input type="checkbox">Read</label>';
const forward = '<input id="next" type="button" value="Forward">';
const install = '<div class="box itype"><label class="g-opt"><input type="radio">Standard Shipping</label></div>' +
    '<input class="cbtn" type="button" value="Confirm Installation &gt;">';
const reviewDetails = `<div>Provider: ProviderXX</div><div>Internet Plan: 300 Mbps 1-year pricing</div>
<div>Installation Method: Standard Shipping</div><div>Internet Plan Price: $50.00</div>
<div>Recurring Charge: $50.00</div><div>Monthly Total: $50.00</div>
<div>One-time Charge: $0.00</div><div>One-time Total: $0.00</div>`;
const compactDetails = `<div>Provider: ProviderXX</div>
<table><tr><td>300 Mbps (1-YEAR PRICING)</td><td>$45.00/mo</td></tr>
<tr><td>Monthly Total:</td><td>$45.00</td></tr><tr><td>Installation Total:</td><td>$0.00</td></tr>
<tr><td>Installation:</td><td>STANDARD_SHIPPING</td></tr></table>`;
const review = `<h2>ORDER REVIEW</h2>${compactPricing ? compactDetails +
    "<p>MANDATORY: Do you authorize ProviderXX to process this order?</p>" : reviewDetails}${read}
<button id="submit">Submit Order</button>`;
const summary = (compactPricing ? "<h2>ORDER SUMMARY</h2>" + compactDetails : reviewDetails)
    .replaceAll(changedSummary ? "$50.00" : "\0", "$60.00") +
    '<form id="checkoutForm"><input type="button" id="placeOrder" value="Place Order"></form>';
const receipt = missingConfirmation ? "<h2>Close Call</h2>" :
    "<h2>Thank you. Order successfully placed.</h2><p>Order ID: SIM-300001</p>";
const pages = new Map();
const html = (body, script = "") => `<!doctype html><meta charset="utf-8">${body}<script>${script}</script>`;
const render = (body, label, destination, control = "next") => html(body,
    `document.getElementById(${JSON.stringify(control)}).onclick = () => top.change(${JSON.stringify(label)}, ${JSON.stringify(destination)});`);

const portalShell = `
const main = document.querySelector("main");
const iframe = document.querySelector("iframe");
const clicks = window.clicks = [];
window.change = (label, dest) => {
    clicks.push(label);
    if (${fullExtension} && dest === "${checkout}credit") {
        location.assign("/allconnect/credit");
        return;
    }
    if (dest === "/allconnect/order-summary/") {
        if (${compactPricing}) { location.assign(dest); return; }
        history.pushState({}, "", dest);
        document.querySelector("iframe").remove();
        main.innerHTML = ${JSON.stringify(summary)};
        document.getElementById("placeOrder").onclick = () => {
            clicks.push("place");
            main.innerHTML = ${JSON.stringify(receipt)};
        };
        return;
    }
    const fresh = iframe.cloneNode();
    fresh.src = dest;
    fresh.hidden = false;
    const previous = document.querySelector("iframe");
    previous.replaceWith(fresh);
};
`;
pages.set(root, html(`<main>${form}</main><iframe hidden width="800" height="450"></iframe>`, portalShell + `
const byId = id => document.getElementById(id);
byId("ssZipCode").onblur = () => { byId("address1").disabled = false; };
main.oninput = () => {
    byId("basicInfoForward").disabled = ![...main.querySelectorAll("input[required]")].every(field => field.validity.valid);
};
byId("basicInfoForward").onclick = () => {
    clicks.push("basic");
    main.innerHTML = ${JSON.stringify(operatorReject ?
        '<div role="dialog">Address not matched. Did you mean <button id="addressFoundForward">350 5th Avenue</button></div>' :
        '<p class="green">Proceed to the next screen</p><button id="addressFoundForward">Forward</button>')};
    byId("addressFoundForward").onclick = () => {
        clicks.push("address");
        main.innerHTML = '<label><input type="radio" value="New">New</label><button id="forward" disabled>Forward</button>';
        main.querySelector("input").onchange = () => setTimeout(() => { byId("forward").disabled = false; }, 80);
        byId("forward").onclick = () => {
            main.innerHTML = "";
            window.change("customer type", "/intermediate/frame");
        };
    };
};`));
pages.set("/intermediate/frame", html('<iframe width="700" height="350"></iframe>',
    `setTimeout(() => { document.querySelector("iframe").src = "/tellcom/recommendations"; }, 150);`));
pages.set("/tellcom/recommendations", html('<table id="goldTable"><tr><th class="tableHead"></th></tr></table>', `
setTimeout(() => {
    const logo = document.createElement("img");
    logo.alt = "ProviderXX";
    logo.width = 60;
    logo.height = 40;
    logo.onclick = () => top.change("provider", "/embedded/catalogue");
    document.querySelector("th").append(logo);
}, 150);`));
pages.set("/embedded/catalogue", render('<dir class="syncbdlmain">300 Mbps 1-year pricing ' +
    (missingPrice ? "" : compactPricing ? "<div>$40</div><div>00</div><div>/mo</div>" : "$50.00 /mo ") +
    '<input class="ViewDetailsBtn" id="ProviderXX300" type="button" value="View Details"></dir>',
"plan", "/embedded/details", "ProviderXX300"));
pages.set("/embedded/details", render('<button id="addToOrderAndCheckout">Add to Order and Checkout</button>',
    "add", checkout + "addons", "addToOrderAndCheckout"));
pages.set(checkout + "addons", render(radio("video", "None") + radio("phone", "None") + forward,
    "addons", checkout + "equipment"));
pages.set(checkout + "equipment", render(radio("labels", "Customer requested") + read +
    radio("equipment", "Leased Gateway") + forward, "equipment", checkout + "qualification"));
pages.set(checkout + "qualification", render('<h2>Verify that you are speaking to the Account Holder</h2>' +
    yesNo("verified") + '<input aria-label="Contact phone"><input aria-label="Email Address">' +
    ["current", "ez", "autopay", "mailing", "shipping"].map(yesNo).join("") + read + (nonEz ? "" : read) + forward,
"qualification", checkout + (nonEz ? "credit" : "installation")));
if (fullExtension) {
    pages.set("/allconnect/credit", html(`<main></main><iframe src="${checkout}credit" width="800" height="450"></iframe>`, portalShell));
}
pages.set(checkout + "credit", html('<section><h2>CREDIT CHECK</h2><input aria-label="SSN" required>' +
    '<input placeholder="MM/DD/YYYY" required><button id="credit">Run Credit Check</button></section>' +
    (fullExtension || identityAlias ? '<div class="box itype"><h2>INSTALLATION</h2></div>' : ""), `
document.getElementById("credit").onclick = () => {
    if (document.querySelector('[aria-label="SSN"]').value.replace(/-/g, "") !== "${identity.ssn.replaceAll("-", "")}" ||
        document.querySelector('[placeholder="MM/DD/YYYY"]').value !== "${identity.dob}") throw Error("Invalid fixture identity");
    top.change("credit", "${checkout}${declineCredit ? "declined" : "approved"}");
};`));
pages.set(checkout + "declined", html('<p>Credit Check Status: DECLINED</p>'));
pages.set(checkout + "approved", html('<p>Credit Check Status: APPROVED</p><p>Processing Status: SUCCESS</p>' +
    '<p>LineItem Status: SUCCESS</p>' + install, `
document.querySelector(".cbtn").onclick = () => {
    top.clicks.push("installation");
    document.querySelector(".cbtn").remove();
    document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(forward)});
    document.getElementById("next").onclick = () => top.change("installation forward", "${checkout}${noCard ? "review" : "payment"}");
};`));
pages.set(checkout + "installation", html(install,
    `document.querySelector(".cbtn").onclick = () => top.change("installation", "${checkout}payment");`));
pages.set(checkout + "payment", html('<div class="box payinfo">Checking payment requirement</div>' + forward, `
document.getElementById("next").disabled = true;
setTimeout(() => {
    document.querySelector(".payinfo").textContent = "Credit Check Status: APPROVED - no pre-payment required. Pre-Payment: $0.00";
    document.getElementById("next").disabled = false;
}, 250);
document.getElementById("next").onclick = () => top.change("zero prepayment", "${checkout}review");`));
if (syntheticMode) {
    const details = '<label>Card Type<select><option></option><option>Visa</option></select></label>' +
        ["Card Number", "Card Holder Name", "CVV Code", "Expiration month", "Expiration year"]
            .map(label => `<input aria-label="${label}" required>`).join("");
    const disclosures = nonEz ? read : '<div class="box tinted">To confirm the card has sufficient funds' +
        '<label class="m-read"><input type="checkbox">Read</label></div>';
    pages.set(checkout + "payment", html(`${nonEz ? "" : disclosures}<div class="box payinfo"><h2>PAYMENT INFORMATION</h2>
        ${deposit ? '<p role="alert">Deposit required.</p>' : ""}
        ${nonEz ? disclosures : ""}${nonEz ? '<button id="add-card">Add a New Credit Card</button>' : radio("addcard", "Add a New Credit Card")}
        <div class="billing">${yesNo("billing")}</div><button id="edit">Edit Secure Fields</button>
        <div id="card"></div>${forward}</div>`, `
document.getElementById("edit").onclick = () => { document.getElementById("card").innerHTML = ${JSON.stringify(details)}; };
document.getElementById("next").onclick = () => {
    if (![...document.querySelectorAll("#card input, #card select")].every(el => el.value) ||
        !document.querySelector("#card select") || !document.querySelector('input[type="checkbox"]').checked ||
        !document.querySelector('input[name="billing"][value="Yes"]').checked) throw Error("Invalid fixture payment");
    ${nonEz ? 'top.change("test card", "' + checkout + 'review");' : `
    if (!top.clicks.includes("test card")) {
        top.clicks.push("test card");
        document.body.insertAdjacentHTML("beforeend", '<div role="alert">Temporary payment failure. <button id="retry">Retry</button></div>');
        document.getElementById("retry").onclick = () => top.change("payment retry", "${checkout}review");
    }`}
};`));
}
pages.set(checkout + "review", html(review, syntheticMode ?
    `document.getElementById("submit").onclick = () => top.change("submit", "/allconnect/order-summary/");` :
    `document.getElementById("submit").onclick = () => top.clicks.push("UNEXPECTED SUBMISSION");`));

const order = syntheticOrder(!nonEz);
if (fullExtension) {
    if (compactPricing) {
        pages.set("/allconnect/order-summary/", html(summary,
            `document.getElementById("placeOrder").onclick = () => location.assign("/allconnect/order-confirmation/");`));
        pages.set("/allconnect/order-confirmation/", html(receipt));
    }
    await runExtensionLifecycle({ chromium, origin, pages, root, order, identity, card, compactPricing });
} else {
await runPageFixture();
}

async function runPageFixture() {
const browser = await chromium.launch(process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {});
const keys = syntheticMode ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : null;
const decisionQueue = createDecisionQueue();
let vault, popup, secureStages = [], reopened = false, finalDecisions = 0;
const popupOrigin = "http://127.0.0.1:8000";
const session = { sessionId: "fixture", orderId: order.order_id, status: operatorReject ? "IDLE" : "READY",
    requirements: checkoutRequirements(order.checkout) };
const redemptions = [];
try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await context.exposeFunction("fixtureRuntime", message => {
        if (message.type === "CHECK_BACKEND_HEALTH") return { success: true, status: "connected" };
        if (message.type === "GET_SESSION") return { success: true, session: session.status === "IDLE" ? null : session };
        if (message.type === "GET_CLIENT_ORDER") return { success: true, order };
        if (message.type === "BIND_EXECUTION_SESSION") {
            assert.equal(message.orderId, order.order_id);
            session.status = "READY";
            return { success: true, session };
        }
        if (message.type === "GET_OPERATOR_DECISION") {
            const decision = decisionQueue.snapshot();
            return { success: true, decision: decision ? { ...decision, sessionId: session.sessionId } : null };
        }
        if (message.type === "ANSWER_OPERATOR_DECISION") {
            return { success: message.sessionId === session.sessionId &&
                decisionQueue.answer(message.decisionId, message.optionId, message.values) };
        }
        if (message.type === "START_AUTOMATION") {
            assert.equal(message.sessionId, session.sessionId);
            assert.equal(message.syntheticMode, syntheticMode);
            assert.doesNotMatch(JSON.stringify(message), /000-12-3456|4111111111111111/);
            if (syntheticMode) {
                const envelopes = validateSecureInput(message.secureInput, order.order_id, order.checkout);
                secureStages = Object.keys(envelopes);
                vault = createSecureInputVault(envelopes, message.token);
            }
            session.status = "RUNNING";
            return { success: true };
        }
    });
    await context.addInitScript(() => {
        if (location.origin === "http://127.0.0.1:8000") {
            Object.assign(globalThis.chrome ??= {}, {
                runtime: { sendMessage: message => window.fixtureRuntime(message) },
                storage: { onChanged: { addListener() {} } }
            });
        }
    });
    await page.exposeFunction("redeemFixtureInput", purpose => {
        const request = vault?.take(purpose);
        assert.ok(request, "only prepared stage envelopes can be redeemed, once");
        assert.equal(request.token, "fixture-token");
        redemptions.push(purpose);
        const decrypt = value => privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: "sha256" }, Buffer.from(value, "base64")).toString("utf8");
        const cipher = purpose === "credit" ? request.envelope.encrypted_identity :
            { ...request.envelope.encrypted_payment, encrypted_cvv: request.envelope.encrypted_cvv };
        const values = Object.fromEntries(Object.entries(cipher).map(([key, value]) => [key.replace("encrypted_", ""), decrypt(value)]));
        assert.deepEqual(values, purpose === "credit" ? identity : card);
        return { ...values, expiresAt: vault.expiresAt };
    });
    await context.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin === popupOrigin) {
            if (url.pathname === "/api/secure-data/public-key" && keys) {
                return route.fulfill({ contentType: "text/plain", body: keys.publicKey.export({ type: "spki", format: "pem" }) });
            }
            if (/^\/extension\/(?:automation\/)?[a-z-]+\.(?:html|css|js)$/.test(url.pathname)) {
                return route.fulfill({ path: resolve("." + url.pathname) });
            }
            return route.abort();
        }
        if (url.origin !== origin) return route.abort();
        const module = /^\/engine\/([a-z-]+\.js)$/.exec(url.pathname);
        if (module) return route.fulfill({ contentType: "text/javascript",
            body: await readFile(new URL("../extension/automation/engine/" + module[1], import.meta.url), "utf8") });
        if (pages.has(url.pathname)) return route.fulfill({ contentType: "text/html", body: pages.get(url.pathname) });
        return route.abort();
    });
    async function openPopup() {
        const tab = await context.newPage();
        await tab.goto(popupOrigin + "/extension/popup.html");
        return tab;
    }
    popup = await openPopup();
    if (operatorReject) {
        await popup.locator("#order-id").fill(order.order_id);
        await popup.locator("#api-token").fill("fixture-token");
        await popup.getByRole("button", { name: "Check Backend Connection" }).click();
        await popup.getByRole("button", { name: "Retrieve Order" }).click();
        await popup.locator("#retrieved-order-id").getByText(/SYNTHETIC/).waitFor();
        await popup.locator("#api-token").fill("fixture-token");
        await popup.getByRole("button", { name: "Prepare Automation" }).click();
        await popup.locator("#session-status").getByText("READY", { exact: true }).waitFor();
    }
    await popup.locator("#api-token").fill("fixture-token");
    if (syntheticMode) {
        await popup.locator("#synthetic-mode").check();
        assert.equal(await popup.locator("#identity-fields").isVisible(), nonEz);
        assert.equal(await popup.locator("#card-fields").isVisible(), !nonEz);
        await popup.getByRole("button", { name: "Start Automation", exact: true }).click();
        await popup.locator("#activity-log").getByText(nonEz ? /Missing: synthetic SSN/ : /Missing: .*test cardholder/).waitFor();
        assert.equal(session.status, "READY");
        if (nonEz) {
            if (identityAlias) {
                await popup.locator('[name="ssn"]').fill("999123456");
                await popup.locator('[name="dob"]').fill("1980-01-02");
                await popup.getByRole("button", { name: "Start Automation", exact: true }).click();
                await popup.locator("#activity-log").getByText(/Invalid synthetic input: synthetic SSN, synthetic DOB/).waitFor();
                assert.equal(session.status, "READY");
            }
            await popup.locator('[name="ssn"]').fill(identityAlias ? identity.ssn.replaceAll("-", "") : identity.ssn);
            await popup.locator('[name="dob"]').fill(identityAlias ? "1980-01-01" : identity.dob);
            if (!noCard) await popup.locator('[name="optional_card"]').check();
        }
        if (!noCard) {
            for (const key of ["cardholder_name", "card_number", "expiry_month", "expiry_year", "cvv"]) {
                await popup.locator(`[name="${key}"]`).fill(card[key]);
            }
            await popup.locator('[name="billing_same"]').check();
        }
    }
    await popup.getByRole("button", { name: "Start Automation", exact: true }).click();
    await popup.locator("#session-status").getByText("RUNNING", { exact: true }).waitFor({ timeout: 7000 });
    for (const key of ["ssn", "dob", "card_number", "cvv"]) assert.equal(await popup.locator(`[name="${key}"]`).inputValue(), "");
    await page.exposeFunction("fixtureDecision", async (title, options) => {
        if (options.some(option => option.id === "FINAL_SUBMIT")) {
            finalDecisions++;
            assert.deepEqual(options.map(option => option.id), ["FINAL_SUBMIT", "FINAL_CANCEL"]);
            if (missingPrice) assert.match(title, /Earlier catalogue price could not be verified/);
        }
        const answer = decisionQueue.open(title, options);
        assert.ok(answer);
        const decision = decisionQueue.snapshot();
        const ids = ["SYNTHETIC", "ACKNOWLEDGE_AUTHORIZATION", operatorReject ? "REJECT_ORDER" : "CONFIRM_ORDER", operatorReject ? "FINAL_CANCEL" : "FINAL_SUBMIT", "ALLOW_SYNTHETIC_ACTION", "address_1",
            "ACKNOWLEDGE_MANUAL_REVIEW"];
        const option = decision.options.find(item => ids.includes(item.id));
        assert.ok(option);
        await popup.getByRole("button", { name: option.label, exact: true }).waitFor();
        if (!reopened) {
            reopened = true;
            await popup.close();
            assert.equal(decisionQueue.snapshot().id, decision.id);
            popup = await openPopup();
        }
        await popup.getByRole("button", { name: option.label, exact: true }).click();
        return answer;
    });
    await page.goto(origin + root);
    const observed = await page.evaluate(async data => {
        const { detectStage, runCustomerWorkflow } = await import("/engine/runner.js");
        const { matchesStage } = await import("/engine/stages.js");
        let grant;
        const progress = [];
        let step;
        const result = await runCustomerWorkflow({
            signal: AbortSignal.timeout(45000), review: async () => {}, data,
            onStep(stage, action) { step = stage + "/" + action; },
            loadSecure: purpose => window.redeemFixtureInput(purpose),
            onProgress({ currentStep }) { progress.push(currentStep); },
            onTransition(type, destination) {
                if (type === "AUTHORIZE_NAVIGATION" && !grant) grant = destination;
                else if (type === "CONFIRM_NAVIGATION" && grant === destination && matchesStage(detectStage(), destination)) grant = null;
                else throw new Error("Unverified fixture transition: " + destination);
            },
            choose: (title, options) => window.fixtureDecision(title, options),
            decide: options => window.fixtureDecision("Confirm the caller's address choice",
                [...options, { id: "NONE_OF_THESE", label: "None of these" }])
        }).catch(error => {
            throw new Error(`Fixture failed at ${step} (observed ${detectStage()}): ${error.cause ?? error.message}`);
        });
        return { result, clicks: window.clicks, progress, stage: detectStage(), grant };
    }, { ...order, syntheticMode, secureStages });
    assert.deepEqual(observed.result, missingConfirmation ? { currentStep: "CONFIRMATION_ID_MISSING", checkpoint: true } :
        changedSummary ? { currentStep: "ORDER_DETAILS_MISMATCH", checkpoint: true } :
        operatorReject && !syntheticMode ? { currentStep: "FINAL_PRICE_REJECTED", cancelled: true } :
        declineCredit ? { currentStep: "CREDIT_DECLINED", checkpoint: true } :
        deposit ? { currentStep: "DEPOSIT_REQUIRED", checkpoint: true } : syntheticMode
        ? { currentStep: "SIMULATED_ORDER_CONFIRMED", portalOrderId: "SIM-300001" }
        : { currentStep: "FINAL_PRICE_APPROVED", checkpoint: true });
    assert.equal(observed.stage, missingConfirmation ? "ORDER_TERMINAL_REVIEW" : changedSummary ? "ORDER_SUMMARY" :
        operatorReject && !syntheticMode ? "ORDER_REVIEW" : declineCredit ? "CREDIT_DECLINED" : deposit ? "PAYMENT_VALIDATION" :
        syntheticMode ? "ORDER_CONFIRMATION" : "ORDER_REVIEW");
    assert.equal(observed.grant, null);
    // Genuine exception decisions must survive popup reopening.
assert.equal(
    reopened,
    !nonEz || operatorReject || declineCredit || missingPrice
);

// Verified synthetic orders require no routine final acknowledgement.
// Missing catalogue pricing requires one informed final decision.
assert.equal(
    finalDecisions,
    syntheticMode && missingPrice ? 1 : 0
);
    assert.ok(observed.progress.includes("ADDRESS_VALIDATION_DETECTED"));
    assert.deepEqual(redemptions, syntheticMode ?
        [...(nonEz ? ["credit"] : []), ...(!noCard && !deposit && !declineCredit ? ["payment"] : [])] : []);
    const tail = operatorReject && !syntheticMode ? (nonEz ? ["credit", "installation", "installation forward"] :
        ["installation", "zero prepayment"]) : declineCredit ? ["credit"] :
        deposit ? ["installation"] : !syntheticMode ? ["installation", "zero prepayment"] : nonEz
        ? ["credit", "installation", "installation forward", ...(noCard ? [] : ["test card"]), "submit", ...(changedSummary ? [] : ["place"])]
        : ["installation", "test card", "payment retry", "submit", "place"];
    assert.deepEqual(observed.clicks, ["basic", "address", "customer type", "provider", "plan", "add",
        "addons", "equipment", "qualification", ...tail]);
    console.log(`Chromium fixture passed: ${changedSummary ? "changed summary blocked Place Order" :
        missingConfirmation ? "missing confirmation ID did not complete" :
        operatorReject ? "address choice and rejected final price" :
        declineCredit ? "declined credit stops before installation" :
        deposit ? "deposit stops before card entry" : syntheticMode ? nonEz ?
        `non-EZ credit + ${noCard ? "no card" : "card"} + confirmation` :
        "EZ card + authorized retry + confirmation" : "Order Review without submission"}.`);
} finally {
    decisionQueue.clear();
    vault?.clear();
    await browser.close();
}
}
