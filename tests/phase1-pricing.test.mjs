import assert from "node:assert/strict";
import { test } from "node:test";
import { planEvidence, reconcileReview } from "../extension/automation/engine/reconciliation.js";

const plan = "300 Mbps (1-YEAR PRICING)";
const compact = `ProviderXX
ORDER REVIEW
${plan}\t$40.00/mo
Monthly Total:\t$40.00
Installation Total:\t$0.00
Installation:\tSTANDARD_SHIPPING
Account Holder:\tSynthetic Customer
Payment:\tCredit check approved
MANDATORY SYNTHETIC CUSTOMER, do you authorize ProviderXX to process this order`;
const expected = { provider: "ProviderXX", selectedProvider: "ProviderXX", speed: 300, term: "1_YEAR",
    installation: { method: "STANDARD_SHIPPING" } };

test("compact review reconciles price evidence from a split catalogue amount", () => {
    const evidence = planEvidence(plan + "\n$40\n00\n/mo");
    assert.equal(evidence.monthly, 4000);
    assert.deepEqual(reconcileReview(compact, { ...expected, plan: evidence }).issues, []);
    const labelled = compact.replace(`${plan}\t$40.00/mo`, `Product: ${plan}\nPlan price: $40.00/mo`);
    assert.deepEqual(reconcileReview(labelled, { ...expected, plan: evidence }).issues, []);
    assert.ok(reconcileReview(labelled.replace("ORDER REVIEW", "ORDER REVIEW\nProvider: ProviderXX\nProvider: ProviderYY"),
        { ...expected, plan: evidence }).issues.length);
});

test("verified compact totals distinguish an unknown, ambiguous or changed selected price", () => {
    for (const [description, verification] of [
        [plan, "missing"], [plan + "\n$40.00/mo\n$50.00/mo", "ambiguous"],
        [plan + "\n$50.00/mo", "changed"],
        [plan + "\n$40/mo\n$40.00/mo\nEquipment: $10.00/mo\n$5.00/mo discount\nInstallation: $20.00", "verified"]
    ]) {
        const result = reconcileReview(compact, { ...expected, plan: planEvidence(description) });
        assert.deepEqual(result.issues, []);
        assert.equal(result.priceVerification, verification);
        assert.equal(result.planPrice, 4000);
    }
    const evidence = { ...expected, plan: planEvidence(plan) };
    assert.ok(reconcileReview(compact.replace("$40.00/mo", "unreadable"), evidence).issues.length);
    assert.ok(reconcileReview(compact.replace("Monthly Total:\t$40", "Monthly Total:\t$45"), evidence).issues.length);
    assert.ok(reconcileReview(compact.replace("300 Mbps", "500 Mbps"), evidence).issues.length);
});
