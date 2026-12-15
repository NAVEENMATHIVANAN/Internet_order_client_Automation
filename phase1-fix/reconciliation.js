const AMOUNT = "\\$\\s*([\\d,]+\\.\\d{2})(?!\\d)";
const clean = value => value?.toUpperCase().replace(/[^A-Z0-9]/g, "");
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
    const amounts = [...description.matchAll(new RegExp(
        `(?:\\bmonthly(?: price)?\\s*:?\\s*${AMOUNT}|${AMOUNT}\\s*(?:/\\s*mo(?:nth)?\\b|per month\\b|monthly\\b))`, "gi"
    ))].map(match => cents(match[1] ?? match[2]));
    return { ...planTerms(description), monthly: amounts.length === 1 ? amounts[0] : null };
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
    const headings = [...normalized.matchAll(/^\s*ORDER REVIEW\s*$/gim)];
    if (headings.length !== 1) return null;
    const after = normalized.slice(headings[0].index + headings[0][0].length);
    const end = /\bMANDATORY\b/i.exec(after);
    if (!end) return null;
    const review = after.slice(0, end.index);
    const authorization = after.slice(end.index);
    const single = (source, regex) => {
        const matches = [...source.matchAll(regex)];
        return matches.length === 1 ? matches[0] : null;
    };
    const provider = single(authorization, /\bdo you authorize (Provider[a-z0-9_-]+) to process this order\b/gi)?.[1];
    const item = single(review, new RegExp(`^\\s*((?:300|500|1000|2000)\\s*Mbps\\s*\\([15]\\s*[- ]?YEAR PRICING\\))\\s*${AMOUNT}\\s*/\\s*mo(?:nth)?\\s*$`, "gim"));
    const monthly = single(review, new RegExp(`^\\s*Monthly Total\\s*:\\s*${AMOUNT}\\s*$`, "gim"));
    const installation = single(review, new RegExp(`^\\s*Installation Total\\s*:\\s*${AMOUNT}\\s*$`, "gim"));
    const method = single(review, /^\s*Installation\s*:\s*(STANDARD_SHIPPING|PRO_INSTALL)\s*$/gim);
    if (!provider || !item || !monthly || !installation || !method) return null;
    // Compact layout has no itemized one-time charges: only zero is verifiable.
    if (cents(installation[1]) !== 0 || method[1].toUpperCase() !== "STANDARD_SHIPPING") return null;
    // Reject additional priced rows rather than silently dropping add-ons.
    if ([...review.matchAll(/\$\s*[\d,]+\.\d{2}/g)].length !== 3) return null;
    return { provider, plan: planTerms(item[1]), planPrice: cents(item[2]),
        method: clean(method[1]), appointment: null, recurring: cents(monthly[1]),
        oneTime: 0, recurringItems: [cents(item[2])], oneTimeItems: [0] };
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
    if (compact && provider == null && planPrice == null && plan.speed == null && !recurringItems.length && !oneTimeItems.length) {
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
    compare("selected plan price", planPrice, expected.plan?.monthly);
    const normalizeMethod = name => clean(name)?.replace(/^PROFESSIONALINSTALL(?:ATION)?$/, "PROINSTALL");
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
    return { issues, provider, plan, planPrice, method, appointment, recurring, oneTime, recurringItems, oneTimeItems };
}
