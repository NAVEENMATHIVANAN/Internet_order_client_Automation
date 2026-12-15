import { SELECTORS as S } from "./selectors.js";
import { fill, select } from "./actions.js";

const STATE_NAMES = {
    AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California",
    CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District Of Columbia",
    FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
    IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
    ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota",
    MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada",
    NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
    NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma",
    OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina",
    SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont",
    VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming"
};

export function validateCustomerInformation(data) {
    const { customer, service_address: address, lead_id: leadId } = data ?? {};
    const required = [customer?.first_name, customer?.last_name, leadId, address?.zip_code,
        address?.address_line_1, address?.city, address?.state, address?.dwelling_type, address?.ownership];
    if (address?.moving_status === true) required.push(address.move_in_date);
    if (typeof address?.moving_status !== "boolean" ||
        required.some(value => typeof value !== "string" || !value.trim())) {
        throw new Error("Required Basic Information data is missing.", { cause: "MISSING_FIELD" });
    }
}

export async function fillCustomerInformation(data, options = {}) {
    const c = data?.customer || {}, a = data?.service_address || {};
    const o = { ...options, timeout: options.timeout || 15000, validate: true };
    const input = (selector, value, settings = o) => onAction => fill(selector, value, { ...settings, blur: true, onAction });
    const dropdown = (selector, value, settings = o) => onAction => select(selector, value, { ...settings, onAction });
    const steps = [
        ["CUSTOMER_PREFIX", dropdown(S.prefix, c.prefix, { ...o, skipUnavailable: true }), true],
        ["CUSTOMER_FIRST_NAME", input(S.firstName, c.first_name)],
        ["CUSTOMER_MIDDLE_INITIAL", input(S.middleInitial, c.middle_initial), true],
        ["CUSTOMER_LAST_NAME", input(S.lastName, c.last_name)],
        ["CUSTOMER_SUFFIX", dropdown(S.suffix, c.suffix), true],
        ["SERVICE_ZIP", input(S.zipPrompt, a.zip_code?.slice(0, 5))],
        ["SERVICE_ADDRESS", input(S.address, a.address_line_1, { ...o, timeout: 30000 })],
        ["SERVICE_UNIT_TYPE", dropdown(S.unitType, a.unit_type), true],
        ["SERVICE_UNIT_NUMBER", input(S.unitNumber, a.unit_number), true],
        ["SERVICE_CITY", input(S.city, a.city)],
        ["SERVICE_STATE", dropdown(S.state, STATE_NAMES[a.state?.toUpperCase()] ?? a.state)],
        ["SERVICE_ZIP_FULL", input(S.zip, a.zip_code)],
        ["SERVICE_DWELLING", dropdown(S.dwelling, a.dwelling_type)],
        ["SERVICE_OWNERSHIP", dropdown(S.ownership, a.ownership)],
        ["LEAD_ID", input(S.leadId, data?.lead_id)],
        ["SERVICE_MOVING", dropdown(S.moving, typeof a.moving_status === "boolean"
            ? (a.moving_status ? "Yes" : "No") : null)]
    ];
    if (a.moving_status === true) steps.push(["SERVICE_MOVE_DATE", input(S.moveDate, a.move_in_date)]);
    for (const [currentStep, action, optional] of steps) {
        options.signal.throwIfAborted();
        options.onStep(currentStep, "CHECK_FIELD_DATA");
        if (await action(name => options.onStep(currentStep, name))) {
            await options.onProgress({ currentStep });
        } else if (!optional) {
            throw new Error("Required simulator field is missing.", { cause: "MISSING_FIELD" });
        }
    }
}
