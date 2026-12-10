import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

import { build, type Message } from "esbuild";

import type { RuntimeBundle } from "./adapter.js";
import { createRequireBanner, licenseNoticesPlugin } from "./bundle-support.mjs";
import type { Diagnostic } from "./diagnostics.js";
import {
  PNP_RUNTIME_REQUIRED,
  pnpRuntimeGuardPlugin,
  sdkZodFallbackPlugin,
  withSdkSubpathAliases,
} from "./sdk-resolution.js";

export interface BundleOptions {
  /** Shim entry module source (imports the user entry + adapter shim). */
  source: string;
  /** Directory used to resolve imports in the shim source. */
  resolveDir: string;
  /** Module specifier overrides (workspace/self-hosted resolution). */
  alias?: Record<string, string>;
}

export interface BundledRuntime extends RuntimeBundle {
  /** Build-time findings about what was bundled, such as an HN109 Zod substitution. */
  diagnostics: Diagnostic[];
  /**
   * Every file on disk esbuild read into the bundle, as an absolute path, from
   * its metafile: the entry's imports, the runtime, node_modules. Modules
   * without a file (the stdin entry, a plugin's virtual module) are left out.
   * Undefined when esbuild returned no metafile: unknown, never "nothing".
   */
  inputs: string[] | undefined;
}

/**
 * A runtime bundle that needs Yarn's Plug'n'Play runtime, which this process
 * does not have: `diagnostic` is the HN504 to report, once per build.
 */
export class PnpRuntimeRequiredError extends Error {
  readonly diagnostic: Diagnostic;

  constructor(diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.name = "PnpRuntimeRequiredError";
    this.diagnostic = diagnostic;
  }
}

/**
 * HN504 for an esbuild failure that any PnP guard error is part of. Other
 * errors in the same failure, such as an import esbuild could not resolve
 * because the SDK's alias pointed into a zip, most often follow from the same
 * cause; the message counts them, and names the first, rather than hide that
 * there were any. Other guard errors are the same cause and are not counted.
 */
export function pnpRuntimeFailure(error: unknown): PnpRuntimeRequiredError | undefined {
  const errors = (error as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors)) return undefined;
  const guard = (message: Message) => message.detail === PNP_RUNTIME_REQUIRED;
  // The first in a stable order, so every target of one build reports the same.
  const [first] = (errors as Message[]).filter(guard).sort((a, b) => a.text.localeCompare(b.text));
  if (first === undefined) return undefined;
  const others = (errors as Message[]).filter((message) => !guard(message));
  const message =
    others.length === 0
      ? first.text
      : `${first.text.replace(/\.$/, "")} (and ${others.length} other error${others.length === 1 ? "" : "s"}, ` +
        `first: ${others[0]!.text}).`;
  return new PnpRuntimeRequiredError({
    code: "HN504",
    severity: "error",
    message,
    ...(first.notes[0] === undefined ? {} : { remediation: first.notes[0].text }),
  });
}

/**
 * Bundle the portable runtime + user handlers + adapter shim into one
 * dependency-free ESM module, duplicated per target so every output
 * directory stays independently distributable.
 *
 * Throws {@link PnpRuntimeRequiredError} when the bundle needs Yarn's
 * Plug'n'Play runtime and this process runs without it.
 */
export async function bundleRuntime(options: BundleOptions): Promise<BundledRuntime> {
  // Give esbuild the same canonical root used to match its output files and
  // collect license notices, including Windows short directory names.
  const resolveDir = await realpath(options.resolveDir);
  const diagnostics: Diagnostic[] = [];
  const result = await build({
    stdin: {
      contents: options.source,
      resolveDir,
      loader: "ts",
      sourcefile: SHIM_ENTRY_SOURCEFILE,
    },
    // Anchor esbuild's own bookkeeping to the project, not to wherever the CLI
    // was invoked. esbuild writes every module's path into a `// <path>` banner
    // relative to absWorkingDir, which defaults to process.cwd() -- so without
    // this the emitted bytes differ between `hooknostic build` run from the
    // repo root and the same build run from the config's own directory. That
    // makes "the committed artifact matches its source" a claim about where you
    // happened to stand, and a consumer's drift check reports staleness when
    // nothing is stale.
    absWorkingDir: resolveDir,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    write: false,
    // The input list only; it changes no emitted byte.
    metafile: true,
    outfile: "hooknostic-runtime.mjs",
    minify: false,
    legalComments: "eof",
    // The PnP guard first: it must refuse an unreadable module before any
    // other plugin reads around it.
    plugins: [
      pnpRuntimeGuardPlugin(),
      sdkZodFallbackPlugin((diagnostic) => diagnostics.push(diagnostic)),
      licenseNoticesPlugin(),
    ],
    logLevel: "silent",
    banner: {
      js:
        "// Generated by hooknostic — do not edit. Source: your plugin entry + @hooknostic runtime.\n" +
        createRequireBanner,
    },
    ...(options.alias ? { alias: withSdkSubpathAliases(options.alias) } : {}),
  }).catch((error: unknown) => {
    throw pnpRuntimeFailure(error) ?? error;
  });
  const code = result.outputFiles[0]?.text;
  if (code === undefined) throw new Error("esbuild produced no runtime bundle output");
  return { code, diagnostics, inputs: bundleInputs(result.metafile, resolveDir, SHIM_ENTRY_SOURCEFILE) };
}

/** The name esbuild gives the generated shim entry, which it reads from stdin. */
const SHIM_ENTRY_SOURCEFILE = "hooknostic-shim-entry.ts";

/**
 * The on-disk files of an esbuild metafile's inputs, absolute. Keys are paths
 * relative to `absWorkingDir`, with forward slashes. Some name no file: the
 * stdin entry, listed under its `sourcefile` (`stdinName`) or as `<stdin>`, and
 * a key with a namespace prefix (`ns:path`, two or more letters before the
 * colon, unlike a drive).
 */
export function bundleInputs(
  metafile: { inputs: Record<string, unknown> } | undefined,
  workingDir: string,
  stdinName?: string,
): string[] | undefined {
  // No metafile is no list: unknown, which a caller must not read as empty.
  if (metafile === undefined) return undefined;
  return Object.keys(metafile.inputs)
    .filter((key) => key !== "<stdin>" && key !== stdinName && !/^[A-Za-z][\w-]+:/.test(key))
    .map((key) => resolve(workingDir, key))
    .sort();
}

/**
 * The idiomatic ESM "am I the entry module?" guard, in both orderings:
 *
 *   if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
 *   if (process.argv[1] === fileURLToPath(import.meta.url)) main();
 *
 * A *comparison* between the two is required, not mere proximity: code that
 * reads both values for unrelated reasons (logging, path construction) must
 * not be reported. The filler between operand and operator therefore excludes
 * statement punctuation (`;{}`) so a match cannot span two statements, and
 * logical operators (`&|`) so it cannot span two operands of a larger
 * expression — `process.argv[1] !== undefined && import.meta.url…` is not a
 * main-module guard.
 *
 * This stays a regex deliberately: a structural check needs a JS parser, and
 * neither esbuild (no AST access) nor anything else in this package's
 * dependency tree provides one that the published CLI could carry. The
 * diagnostic is a warning, and the residual imprecision is a contrived
 * expression that compares the two values without guarding on the result.
 */
const OPERAND_GAP = "[^;{}&|]{0,80}";
const MAIN_MODULE_GUARD = new RegExp(
  [
    `import\\.meta\\.url${OPERAND_GAP}[!=]==?${OPERAND_GAP}process\\.argv\\[1\\]`,
    `process\\.argv\\[1\\]${OPERAND_GAP}[!=]==?${OPERAND_GAP}import\\.meta\\.url`,
  ].join("|"),
);

/**
 * True when a bundled module still carries a CLI main-module guard.
 *
 * Bundling collapses the whole import graph into one file, so both sides of
 * such a guard end up naming the *generated artifact*. A guard that was
 * dormant in the source — it only fired when the module was run directly —
 * therefore becomes unconditionally true inside the artifact, and its CLI
 * body runs on every hook dispatch. The shim has read the event payload by
 * then, so the body finds stdin already consumed; its side effects still
 * happen.
 *
 * This only misfires in artifacts the harness *executes*
 * (`shimExecution: "command"`); one the harness imports keeps `process.argv[1]`
 * pointed at the harness's own entry, so the guard stays false.
 */
export function bundleHasMainModuleGuard(code: string): boolean {
  return MAIN_MODULE_GUARD.test(code);
}
