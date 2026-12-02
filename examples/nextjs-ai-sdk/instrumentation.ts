/** Next.js runs register() once when the server starts. Tracing is set up for the Node.js runtime only. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") await import("./instrumentation-node");
}
