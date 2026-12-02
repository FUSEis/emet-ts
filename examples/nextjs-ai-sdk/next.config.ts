import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// The repository root: the example uses the SDK built there, through "emet-sdk": "file:../.."
const root = fileURLToPath(new URL("../..", import.meta.url));

const config: NextConfig = { outputFileTracingRoot: root, turbopack: { root } };

export default config;
