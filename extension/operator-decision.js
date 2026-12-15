export function renderOperatorDecision(panel, decision, send) {
    const options = panel.querySelector("#decision-options");
    const title = panel.querySelector("#decision-title");
    const feedback = panel.querySelector("#decision-feedback");
    if (!decision || decision.id === panel.dataset.answered) {
        panel.hidden = true;
        panel.dataset.decision = "";
        options.replaceChildren();
        return;
    }
    if (panel.dataset.decision === decision.id) return;
    panel.dataset.decision = decision.id;
    panel.hidden = false;
    title.textContent = decision.title;
    feedback.textContent = "";
    options.replaceChildren();
    let submitting = false;
    const dom = panel.ownerDocument;
    for (const option of decision.options) {
        const form = dom.createElement("form");
        form.autocomplete = "off";
        const fields = new Map();
        for (const field of option.fields) {
            const label = dom.createElement("label");
            label.textContent = field.label;
            const input = dom.createElement(field.values ? "select" : "input");
            input.required = true;
            if (field.values) {
                for (const value of ["", ...field.values]) {
                    const item = dom.createElement("option");
                    item.value = value;
                    item.textContent = value || "Choose an option";
                    input.append(item);
                }
            } else {
                input.type = field.type;
                input.maxLength = field.maxLength;
            }
            fields.set(field.id, input);
            label.append(input);
            form.append(label);
        }
        const button = dom.createElement("button");
        button.textContent = option.label;
        form.append(button);
        form.addEventListener("submit", async event => {
            event.preventDefault();
            if (!event.isTrusted || submitting || panel.dataset.decision !== decision.id || !form.reportValidity()) return;
            submitting = true;
            for (const control of options.querySelectorAll("button")) control.disabled = true;
            try {
                const response = await send({
                    type: "ANSWER_OPERATOR_DECISION", sessionId: decision.sessionId,
                    decisionId: decision.id, optionId: option.id,
                    values: Object.fromEntries([...fields].map(([id, input]) => [id, input.value]))
                });
                if (response?.success) panel.dataset.answered = decision.id;
                if (panel.dataset.decision !== decision.id) return;
                if (response?.success) renderOperatorDecision(panel, null);
                else feedback.textContent = "Decision rejected or expired. Check the session before retrying.";
            } catch {
                if (panel.dataset.decision === decision.id) feedback.textContent = "Decision was not confirmed.";
            } finally {
                submitting = false;
                if (panel.dataset.decision === decision.id) {
                    for (const control of options.querySelectorAll("button")) control.disabled = false;
                }
            }
        });
        options.append(form);
    }
    title.focus();
}
