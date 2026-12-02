import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = resolve(packageRoot, "../..");
const repositoryBlob = "https://github.com/agentiumOS/agentium/blob/main/";

function markdownUnder(directory: string): string[] {
  const absolute = join(packageRoot, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute)
    .flatMap((name) => {
      const path = join(directory, name);
      if (statSync(join(packageRoot, path)).isDirectory()) return markdownUnder(path);
      return name.endsWith(".md") ? [path] : [];
    })
    .sort();
}

const pages = markdownUnder("docs");
/** Pages whose TypeScript examples must compile against the current source. */
const exampleDocuments = ["README.md", "MIGRATION.md", ...pages];
/** Every shipped page whose links must resolve. */
const linkedDocuments = [...exampleDocuments, "CONVERSATIONAL-RUNS.md", "DEPENDABILITY.md", "EXECUTION-GRAPHS.md"];

const read = (path: string) => readFileSync(path, "utf8");
/** Replace fenced code with blank lines so headings and links inside code are ignored and line numbers stay correct. */
const prose = (text: string) => text.replace(/^```[\s\S]*?^```/gm, (block) => block.replace(/[^\n]/g, ""));

interface CodeBlock {
  document: string;
  line: number;
  code: string;
}

function codeBlocks(document: string): CodeBlock[] {
  const lines = read(join(packageRoot, document)).split("\n");
  const blocks: CodeBlock[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].startsWith("```")) continue;
    const end = lines.findIndex((line, next) => next > index && line.startsWith("```"));
    if (end === -1) throw new Error(`${document}:${index + 1}: unterminated code fence`);
    const fence = /^```(ts|typescript)(?:\s+(.*))?$/.exec(lines[index]);
    if (fence && !fence[2]?.split(/\s+/).includes("nocheck"))
      blocks.push({ document, line: index + 2, code: lines.slice(index + 1, end).join("\n") });
    index = end;
  }
  return blocks;
}

function links(document: string): { target: string; line: number }[] {
  const text = prose(read(join(packageRoot, document)));
  return [...text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => ({
    target: match[1],
    line: text.slice(0, match.index).split("\n").length,
  }));
}

/** GitHub heading anchors, including -1, -2 suffixes for repeated headings. */
function anchors(path: string): Set<string> {
  const seen = new Map<string, number>();
  const result = new Set<string>();
  for (const [, heading] of prose(read(path)).matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const slug = heading
      .toLowerCase()
      .replace(/<[^>]+>/g, "")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    result.add(count ? `${slug}-${count}` : slug);
  }
  return result;
}

function shippedPaths(): string[] {
  const manifest = JSON.parse(read(join(packageRoot, "package.json"))) as { files: string[] };
  // npm always ships the package README.
  return ["README.md", ...manifest.files];
}
const isShipped = (path: string, shipped: string[]) =>
  shipped.some((entry) => path === entry || path.startsWith(entry + sep));

/** Ambient application dependencies that examples reference without defining. */
const prelude = `
declare const model: import("@agentium/core").ModelProvider;
declare const criticModel: import("@agentium/core").ModelProvider;
declare const summaryModel: import("@agentium/core").ModelProvider;
declare const records: { read(id: string): Promise<string> };
declare const verifiedTenant: string;
declare const verifiedActor: string;
declare const identity: import("@agentium/harness").HarnessIdentity;
declare const sessionId: string;
declare const conversationId: string;
declare const hostPolicy: import("@agentium/core").ExecutionPolicy;
declare const agent: import("@agentium/core").Agent;
declare const agentConfig: import("@agentium/core").AgentConfig;
declare const driver: import("@agentium/harness").ExecutionDriver;
declare const completionPolicy: import("@agentium/harness").CompletionPolicy;
declare const runtimeConfig: import("@agentium/harness").HarnessRuntimeConfig;
declare const sessionStore: import("@agentium/harness").HarnessSessionStore;
declare const archive: import("@agentium/harness").HistoryArchive;
declare const lookup: import("@agentium/core").ToolDef;
declare const sendEmail: import("@agentium/core").ToolDef;
declare const customAbility: (options: { service: unknown }) => import("@agentium/harness").LocalAbilityUse;
declare const service: unknown;
declare const notesService: { read(query: string, userId?: string): Promise<string> };
declare const host: {
  canRead(tenantId: string | undefined, userId: string | undefined, uri: string): Promise<boolean>;
  connectMCP(
    ctx: import("@agentium/core").RunContext,
  ): Promise<import("@agentium/harness").MCPResourceClient & { close(): Promise<void> }>;
  authenticate(request: unknown): Promise<{ tenantId: string; userId: string }>;
  reviewer: { decide(request: import("@agentium/core").ApprovalRequest): Promise<boolean> };
};
declare const request: unknown;
declare const handle: import("@agentium/harness").RunHandle;
declare function render(event: import("@agentium/harness").HarnessEvent): void;
declare function renderActivity(event: import("@agentium/harness").HarnessEvent): void;
declare function showQuestion(question: import("@agentium/core").InputRequest): void;
declare const requestIdFromForm: string;
declare const userAnswer: string;
declare const userClosedTab: Promise<void>;
`;

function compilerOptions(): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts"],
    types: ["node"],
    typeRoots: [join(repoRoot, "node_modules", "@types")],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    // Check against this package's current source. Other packages resolve through their
    // workspace symlinks and built declarations, as they do when the harness itself compiles.
    paths: {
      "@agentium/harness": [join(packageRoot, "src", "index.ts")],
      "@agentium/harness/testing": [join(packageRoot, "src", "testing.ts")],
    },
  };
}

describe("harness documentation", () => {
  it("ships every guide and reference page", () => {
    expect(pages.length).toBeGreaterThan(0);
    const shipped = shippedPaths();
    expect(linkedDocuments.filter((document) => !isShipped(document, shipped))).toEqual([]);
  });

  it("keeps every relative and repository link, including anchors, resolvable", () => {
    const shipped = shippedPaths();
    const broken: string[] = [];
    for (const document of linkedDocuments) {
      const source = join(packageRoot, document);
      for (const { target, line } of links(document)) {
        const where = `${document}:${line} -> ${target}`;
        const [path, anchor] = target.split("#");
        let absolute: string;
        if (target.startsWith(repositoryBlob)) absolute = join(repoRoot, path.slice(repositoryBlob.length));
        else if (/^[a-z]+:/i.test(target)) continue;
        else {
          absolute = path ? resolve(dirname(source), path) : source;
          const inside = relative(packageRoot, absolute);
          if (existsSync(absolute) && (inside.startsWith("..") || !isShipped(inside, shipped)))
            broken.push(`${where} (not shipped in the npm package; use a ${repositoryBlob} link)`);
        }
        if (!existsSync(absolute)) broken.push(`${where} (missing)`);
        else if (anchor && absolute.endsWith(".md") && !anchors(absolute).has(anchor))
          broken.push(`${where} (no such heading)`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("type-checks every TypeScript example against the current source", () => {
    const blocks = exampleDocuments.flatMap(codeBlocks);
    expect(blocks.length).toBeGreaterThan(20);
    const virtualRoot = join(packageRoot, "__docs_examples__");
    const files = new Map<string, string>([[join(virtualRoot, "prelude.d.ts"), prelude]]);
    const origins = new Map<string, CodeBlock>();
    blocks.forEach((block, index) => {
      const name = join(virtualRoot, `${block.document.replace(/[^a-zA-Z0-9]+/g, "-")}-${index}.ts`);
      // Each block is its own module so examples can reuse names.
      files.set(name, `${block.code}\nexport {};\n`);
      origins.set(name, block);
    });
    const options = compilerOptions();
    const host = ts.createCompilerHost(options, true);
    const getSourceFile = host.getSourceFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    const readFile = host.readFile.bind(host);
    host.fileExists = (name) => files.has(name) || fileExists(name);
    host.readFile = (name) => files.get(name) ?? readFile(name);
    host.getSourceFile = (name, version, onError, create) => {
      const text = files.get(name);
      return text === undefined
        ? getSourceFile(name, version, onError, create)
        : ts.createSourceFile(name, text, version);
    };
    const program = ts.createProgram({ rootNames: [...files.keys()], options, host });
    const failures: string[] = [];
    for (const [name, block] of origins) {
      const source = program.getSourceFile(name)!;
      // Only the examples are checked; imported package sources are compiled by their own tsconfig.
      for (const diagnostic of [
        ...program.getSyntacticDiagnostics(source),
        ...program.getSemanticDiagnostics(source),
      ]) {
        const { line } = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
        failures.push(
          `${block.document}:${block.line + line}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`,
        );
      }
    }
    expect(failures).toEqual([]);
  }, 30_000);
});
