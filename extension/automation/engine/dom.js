export function isVisible(element) {
    if (!element) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.visibility !== "hidden" && style.display !== "none" &&
        rect.width > 0 && rect.height > 0;
}

export function waitForElement(selector, { signal, timeout = 15000 } = {}) {
    return waitFor(() => findControl(selector), { signal, timeout });
}

export function findControl(selector) {
    const element = document.querySelector(selector);
    return isVisible(element) && !element.matches(":disabled") ? element : null;
}

export function waitFor(detect, { signal, timeout }) {
    return new Promise((resolve, reject) => {
        const deadline = performance.now() + timeout;
        let timer;
        const finish = (callback, value) => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            callback(value);
        };
        const abort = () => finish(reject, signal.reason);
        const check = () => {
            try {
                const result = detect();
                if (result) return finish(resolve, result);
                if (performance.now() >= deadline) {
                    return finish(reject, new Error("Simulator control did not become available.", { cause: "CONTROL_TIMEOUT" }));
                }
                timer = setTimeout(check, 50);
            } catch (error) {
                finish(reject, error);
            }
        };
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort, { once: true });
        check();
    });
}

export function throwIfAborted(signal) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

export function pause(duration, signal) {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", abort);
            resolve();
        }, duration);
        signal.addEventListener("abort", abort, { once: true });
    });
}
