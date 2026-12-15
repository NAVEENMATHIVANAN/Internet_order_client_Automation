const AMOUNT = "\\$\\s*((?:\\d{1,3}(?:,\\d{3})+|\\d+)\\.\\d{2})(?!\\d)";
const clean = value => value?.toUpperCase().replace(/[^A-Z0-9]/g, "");
const normalizeMethod = name => clean(name)?.replace(/^PROFESSIONALINSTALL(?:ATION)?$/, "PROINSTALL");
const cents = value => {
    const number = Number(value.replace(/[,.]/g, ""));
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
};

export function planTerms(text) {
    const speeds = [...text.matchAll(/\b(?:(300|500|1000|2000)\s*(?:mbps|mb)\b|([12])\s*gig(?:abit)?\b)/gi)]
        .map(match => match[1] ? Number(match[1]) : Number(match[2]) * 1000);
    const terms = [...text.matchAll(/\b([15])\s*[- ]?\s*year\s*(?:pricing|price\s+guarantee)\b/gi)]
        .map(match => match[1] + "_YEAR");
    const single = values => values.length && new Set(values).size === 1 ? values[0] : null;
    return { speed: single(speeds), term: single(terms) };
}

export function planEvidence(description) {
    const period = "(?:/\\s*mo(?:nth)?\\b|per month\\b|monthly\\b)";
    const normalized = description.replace(new RegExp(
        `(\\$\\s*\\d[\\d,]*)\\s+(\\d{2})\\s*(${period})`, "gi"), "$1.$2 $3")
        .replace(new RegExp(`(\\$\\s*\\d[\\d,]*)(\\s*${period})`, "gi"), "$1.00$2")
        .replace(new RegExp(`${AMOUNT}[ \\t]*\\r?\\n[ \\t]*(${period})`, "gi"), "$$$1 $2");
    const amounts = new Set();
    for (const row of normalized.split(/\r?\n/)) {
        const pattern = new RegExp(`(?:\\bmonthly(?: price)?\\s*:?\\s*${AMOUNT}|${AMOUNT}\\s*${period})`, "gi");
        let previous = 0;
        for (const match of row.matchAll(pattern)) {
            const label = row.slice(previous, match.index);
            previous = match.index + match[0].length;
            if (/\b(?:equipment|gateway|installation|activation|discount|save|saving[s]?|one[- ]time|fee)\b/i.test(label) ||
                /^\s+(?:off|discount|savings|equipment|installation|fee)\b/i.test(row.slice(previous))) continue;
            const amount = cents(match[1] ?? match[2]);
            if (amount !== null) amounts.add(amount);
        }
    }
    return {
        ...planTerms(description),
        monthly: amounts.size === 1 ? [...amounts][0] : null,
        priceStatus: amounts.size > 1 ? "ambiguous" : amounts.size ? "known" : "missing"
    };
}

function value(lines, pattern) {
    const matches = lines.map(line => pattern.exec(line)).filter(Boolean);
    return matches.length === 1 ? matches[0][1].trim() : null;
}

function amount(lines, label) {
    const field = value(lines, new RegExp(`^${label}\\s*:?\\s*${AMOUNT}\\s*$`, "i"));
    return field === null ? null : cents(field);
}

// The simulator also renders a compact, table-based authorization review.
// Only accept the compact layout when its heading and fields are unambiguous.
function compactReview(body) {
    const normalized = body.replace(/\r/g, "").replace(/[^\S\n]+/g, " ");
    const headings = [...normalized.matchAll(/^\s*ORDER (?:REVIEW|SUMMARY)\s*$/gim)];
    if (headings.length !== 1) return null;
    const after = normalized.slice(headings[0].index + headings[0][0].length);
    const end = /\bMANDATORY\b/i.exec(after);
    const review = end ? after.slice(0, end.index) : after;
    const authorization = end ? after.slice(end.index) : "";
    const single = (source, regex) => {
        const matches = [...source.matchAll(regex)];
        return matches.length === 1 ? matches[0] : null;
    };
    const disclosed = single(authorization, /\bdo you authorize (Provider[a-z0-9_-]+) to process this order\b/gi)?.[1];
    const named = single(review, /^ *Provider\s*:\s*(Provider[a-z0-9_-]+) *$/gim)?.[1];
    if (/^ *Provider *:/im.test(review) && !named) return null;
    if (named && disclosed && clean(named) !== clean(disclosed)) return null;
    const provider = named ?? disclosed;
    const product = "((?:300|500|1000|2000) *Mbps *\\([15] *[- ]?YEAR (?:PRICING|PRICE GUARANTEE)\\))";
    const item = single(review, new RegExp(`^ *(?:Product *: *)?${product}\\s*${AMOUNT} */ *mo(?:nth)? *$`, "gim"));
    const separateProduct = single(review, new RegExp(`^ *Product *: *${product} *$`, "gim"));
    const separatePrice = single(review, new RegExp(`^ *Plan price *: *${AMOUNT} */ *mo(?:nth)? *$`, "gim"));
    const productText = item?.[1] ?? separateProduct?.[1];
    const price = item?.[2] ?? separatePrice?.[1];
    const monthly = single(review, new RegExp(`^\\s*Monthly Total\\s*:\\s*${AMOUNT}\\s*$`, "gim"));
    const installation = single(review, new RegExp(`^\\s*Installation Total\\s*:\\s*${AMOUNT}\\s*$`, "gim"));
    const method = single(review, /^\s*Installation\s*:\s*(STANDARD_SHIPPING|PRO_INSTALL)\s*$/gim);
    if (!provider || !productText || !price || !monthly || !installation || !method) return null;
    // Compact layout has no itemized one-time charges: only zero is verifiable.
    if (cents(installation[1]) !== 0 || method[1].toUpperCase() !== "STANDARD_SHIPPING") return null;
    // Reject additional priced rows rather than silently dropping add-ons.
    if ([...review.matchAll(/\$\s*[\d,]+\.\d{2}/g)].length !== 3) return null;
    return { provider, plan: planTerms(productText), planPrice: cents(price),
        method: clean(method[1]), appointment: null, recurring: cents(monthly[1]),
        oneTime: 0, recurringItems: [cents(price)], oneTimeItems: [0] };
}

export function reconcileReview(body, expected = {}) {
    const lines = body.split(/\r?\n/).map(line => line.trim());
    let provider = value(lines, /^(?:Internet )?Provider\s*:\s*(Provider[a-z0-9 _-]+)$/i);
    let plan = planTerms(value(lines, /^Internet Plan\s*:\s*(.+)$/i) ?? "");
    const methodText = value(lines, /^(?:Installation Method|Installation Type)\s*:\s*(.+)$/i);
    let method = clean(methodText);
    let appointment = value(lines, /^Installation Appointment\s*:\s*(\d{4}-\d{2}-\d{2}\s+(?:Morning|Afternoon|Evening))$/i);
    let planPrice = amount(lines, "Internet Plan Price");
    let recurring = amount(lines, "(?:Total )?(?:Monthly|Recurring)(?: Total| Charges)?");
    let oneTime = amount(lines, "(?:Total )?One[- ]Time(?: Total| Charges)?");
    let recurringItems = lines.flatMap(line => [...line.matchAll(new RegExp(`^Recurring Charge(?: \\d+)?\\s*:\\s*${AMOUNT}\\s*$`, "gi"))].map(m => cents(m[1])));
    let oneTimeItems = lines.flatMap(line => [...line.matchAll(new RegExp(`^One[- ]Time Charge(?: \\d+)?\\s*:\\s*${AMOUNT}\\s*$`, "gi"))].map(m => cents(m[1])));
    const compact = compactReview(body);
    if (compact && planPrice == null && plan.speed == null && !recurringItems.length && !oneTimeItems.length &&
        (provider == null || clean(provider) === clean(compact.provider))) {
        ({ provider, plan, planPrice, method, appointment, recurring, oneTime, recurringItems, oneTimeItems } = compact);
    }
    const issues = [];
    const compare = (label, displayed, requested) => {
        if (displayed == null || requested == null || displayed !== requested) issues.push(label);
    };
    compare("requested provider", clean(provider), clean(expected.provider));
    compare("selected provider", clean(provider), clean(expected.selectedProvider));
    compare("requested speed", plan.speed, expected.speed);
    compare("requested pricing term", plan.term, expected.term);
    compare("selected plan speed", plan.speed, expected.plan?.speed);
    compare("selected plan term", plan.term, expected.plan?.term);
    if (planPrice === null) issues.push("final plan price");
    const earlierPrice = expected.plan?.monthly ?? null;
    const priceVerification = planPrice === null ? "invalid" : earlierPrice === null
        ? expected.plan?.priceStatus === "ambiguous" ? "ambiguous" : "missing"
        : earlierPrice === planPrice ? "verified" : "changed";
    compare("installation method", normalizeMethod(method), normalizeMethod(expected.installation?.method));
    if (expected.installation?.method === "PRO_INSTALL") {
        compare("installation appointment", appointment?.replace(/\s+/g, " ").toLowerCase(),
            expected.installation.date && expected.installation.time ?
                `${expected.installation.date} ${expected.installation.time}`.toLowerCase() : null);
    }
    const sum = items => items.length && items.every(item => item != null) ? items.reduce((a, b) => a + b, 0) : null;
    compare("recurring total", recurring, sum(recurringItems));
    compare("one-time total", oneTime, sum(oneTimeItems));
    if (!recurringItems.includes(planPrice)) issues.push("plan price in recurring charges");
    return { issues, provider, plan, planPrice, method, appointment, recurring, oneTime, recurringItems, oneTimeItems,
        earlierPrice, priceVerification };
}

export function reviewApproval(snapshot) {
    return JSON.stringify({
        ...snapshot,
        provider: clean(snapshot.provider),
        method: normalizeMethod(snapshot.method),
        appointment: snapshot.appointment?.replace(/\s+/g, " ").toLowerCase() ?? null,
        recurringItems: [...snapshot.recurringItems].sort((a, b) => a - b),
        oneTimeItems: [...snapshot.oneTimeItems].sort((a, b) => a - b)
    });
}

// Captured simulator summary: main cart plus completed provider checkout frame.
// Unknown layouts and nonzero supplemental charges fail closed.
export function reconcileOrderSummary(documents, expected, approval) {
    if (!approval || typeof approval !== "string") return false;
    if (documents.filter(({body}) => {
        const result = reconcileReview(body, expected);
        return !result.issues.length && reviewApproval(result) === approval;
    }).length === 1 && !documents.some(({path}) => path === "/allconnect-frame/order-summary/")) return true;
    const main = documents.filter(d => /^\/allconnect\/order-summary\/?$/.test(d.path));
    const frame = documents.filter(d => /^\/allconnect-frame\/order-summary\/?$/.test(d.path));
    if (main.length !== 1 || frame.length !== 1) return false;
    const normalize = body => body.replace(/\r/g, "").replace(/[^\S\n]+/g, " ");
    const outer = normalize(main[0].body), inner = normalize(frame[0].body);
    const money = "\\$ *([0-9]+[.,][0-9]{2})";
    const unique = (body, pattern) => {
        const matches = [...body.matchAll(pattern)];
        return matches.length === 1 ? matches[0] : null;
    };
    const readMoney = (body, label) => {
        const match = unique(body, new RegExp(`^ *${label} *\\n? *${money} *$`, "gim"));
        return match ? cents(match[1]) : null;
    };
    const cart = unique(outer, /^ *Shopping Cart *\n([\s\S]*?)(?=^Copyright)/gim)?.[1];
    if (!cart || !/^ *Order Summary *$/im.test(outer)) return false;
    const product = "((?:300|500|1000|2000) *Mbps *\\([15]-YEAR PRICING\\))";
    const item = unique(cart, new RegExp(`^ *${product} *\\n *${money} *$`, "gim"));
    const header = unique(inner, new RegExp(`^ *(Provider[a-z0-9_-]+) *\\n *\\1 *- *${product} *$`, "gim"));
    if (!item || !header || !/^ *✔ CHECKOUT_COMPLETED *$/m.test(inner)) return false;
    const base = readMoney(inner, "Base Monthly Price");
    const monthly = readMoney(inner, "Monthly Total");
    const installation = readMoney(inner, "Installation Total");
    const fee = readMoney(inner, "One Time Fee");
    if (base === null || monthly !== base || installation !== 0 || fee !== 0 ||
        cents(item[2]) !== base || readMoney(cart, "Monthly Total") !== monthly ||
        readMoney(cart, "Installation Total") !== installation) return false;
    if ([...cart.matchAll(new RegExp(money, "g"))].length !== 3) return false;
    const rows = [...inner.matchAll(new RegExp(`^ *Internet: (AddOn|Device|Install) +([^\\n]+?) +Monthly: *${money} *\\n *Install: *${money} *$`, "gim"))];
    const keys = rows.map(r => `${r[1]}:${r[2]}`.toUpperCase());
    const allowed = ["ADDON:HSD_TIER", "ADDON:UNLIMITED_DATA", "DEVICE:XI/XV LEASED GATEWAY", "INSTALL:SELF_INSTALL"];
    if (keys.length !== allowed.length || allowed.some(key => !keys.includes(key)) ||
        rows.some(r => cents(r[3]) !== 0 || cents(r[4]) !== 0) ||
        [...inner.matchAll(new RegExp(money, "g"))].length !== 4 + 2 * rows.length ||
        !/^Promotion\s+Not Applicable\s+Monthly Total After Promotion Ends: Not Applicable$/m.test(inner)) return false;
    const plan = planTerms(header[2]);
    if (JSON.stringify(plan) !== JSON.stringify(planTerms(item[1]))) return false;
    // Reuse the existing reconciliation and fingerprint, not a weaker approval.
    const review = `Provider: ${header[1]}\nInternet Plan: ${header[2]}\nInstallation Method: STANDARD_SHIPPING\nInternet Plan Price: $${(base/100).toFixed(2)}\nMonthly Total: $${(monthly/100).toFixed(2)}\nOne-Time Total: $0.00\nRecurring Charge: $${(base/100).toFixed(2)}\nOne-Time Charge: $0.00`;
    const snapshot = reconcileReview(review, expected);
    return !snapshot.issues.length && reviewApproval(snapshot) === approval;
}
