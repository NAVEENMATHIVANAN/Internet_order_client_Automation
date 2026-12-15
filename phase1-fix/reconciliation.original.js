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

export function reconcileReview(body, expected = {}) {
    const lines = body.split(/\r?\n/).map(line => line.trim());
    const provider = value(lines, /^(?:Internet )?Provider\s*:\s*(Provider[a-z0-9 _-]+)$/i);
    const plan = planTerms(value(lines, /^Internet Plan\s*:\s*(.+)$/i) ?? "");
    const methodText = value(lines, /^(?:Installation Method|Installation Type)\s*:\s*(.+)$/i);
    const method = clean(methodText);
    const appointment = value(lines, /^Installation Appointment\s*:\s*(\d{4}-\d{2}-\d{2}\s+(?:Morning|Afternoon|Evening))$/i);
    const planPrice = amount(lines, "Internet Plan Price");
    const recurring = amount(lines, "(?:Total )?(?:Monthly|Recurring)(?: Total| Charges)?");
    const oneTime = amount(lines, "(?:Total )?One[- ]Time(?: Total| Charges)?");
    const recurringItems = lines.flatMap(line => [...line.matchAll(new RegExp(`^Recurring Charge(?: \\d+)?\\s*:\\s*${AMOUNT}\\s*$`, "gi"))].map(m => cents(m[1])));
    const oneTimeItems = lines.flatMap(line => [...line.matchAll(new RegExp(`^One[- ]Time Charge(?: \\d+)?\\s*:\\s*${AMOUNT}\\s*$`, "gi"))].map(m => cents(m[1])));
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
