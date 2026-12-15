const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const MAX_WAIT = 4 * 60 * 1000;

export function createDecisionQueue(timeout = MAX_WAIT) {
    let pending;
    function finish(value) {
        if (!pending) return;
        const { resolve, timer } = pending;
        pending = null;
        clearTimeout(timer);
        resolve(value);
    }
    return {
        open(title, options) {
            if (pending || typeof title !== "string" || !Array.isArray(options) ||
                !options.length || options.length > 100 || new Set(options.map(option => option?.id)).size !== options.length) return null;
            const safe = [];
            for (const option of options) {
                if (!ID.test(option?.id ?? "") || typeof option.label !== "string") return null;
                const fields = [];
                if (option.fields && (!Array.isArray(option.fields) || option.fields.length > 3)) return null;
                for (const field of option.fields ?? []) {
                    if (!ID.test(field?.id ?? "") || typeof field.label !== "string") return null;
                    const values = Array.isArray(field.values)
                        ? field.values.filter(value => typeof value === "string" && value.length <= 40).slice(0, 20)
                        : undefined;
                    fields.push({ id: field.id, label: field.label.slice(0, 100),
                        type: field.type === "date" ? "date" : "text",
                        maxLength: Math.min(100, Number.isInteger(field.maxLength) && field.maxLength > 0 ? field.maxLength : 100),
                        ...(values ? { values } : {}) });
                }
                safe.push({ id: option.id, label: option.label.slice(0, 400), fields });
            }
            return new Promise(resolve => {
                const decision = { id: crypto.randomUUID(), title: title.slice(0, 500), options: safe };
                pending = { decision, resolve, timer: setTimeout(() => finish(null), timeout) };
            });
        },
        snapshot() { return pending?.decision ?? null; },
        answer(id, optionId, input) {
            if (!pending || pending.decision.id !== id) return false;
            const option = pending.decision.options.find(item => item.id === optionId);
            if (!option) return false;
            const values = {};
            for (const field of option.fields) {
                const value = Object.hasOwn(input ?? {}, field.id) && typeof input[field.id] === "string"
                    ? input[field.id].trim() : "";
                if (!value || value.length > field.maxLength || (field.values && !field.values.includes(value)) ||
                    (field.type === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value))) return false;
                values[field.id] = value;
            }
            finish(option.fields.length ? { id: optionId, values } : optionId);
            return true;
        },
        clear() { finish(null); }
    };
}
