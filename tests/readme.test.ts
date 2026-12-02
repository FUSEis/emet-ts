/** Type-checks every TypeScript block in the README against the SDK's source, so the documented code compiles. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// Inside the repository, so the blocks resolve "ai" and OpenTelemetry from its node_modules
const DIR = `${ROOT}node_modules/.cache/emet-readme/`;

// What the README's snippets take from the app around them
const APP = `import type { LanguageModel, ToolSet } from "ai";
import type { ReportResult } from "emet-sdk";
declare global {
  interface AppUser { teamExternalId: string; email: string }
  function currentUser(request: Request): Promise<AppUser>;
  const threads: { getForUser(user: AppUser, id: string): Promise<{ id: string }> };
  const model: LanguageModel;
  const tools: ToolSet;
  const message: string;
  const user: AppUser;
  const thread: { id: string };
  const HELD_REPLY: Response;
  const result: ReportResult;
}
export {};
`;
// An ambient module needs a file without imports; with one, it would only augment a module that must exist
const NEXT = `declare module "next/server" {
  export function after(task: () => unknown): void;
}
`;

const blocks = [...readFileSync(`${ROOT}README.md`, "utf8").matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");

/** A block as a module: a fragment that is not a module itself runs inside a function, as it would in an app. */
function asModule(block: string): string {
  if (/^export /m.test(block)) return block;
  const lines = block.split("\n");
  const imports = lines.filter((line) => line.startsWith("import "));
  const body = lines.filter((line) => !line.startsWith("import "));
  return `${imports.join("\n")}\nexport async function block() {\n${body.join("\n")}\n}\n`;
}

test("the README has TypeScript blocks", () => {
  expect(blocks.length).toBeGreaterThanOrEqual(4);
});

test("every TypeScript block in the README type-checks", () => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  writeFileSync(`${DIR}app.d.ts`, APP);
  writeFileSync(`${DIR}next.d.ts`, NEXT);
  for (const [index, block] of blocks.entries()) writeFileSync(`${DIR}block${index + 1}.ts`, asModule(block));
  writeFileSync(
    `${DIR}tsconfig.json`,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: "es2023",
        lib: ["es2023", "dom"],
        module: "nodenext",
        moduleResolution: "nodenext",
        types: ["node"],
        skipLibCheck: true,
        paths: { "emet-sdk": [`${ROOT}src/index.ts`] },
      },
      include: ["*.ts"],
    }),
  );
  let output = "";
  try {
    execFileSync(`${ROOT}node_modules/.bin/tsc`, ["-p", DIR], { encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    output = String((error as { stdout?: string }).stdout ?? error);
  }
  expect(output).toBe("");
}, 60_000);
