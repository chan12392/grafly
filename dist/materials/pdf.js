import { Worker } from "node:worker_threads";

const BUDGET_ERROR = "PDF extraction exceeded its time budget";
/** Library loading (worker startup, the native canvas) on a busy machine has its own allowance. */
const LOAD_MS = 30000;
/** PDF parsing/rendering has a shared ten-second budget, independent of model requests
 * and of library loading. */
export async function openPdf(bytes, budgetMs = 10000) {
    const worker = new Worker(new URL("./pdf-worker.js", import.meta.url), {
        execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let remaining = budgetMs, closed = false;
    worker.on("error", () => {});
    worker.on("exit", () => { closed = true; });
    const ready = new Promise((resolve, reject) => {
        const done = (error) => { clearTimeout(timer); worker.off("message", receive); worker.off("exit", exited); error ? reject(error) : resolve(); };
        const receive = (value) => { if (value?.ready) done(); };
        const exited = () => done(new Error("PDF worker exited"));
        const timer = setTimeout(() => done(new Error("PDF worker did not start in time")), LOAD_MS);
        worker.on("message", receive); worker.once("exit", exited);
    });
    const request = message => new Promise((resolve, reject) => {
        if (closed || remaining <= 0) { reject(new Error(BUDGET_ERROR)); return; }
        let started = performance.now(), timer;
        const spend = () => { if (started !== null) remaining -= performance.now() - started; started = null; };
        const arm = (ms, reason) => {
            clearTimeout(timer);
            timer = setTimeout(() => { closed = true; finish(new Error(reason)); void worker.terminate(); }, Math.max(0, ms));
        };
        const finish = (error, value) => {
            clearTimeout(timer);
            worker.off("message", receive); worker.off("error", fail); worker.off("exit", exited);
            spend();
            if (error) reject(error); else resolve(value);
        };
        const receive = value => {
            if (value.loading === true) { spend(); arm(LOAD_MS, "PDF renderer did not load in time"); return; }
            if (value.loading === false) { started = performance.now(); arm(remaining, BUDGET_ERROR); return; }
            finish(value.error ? new Error(value.error) : null, value);
        };
        const fail = error => finish(error);
        const exited = () => finish(new Error("PDF worker exited"));
        arm(remaining, BUDGET_ERROR);
        worker.on("message", receive); worker.once("error", fail); worker.once("exit", exited);
        worker.postMessage(message);
    });
    try {
        await ready;
        const { numPages } = await request({ bytes: new Uint8Array(bytes) });
        return { numPages, readPage: (page, render) => request({ page, render }), close: () => worker.terminate() };
    } catch (error) { await worker.terminate(); throw error; }
}
