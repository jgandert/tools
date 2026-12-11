importScripts("grid_optimizer.js");

self.onmessageerror = () => {
    self.postMessage({ error: "Grid worker could not decode its request" });
};

self.onmessage = ({ data: parsed }) => {
    try {
        const raw = optimizeGrid(parsed);
        if (raw.error) {
            throw new Error(raw.error);
        }
        self.postMessage({ result: gridResultToLayout(raw, parsed.warnings || []) });
    } catch (error) {
        let message = "Grid worker failed";
        try {
            message = String(error?.message ?? error ?? message) || message;
        } catch {
            // A thrown object can itself throw when converted to text.
        }
        self.postMessage({ error: message });
    }
};
