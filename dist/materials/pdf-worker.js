import { parentPort } from "node:worker_threads";
import * as unpdf from "unpdf";
let pdf, canvas;
parentPort.on("message", async ({ bytes, page, render }) => {
    try {
        if (bytes) {
            pdf = await unpdf.getDocumentProxy(bytes, { isEvalSupported: false, useSystemFonts: false, verbosity: 0 });
            parentPort.postMessage({ numPages: pdf.numPages });
            return;
        }
        const p = await pdf.getPage(page);
        const content = await p.getTextContent();
        const text = content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").slice(0, 2_000_000);
        let png;
        if (!text.trim() && render) {
            const viewport = p.getViewport({ scale: 1 });
            const scale = Math.min(1.5, 2000 / Math.max(viewport.width, viewport.height));
            if (!canvas) {
                // Loading the native canvas is not PDF work; the parent pauses the budget.
                parentPort.postMessage({ loading: true });
                try { canvas = await import("@napi-rs/canvas"); }
                finally { parentPort.postMessage({ loading: false }); }
            }
            png = await unpdf.renderPageAsImage(pdf, page, { scale, canvasImport: () => canvas });
        }
        parentPort.postMessage({ text, png });
    } catch (error) { parentPort.postMessage({ error: String(error.message ?? error) }); }
});
// Load the PDF library before reporting ready, so the parent's budget times only PDF work.
await unpdf.getResolvedPDFJS?.();
parentPort.postMessage({ ready: true });
