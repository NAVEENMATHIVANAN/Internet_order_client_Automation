// The choices live only in the bound document and are removed when the run stops.
export function chooseAddress(options, signal) {
    return chooseOption("Confirm the caller's address choice",
        [...options, { id: "NONE_OF_THESE", label: "None of these" }], signal);
}

export function chooseOption(titleText, options, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const host = document.createElement("div");
        const root = host.attachShadow({ mode: "closed" });
        const dialog = document.createElement("dialog");
        const title = document.createElement("h2");
        title.textContent = titleText;
        dialog.setAttribute("aria-label", title.textContent);
        dialog.append(title);
        root.append(dialog);

        function finish(callback, value) {
            signal.removeEventListener("abort", abort);
            host.remove();
            callback(value);
        }
        const abort = () => finish(reject, signal.reason);
        dialog.addEventListener("cancel", event => event.preventDefault());
        for (const { id, label, fields = [] } of options) {
            const inputs = fields.map(spec => {
                const fieldLabel = document.createElement("label");
                fieldLabel.textContent = spec.label;
                const input = document.createElement(spec.values ? "select" : "input");
                if (spec.values) {
                    for (const value of ["", ...spec.values]) {
                        const option = document.createElement("option");
                        option.textContent = value || "Choose an option";
                        option.value = value;
                        input.append(option);
                    }
                } else {
                    input.type = spec.type;
                    input.maxLength = spec.maxLength ?? 100;
                }
                input.required = true;
                fieldLabel.append(input);
                dialog.append(fieldLabel);
                return [spec.id, input];
            });
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = label;
            button.addEventListener("click", event => {
                if (!event.isTrusted || signal.aborted || inputs.some(([, input]) => !input.reportValidity())) return;
                finish(resolve, inputs.length ?
                    { id, values: Object.fromEntries(inputs.map(([key, input]) => [key, input.value.trim()])) } : id);
            });
            dialog.append(button, document.createElement("br"));
        }
        signal.addEventListener("abort", abort, { once: true });
        try {
            document.body.append(host);
            dialog.showModal();
        } catch (error) {
            finish(reject, error);
        }
    });
}
