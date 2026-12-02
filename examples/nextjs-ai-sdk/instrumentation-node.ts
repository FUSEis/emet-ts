/** The app's own tracing, with Emet's processor next to whatever else it exports. */
import { OpenTelemetry } from "@ai-sdk/otel";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { registerTelemetry } from "ai";
import { configure, writeDeliveryFile } from "emet-sdk";

const provider = new NodeTracerProvider({
  spanProcessors: [
    // Without EMET_APPLICATION_KEY this logs "Emet is off" once and does nothing else
    configure({ serviceName: "spend-assistant", onDelivery: writeDeliveryFile(".emet/last-delivery.json") }),
    // ...the app's other processors, unchanged
  ],
});
provider.register();
registerTelemetry(new OpenTelemetry());
