import type {
  AgentPluginComponentId,
  AgentPluginComponentSupport,
  AgentPluginHookEvent,
  AgentPluginPackageV1_1,
  AgentPluginProjectionProfile,
  AgentPluginProjector,
  ProjectComponents,
  SkillPolicyFileProjector,
} from "@hooknostic/agent-plugin";
import type { StandardSessionPlan } from "@hooknostic/runtime";
import type {
  CapabilityId,
  Effect,
  EventFieldId,
  FileCodec,
  FileShapes,
  HookEvent,
  HookResult,
  RuntimePolicy,
  ShellCodec,
  ShellDialect,
  ShellShapes,
  SupportLevel,
  TargetConfig,
  ToolInvocation,
} from "@hooknostic/sdk";

import type { Diagnostic } from "./diagnostics.js";
import type { HookIR, PluginIR } from "./ir.js";
import type { HookProjectIntegration, ProjectIntegration } from "./project-files.js";

export interface ProjectComponentOptions {
  /** Policies actually applied to discovered copies, including copies emitted by other targets. */
  invocationPolicies?: Readonly<Record<string, boolean>>;
  /** Effective startup timeout per MCP server for this target. */
  mcpStartupTimeoutMs?: Readonly<Record<string, number>>;
  /** Stdio cwd overrides already validated as contained by the project root. */
  mcpProjectCwdServers?: readonly string[];
  /** Remote servers whose override turns OAuth auto-detection off (`oauth: false`). */
  mcpOAuthDisabledServers?: readonly string[];
  /** Ambient variable names declared for MCP servers from an Agent Plugin package source. */
  mcpEnvironment?: Readonly<Record<string, readonly string[]>>;
  /**
   * `projectComponentProfiles` resolved against the target's version range.
   * An integrator reports a deviation only when its cell here declares it, so
   * the resolution core reports is the one that gates the check.
   */
  support?: Readonly<Partial<Record<AgentPluginComponentId, AgentPluginComponentSupport>>>;
}

/**
 * What a harness stated about a tool call outside the call's own name and
 * input, already reduced to portable terms by the adapter that heard it.
 */
export interface ReportedToolFacts {
  /** The grammar family of the shell the harness said it runs (ADR-0029). */
  shellDialect?: ShellDialect;
  /**
   * The MCP server and tool the harness named for the call outside its tool
   * name, as it registered them (ADR-0032). Only an adapter whose
   * `mcpIdentity` source is `statement` applies it, and only to an MCP tool.
   */
  mcp?: { server: string; tool: string };
  /**
   * The directory the harness stated the call executes in, outside the call's
   * input (ADR-0045), where the adapter established that it is the call's. Only
   * an adapter whose `toolCwd` source is `envelope` applies it, and only where
   * the version range it classifies for rates `tool.cwd`.
   */
  cwd?: string;
  /**
   * The directory the harness reported for the event, its `session.cwd`. An
   * adapter whose input-backed `tool.cwd` depends on the executor's path
   * convention reads that convention from it (ADR-0045).
   */
  eventDirectory?: string;
}

/**
 * Where an adapter's `tool.cwd` comes from, or why it is absent (ADR-0045).
 * Whether one call carries it is per call; whether a target can produce it at
 * all is its field rating (`tool.before.tool.cwd` and the others, ADR-0027).
 * `inspect` and the generated support page print this, and the contract suite
 * and `hooknostic dispatch` hold the classifier to it.
 */
export interface ToolCwdSupport {
  /**
   * `input`: derived from the tool's own input, so re-derived after a
   * rewrite. `envelope`: the harness states it beside the call, so a test
   * may state it where the target rates it, and a rewrite drops it.
   * `none`: never set.
   */
  readonly source: "input" | "envelope" | "none";
  /**
   * For `input`: the derivation the shim hands `dispatch()` as `toolCwd`, so
   * `hooknostic dispatch` re-derives it after a rewrite as the shim does.
   */
  readonly fromInput?: (nativeName: string, input: unknown, eventDirectory: string) => string | undefined;
  /**
   * For `envelope`: the stated directory is read from the same payload field
   * as `session.cwd`, so where the event carries it the two are equal.
   * `hooknostic dispatch` refuses a test that states them differently, and
   * gives one that omits `session.cwd` the stated directory there.
   */
  readonly sameAsSessionCwd?: boolean;
  /** When a hook gets it on this target, when it does not, and why. */
  readonly rationale: string;
  /** Repo-relative evidence path. */
  readonly evidence: string;
}

/** The tool-scoped events a harness can state an MCP identity on. */
export type McpIdentityEvent = "tool.before" | "tool.after" | "tool.error";

/**
 * Where an adapter's `tool.mcp` split comes from, or why it is absent
 * (ADR-0032). Like the shell dialect it varies per call, so it is declared
 * rather than rated: `inspect` prints it, and the contract suite and
 * `hooknostic dispatch` hold stated identities to it.
 */
export interface McpIdentitySupport {
  /**
   * `name`: parsed from the native tool name. `statement`: the harness states
   * it outside the name, on `events` only. `none`: never set.
   */
  readonly source: "name" | "statement" | "none";
  /** For `statement`: the events whose payload states it. */
  readonly events?: readonly McpIdentityEvent[];
  /**
   * For `statement`: the harness versions whose evidence establishes it. A
   * target whose range is not within it is treated as stating nothing.
   */
  readonly range?: string;
  /** When a hook gets the split on this target, when it does not, and why. */
  readonly rationale: string;
  /** Repo-relative evidence path. */
  readonly evidence: string;
}

/**
 * How an adapter establishes `tool.shell.dialect`, or why it cannot (ADR-0029).
 * Whether a call carries one depends on the call and its host, which no
 * capability matrix can hold, so this is the adapter's standing answer:
 * `inspect` prints it, the generated support page lists it, and the contract
 * suite holds the adapter's tables and classifier to the source it names.
 */
export interface ShellDialectSupport {
  /**
   * `tool`: a shape table entry pins it. `statement`: the adapter hears the
   * harness state its shell and maps the name. `none`: never set.
   */
  readonly source: "tool" | "statement" | "none";
  /** When a hook gets a dialect on this target, when it does not, and why. */
  readonly rationale: string;
  /** Repo-relative evidence path. */
  readonly evidence: string;
}

/** A configured build target: config entry keyed by adapter/target id. */
export interface TargetSpec {
  id: string;
  /** Requested harness version range (never the locally installed version). */
  version: string;
  delivery: "package" | "project";
  output: string;
  /** npm coordinate for this target's output; see `TargetConfig.npmName`. */
  npmName?: string;
  /** Skill naming on a flat skill namespace; see `TargetConfig.skillNames`. */
  skillNames?: "qualified" | "authored";
}

export function targetSpecFromConfig(id: string, target: TargetConfig): TargetSpec {
  if (target.format) throw new Error(`Target "${id}" is a package format, not a native adapter.`);
  return {
    id,
    version: target.version,
    delivery: target.delivery,
    output: target.output,
    ...(target.npmName === undefined ? {} : { npmName: target.npmName }),
    ...(target.skillNames === undefined ? {} : { skillNames: target.skillNames }),
  };
}

/**
 * What establishes one rating (ADR-0043). A record names one of the
 * same profile's `validatedOn` records by its `id`; a scenario names an entry
 * of the scenario registry whose drive exercises the cell on this harness.
 * When present, `describeAdapterContract` checks that exactly one record has
 * that id, that it is not a playback record (cite the scenario instead), that
 * its artifact exists, and that its version is inside the profile's range. Or
 * it checks that the scenario exists, is not declared inconclusive for this
 * harness, and covers the cell, or for an event field the event's observe
 * cell.
 */
export type CapabilityEvidence = { readonly record: string } | { readonly scenario: string };

/**
 * One capability's support on a target range. Non-exact levels must carry a
 * rationale, enforced by `describeAdapterContract` in `@hooknostic/testkit` --
 * which every shipped adapter runs, and which a third-party adapter should.
 */
export interface CapabilityEntry {
  level: SupportLevel;
  rationale?: string;
  /**
   * What establishes this rating (ADR-0043). Optional until the policy's gate
   * (decision 4), which requires it only on ratings above `unsupported`.
   */
  evidence?: readonly CapabilityEvidence[];
}

/** Capabilities absent from the matrix are `unsupported`. */
export type CapabilityMatrix = Partial<Record<CapabilityId, CapabilityEntry>>;

/**
 * How faithfully a target's decoder produces each optional event field
 * (ADR-0027): `exact` when the native event carries it, a lower level with a
 * rationale when the adapter derives it. A field absent from the matrix is
 * never produced. Contract-audited against the adapter's fixtures.
 */
export type FieldMatrix = Partial<Record<EventFieldId, FieldEntry>>;

/** One event field's rating on a target range (ADR-0027). */
export interface FieldEntry extends CapabilityEntry {
  /**
   * For a rated `model.id` or `model.provider` (ADR-0049, decision 7): the
   * native sources whose own payload fills it on this range, each named as
   * the decoder emits it in `harness.nativeEvent`. The decoder fills the field
   * from these only, `hooknostic dispatch` refuses a stated model whose named
   * native event is not one of them, and `inspect` prints them. Required on
   * every rated model field, and only there (the contract suite).
   */
  sources?: readonly string[];
  /**
   * The builds of its profile this rating holds for, where narrower than the
   * profile's range (ADR-0049: a model rating needs a retained payload of a
   * build in its range). A target resolves the field only where every build it
   * reaches in this profile is shown to be within it; elsewhere, an explicit
   * prerelease target the resolver cannot prove included, the field is
   * unrated. The profile's capabilities and other fields keep its full range.
   */
  range?: string;
}

/**
 * Per-harness version metadata: the single source the rest of the repository
 * derives its version literals from. Profiles record what was *validated*;
 * this records what is *recommended* and what the tests exercise.
 * Contract-audited by `describeAdapterContract` (recommendedRange must be a
 * subset of profile coverage, referenceVersion must be a captured build, and
 * fixtureDir must match the adapter's fixture directory basename).
 */
export interface HarnessMetadata {
  /** Human name for docs and generated tables, e.g. "Claude Code". */
  readonly displayName: string;
  /**
   * The range this project recommends consumers target. Deliberately allowed
   * to be narrower than the widest validated profile range.
   */
  readonly recommendedRange: string;
  /** Basename of the adapter's fixture directory, e.g. "2.1". */
  readonly fixtureDir: string;
  /**
   * The exact harness build tests pass as `InvocationContext.harnessVersion`.
   * Must satisfy `recommendedRange` and appear as a `captured` validation
   * record in some profile.
   */
  readonly referenceVersion: string;
  /** For one of an adapter's `harnessFamilies`: which builds belong to it. */
  readonly family?: HarnessFamilyIdentity;
}

/**
 * Which harness builds belong to one family of a multi-family adapter,
 * whatever has been validated: identity, not support. `doctor` uses it to name
 * the family an installed build belongs to; capability resolution never reads
 * it, and `recommendedRange` stays the range to target.
 */
export interface HarnessFamilyIdentity {
  /** Every build of the family, validated or not. Contains `recommendedRange`. */
  readonly builds: string;
  /**
   * Other families whose builds are established not to run plugin modules
   * this family's targets generate. A family missing here has no evidence
   * either way, and doctor reports only that the families differ.
   */
  readonly artifactDoesNotRunOn?: readonly HarnessFamilyIncompatibility[];
}

/**
 * What is established about another family's builds and this family's
 * generated plugin modules. Doctor prints `statement` with the consequences
 * that apply to the configured target: `hooks` when the configuration has an
 * `entry` (a compiled hook plugin), `components` when the target receives the
 * configuration's components, which may or may not be registered through a
 * generated plugin. A target where neither applies gets no claim.
 */
export interface HarnessFamilyIncompatibility {
  /** The other family's `displayName`. */
  readonly family: string;
  /** The established fact, naming its source. */
  readonly statement: string;
  /** Its consequence for a target with a compiled hook plugin. */
  readonly hooks: string;
  /** Its consequence for a target with components. */
  readonly components?: string;
  readonly method: ValidationMethod;
  /** Repository path or vendor URL the statement rests on. */
  readonly evidence: string;
}

/**
 * How a validation fact was established. Mirrors the provenance classes the
 * capture discipline records (see `.agents/skills/harness-capture/SKILL.md`);
 * `router-log` is the carved exception for shapes observed one level below
 * the hook boundary.
 */
export type ValidationMethod =
  "captured" | "live-probe" | "schema-derived" | "type-derived" | "doc-derived" | "router-log";

/** One validation event: which build, when, how, and what it established. */
export interface ValidationRecord {
  /**
   * A stable name a rating's `evidence` cites (ADR-0043), unique
   * within its profile. Artifact and version do not identify a record: one
   * session's capture often has several. Never set on the rolling
   * scheduled-playback record, which automation rewrites (ADR-0009); a
   * rating cites the playback scenario instead.
   */
  readonly id?: string;
  /** Exact harness version, e.g. "2.1.250". */
  readonly version: string;
  /** ISO date (yyyy-mm-dd) of the validation session. */
  readonly date: string;
  readonly method: ValidationMethod;
  /** Repo-relative evidence path, e.g. "fixtures/claude/2.1". */
  readonly artifact?: string;
  /** What this run established, one line. */
  readonly what: string;
}

/**
 * Capability support is a function of harness *and version*. Adapters encode
 * it as data — versioned profiles — rather than scattering version checks.
 */
export interface CapabilityProfile {
  /** Semver range of native harness versions this matrix was validated for. */
  range: string;
  matrix: CapabilityMatrix;
  /** Optional event field ratings; absent means no field is produced (ADR-0027). */
  fields?: FieldMatrix;
  /** Provenance: structured validation events, not prose. */
  source: {
    date: string;
    validatedOn: readonly ValidationRecord[];
    /** Non-version notes that are not validation events (e.g. doc URLs). */
    notes?: readonly string[];
  };
}

export interface CapabilityResolutionResult {
  matrix?: CapabilityMatrix;
  /** Field ratings resolved like `matrix`; present whenever `matrix` is. */
  fields?: FieldMatrix;
  /** Profiles that intersected the requested range, in declaration order. */
  profilesUsed: CapabilityProfile[];
  diagnostics: Diagnostic[];
}

export interface DetectionResult {
  installed: boolean;
  version?: string;
  detail?: string;
}

/**
 * A generated file. `path` is a POSIX-style relative path inside the target's
 * output directory: no absolute paths, no backslashes, no `.`/`..`/empty
 * segments, unique within the artifact set (enforced by the build pipeline as
 * HN301 before anything is staged). `executable` requests mode 0o755 on POSIX
 * filesystems.
 */
export interface GeneratedArtifact {
  path: string;
  contents: string | Uint8Array;
  /** Permission bits to preserve for copied package files. */
  mode?: number;
  executable?: boolean;
}

/** The bundled portable runtime + user handlers, duplicated per target. */
export interface RuntimeBundle {
  /** Self-contained ESM source of the dispatch bundle. */
  code: string;
}

/** Effective build-wide inputs adapters may translate into native manifests. */
export interface AdapterCompileOptions {
  runtime: Required<RuntimePolicy>;
  /**
   * Hands the build a warning about what this compile emitted, decided where
   * the generator decides it, never by reading the artifacts back. The build
   * stamps the target and the severity: a generator cannot raise an error
   * here (it throws, which the build reports as HN301), and no `components.*`
   * or `compatibility` setting changes what it reports. Absent outside a
   * build, as in the contract suite and playback.
   */
  warn?(diagnostic: AdapterCompileWarning): void;
}

/** A compile warning before the build stamps it (see {@link AdapterCompileOptions.warn}). */
export type AdapterCompileWarning = Omit<Diagnostic, "severity" | "target">;

/** Per-invocation context handed to runtime decode/apply. */
export interface InvocationContext {
  targetId: string;
  harnessVersion?: string;
  /**
   * The target's harness version range, where the caller has one (`hooknostic
   * dispatch` does). An adapter whose native encoding differs between version
   * lines reads it here; a generated shim settles the same question at build
   * time from `ShimEntryOptions.targetRange` instead, because it carries no
   * semver library.
   */
  targetRange?: string;
}

export interface NativeHookResult {
  /** JSON-serializable native response body, when the protocol uses one. */
  body?: unknown;
  /** Process exit code for command-hook protocols. */
  exitCode?: number;
  /** Text for stderr, e.g. native blocking-reason channels. */
  stderr?: string;
  /**
   * Plain text for stdout, for a native channel that reads stdout as text
   * rather than as a JSON body (Claude's PreCompact). Never set beside `body`.
   */
  stdout?: string;
}

export interface RuntimeAdapter {
  /**
   * Decode a native payload. `nativeEventName` is the event the harness
   * registered the entry for; most adapters ignore it, while a harness whose
   * camelCase payload omits its own event name requires the caller to supply
   * it. A payload that states its event still wins over the hint.
   *
   * One hint is portable rather than native: OpenCode 2.x registers its
   * `compaction` callback for `model.request.before` hooks as well as
   * `context.compact.before` ones, so `"model.request.before"` given for a
   * `compaction` payload decodes it as that event, as the shim does for such a
   * hook (its `model` then follows that event's sources, ADR-0049). Without it
   * the payload decodes as `context.compact.before`.
   */
  decode(nativeEvent: unknown, invocation: InvocationContext, nativeEventName?: string): Promise<HookEvent>;
  apply(result: HookResult, nativeEvent: unknown, invocation: InvocationContext): Promise<NativeHookResult>;
  /**
   * Target constraints shared by portable dispatch and the generated shim.
   * Runs after portable validation and shell lowering, before event mutation.
   * A rejection reason becomes HN401 under onHookError; undefined accepts.
   * Checks requiring a live native object remain in the shim.
   */
  validateEffect?(effect: Effect, event: HookEvent): string | undefined;
  /**
   * The native payload a portable event stands for when it carries none
   * (`raw` null or undefined, as `hooknostic dispatch` leaves it; ADR-0023):
   * built once from a copy of the event before dispatch, so it holds the
   * tool's original input and output, and given to validateEffect (as the
   * event's `raw`) and apply in the payload's place. Hooks never see it.
   * Absent, both receive `raw` exactly as the event has it.
   */
  nativeStandIn?(event: HookEvent): unknown;
}

/** Build-time inputs for generating a target's shim entry module source. */
export interface ShimEntryOptions {
  targetId?: string;
  /** Import path of the user's plugin entry module (POSIX separators). */
  entryImportPath: string;
  /** Resolved capability levels for the target range. */
  capabilities: Partial<Record<CapabilityId, SupportLevel>>;
  /** Target compatibility floor used for policy-aware runtime detection. */
  minimumCapabilityLevel: SupportLevel;
  /** Effective runtime policy. */
  policy: {
    onHookError: "continue" | "block";
    timeoutMs: number;
    contextCharLimit: number;
    notifyCharLimit: number;
  };
  harnessVersion?: string;
  /**
   * The target's requested harness version range. The shim cannot check a
   * range at run time without bundling a semver library, so an adapter whose
   * decoding differs between version lines settles it here, at build time.
   */
  targetRange?: string;
  /**
   * POSIX path from the runtime artifact's directory to the Agent Plugin root,
   * when the build has one for this target. The entry resolves it against its
   * own `import.meta.url` and passes the result to the shim as `pluginRoot`,
   * which dispatch surfaces as `ctx.plugin.root` (ADR-0020).
   */
  pluginRootOffset?: string;
  /**
   * The hooks of the plugin IR the build then hands to `compile`. An adapter
   * whose generated entries and shim must agree on a build-time decision
   * about the plugin's hooks (a wait one budgets and the other makes, as in
   * ADR-0039's amendment) settles it from these in both places. A caller
   * that bundles a shim without an IR passes none, and such an adapter then
   * takes the decision as not made.
   */
  hooks?: readonly HookIR[];
}

export interface DirectPackageInventory {
  /** Compiler-owned paths, never candidates for portable commands. */
  nativeFiles?: ReadonlySet<string>;
  /** Only for preflight or a diagnostic dry run that skipped materializers. */
  deferredRoots?: readonly string[];
}

/** Coexistence needs its own evidence, independently for each route. */
export interface NativeCompanionProfile {
  readonly events: readonly HookIR["event"][];
  readonly registration: string;
  readonly validatedOn: DirectAgentPluginProfile["validatedOn"];
  /** Known conflicts, reported only for the affected native event. */
  readonly conflicts?: Partial<Record<HookIR["event"], string>>;
}

/** Direct consumption of an unchanged package. Native capabilities, native
 * projections and the scheduled playback record cannot establish this route.
 * Each record covers one exact build, under the stated conditions only. */
export interface DirectAgentPluginProfile {
  readonly specVersion: "1.1.0";
  readonly scope: string;
  readonly validatedOn: readonly (ValidationRecord & { id: string; method: "live-probe"; artifact: string })[];
  /** All valid results for each listed event, including cross-plugin composition. */
  readonly events: readonly AgentPluginHookEvent[];
  /** A narrower route for groups generated by this build. Never use it
   * for opaque commands, even when re-importing identical package bytes. */
  readonly generatedOnly?: {
    readonly events: readonly AgentPluginHookEvent[];
    readonly capabilities: readonly CapabilityId[];
    readonly fields: readonly EventFieldId[];
    readonly scope: string;
    readonly validatedOn: DirectAgentPluginProfile["validatedOn"];
  };
  /** Disjoint cases for the portable events after exclusions and the native
   * chain after target selection. Both sets must fit one case, including
   * its required events. Never combine dispatchers or evidence across cases. */
  readonly nativeCompanions?: readonly (NativeCompanionProfile & {
    readonly portableEvents: readonly AgentPluginHookEvent[];
    readonly requires?: AgentPluginHookEvent;
    /** Every listed event must occur in the selected native chain. */
    readonly requiresNative?: readonly HookIR["event"][];
    /** Additional behavior specific to this combination. */
    readonly scope?: string;
  })[];
  /** Other limits of this route, checked against the final package. */
  problems(source: AgentPluginPackageV1_1, inventory: DirectPackageInventory): string[];
}

export const SESSION_BRIDGE_EVENTS = ["SessionStart", "Stop"] as const;
export type SessionBridgeEvent = (typeof SESSION_BRIDGE_EVENTS)[number];
export type SessionBridgePlans = Partial<Record<SessionBridgeEvent, StandardSessionPlan>>;

export interface SessionBridgeProfile {
  readonly scope: string;
  readonly validatedOn: DirectAgentPluginProfile["validatedOn"];
  readonly nativeCompanion?: NativeCompanionProfile;
}

/** A native wrapper around an isolated, validated 1.1 package. Its proof is
 * independent of both native hook ratings and direct package consumption.
 * Each event must work alone and alongside the other advertised events. */
export interface AgentPluginSessionBridge {
  readonly specVersion: "1.1.0";
  readonly scope: string;
  /** One enabled installation can suppress another of the same name.
   * A package build cannot verify the recipient's other installations. */
  readonly requiresUniquePluginName?: true;
  readonly events: Readonly<Partial<Record<SessionBridgeEvent, SessionBridgeProfile>>>;
  /** Observed failures of native translation. Explanations only: these
   * records must never contribute to a route's positive evidence. */
  readonly counterexamples?: Readonly<
    Partial<Record<AgentPluginHookEvent, { rationale: string; validatedOn: DirectAgentPluginProfile["validatedOn"] }>>
  >;
  /** Relative directory in the wrapper, invisible to native hook discovery. */
  readonly packageRoot: string;
  problems(source: AgentPluginPackageV1_1, deferredRoots: readonly string[]): string[];
  entry(plans: SessionBridgePlans): string;
  compile(
    manifest: AgentPluginPackageV1_1["manifest"],
    timeoutSeconds: Partial<Record<SessionBridgeEvent, number>>,
    bundle: RuntimeBundle,
    /** The complete output of the native compiler when the entry also targets this package. */
    native?: readonly GeneratedArtifact[],
  ): GeneratedArtifact[];
}

export interface HarnessAdapter {
  readonly id: string;
  readonly adapterVersion: string;
  /** Select a complete implementation from the configured range, never PATH. */
  resolveTarget?(target: TargetSpec): TargetAdapterResolution;
  /** Independently maintained families; omitted for single-family adapters. */
  readonly harnessFamilies?: readonly HarnessMetadata[];
  projectComponentProfiles?: readonly AgentPluginProjectionProfile[];
  /** Adapter-owned native edits composed for targets sharing a project skill directory. */
  skillInvocationPolicy?: {
    destination: string;
    /** Captured alternate native discovery directories, relative to project ancestors. */
    discoveryDirectories?: readonly string[];
    projectFiles: SkillPolicyFileProjector;
  };
  projectPaths?: readonly string[];
  /**
   * Native project paths the harness reads from the root checkout, never from
   * the linked git worktree a session runs in. Project integration that
   * writes one of them into a linked worktree warns HN107. Declared only from
   * captured evidence: absence means "not captured", not "read in place".
   */
  rootCheckoutProjectPaths?: readonly string[];
  projectComponents?(
    source: ProjectComponents,
    root: string,
    output: string,
    config: string,
    options: ProjectComponentOptions,
  ): Promise<ProjectIntegration>;
  /**
   * Places hook artifacts. It is never handed an MCP server, so it cannot
   * report `launcherServers`: core reads those only from `projectComponents`.
   */
  projectIntegration?(
    artifacts: readonly GeneratedArtifact[],
    outputFromRoot: string,
    configFromRoot: string,
  ): HookProjectIntegration;
  /** Project MCP options this adapter can encode without dropping policy. */
  projectMcpOptions?: {
    startupTimeoutMs?: true;
    /** The harness has a per-server switch that turns OAuth auto-detection off for a remote server. */
    oauthOptOut?: true;
  };
  /**
   * A project MCP file this harness reads natively and shares with other
   * harnesses, and the list setting that keeps a named server in it from
   * starting under this harness. When another configured target writes a
   * server there that this target did not, because `components.targets`
   * left it out, core writes those names to `disable` (ADR-0033). Declared
   * only from captured evidence on both the file and the setting.
   */
  sharedProjectMcp?: { file: string; disable: { path: string; key: readonly string[] } };

  /** Per-harness version metadata; see {@link HarnessMetadata}. */
  readonly harness: HarnessMetadata;

  /** Ranges with validated capability data, in profile declaration order. */
  supportedHarnessVersions(): string[];

  /** Artifact modes this adapter can emit for its validated implementation. */
  supportedDeliveries(): readonly TargetSpec["delivery"][];

  /**
   * Whether this adapter's package delivery emits a manifest npm publishes the
   * artifact under, which is what makes {@link TargetSpec.npmName} mean
   * anything. Undeclared reads as no.
   *
   * Checking the emitted artifacts alone cannot answer this: two adapters that
   * never read `npmName` still write a root `package.json` -- one copied from
   * the source project, one built from `components.runtimePackage` -- and
   * either name could match a declared coordinate by coincidence, passing a
   * guard whose whole purpose is to catch a setting that quietly does nothing.
   * So the declaration gates the check and the emitted manifest confirms it.
   * Failing closed is deliberate: an adapter that gains npm packaging later
   * refuses the coordinate loudly until it says so here, which is the safe
   * direction for a field that decides where a package is published.
   */
  readonly publishesNpmPackage?: boolean;

  /**
   * Source of the per-target shim entry module that the build pipeline
   * bundles (user entry + portable runtime + adapter runtime) into the
   * self-contained artifact.
   */
  shimEntry?(options: ShimEntryOptions): string;

  /**
   * How the harness runs the generated artifact: `"command"` spawns it as a
   * process (`node <artifact>`, stdin/stdout protocol), `"module"` imports it
   * in-process. Undeclared means unknown.
   *
   * This is not cosmetic — it decides whether `process.argv[1]` inside the
   * artifact *is* the artifact, which is what makes a bundled CLI main-module
   * guard fire (HN502) on command-executed targets and stay dormant on
   * imported ones.
   */
  readonly shimExecution?: "command" | "module";

  /**
   * Where `compile()` writes the hook runtime artifact for a delivery, as a
   * POSIX path relative to the target output. The build derives
   * `ctx.plugin.root` from it (ADR-0020), and the adapter contract suite
   * checks it against what `compile()` actually emits, so the two cannot
   * drift. Undeclared means the adapter offers no `ctx.plugin`.
   */
  hookRuntimePath?(delivery: TargetSpec["delivery"]): string;

  /**
   * Module-specifier aliases needed to bundle the shim entry. User projects
   * depend only on the SDK, so each adapter maps its own shim specifier to a
   * concrete file path resolved from the adapter package itself.
   */
  shimAliases?(): Record<string, string>;

  /**
   * The two-way shell codec this adapter's shim passes to `dispatch()` --
   * built with `shellCodec()` from a per-tool shape table. Required in
   * practice for any adapter whose fixtures carry a `tool.shell` view:
   * `describeAdapterContract` asserts the codec round-trips every such
   * fixture, so the normalized read and the `updateShell` write cannot skew.
   */
  readonly shellCodec?: ShellCodec;

  /**
   * The shape table the codec was built from. Exposed so the contract suite
   * can audit COVERAGE from the table side: every entry must be backed by a
   * shell-bearing fixture, or a new entry ships silently untested.
   */
  readonly shellShapes?: ShellShapes;

  /**
   * The read-only file codec this adapter's shim passes to `dispatch()`, built
   * with `fileCodec()` from a per-tool shape table (ADR-0026). The contract
   * suite holds it to every fixture carrying a `tool.file` view.
   */
  readonly fileCodec?: FileCodec;

  /** The table the file codec was built from, for table-side coverage. */
  readonly fileShapes?: FileShapes;

  /**
   * The decoder's own classification of a native tool call: kind, MCP
   * identity and shell view from its name and input. `hooknostic dispatch`
   * builds a test event's tool from it (ADR-0023), and the contract suite holds
   * it to every tool-bearing fixture.
   *
   * `reported` carries what the harness stated beside the call. An adapter
   * that takes its shell dialect from such a statement applies it; one that
   * pins the dialect by tool, or cannot establish one, ignores it (ADR-0029).
   *
   * `range` is the target's version range, or one exact build. A classifier
   * whose evidence differs between version lines classifies for it, as the
   * target's generated shim does; absent, it classifies for the reference
   * build (ADR-0032).
   */
  classifyTool?(nativeName: string, input: unknown, reported?: ReportedToolFacts, range?: string): ToolInvocation;

  /**
   * Where this adapter's `tool.shell.dialect` comes from. Required in practice
   * for any adapter with a shell shape table: the contract suite asks for it.
   */
  readonly shellDialect?: ShellDialectSupport;

  /**
   * Where this adapter's `tool.mcp` split comes from (ADR-0032). Absent: the
   * classifier alone decides, from the name and input.
   */
  readonly mcpIdentity?: McpIdentitySupport;

  /**
   * Where this adapter's `tool.cwd` comes from (ADR-0045). Required in
   * practice for any adapter that classifies tools: the contract suite asks
   * for it.
   */
  readonly toolCwd?: ToolCwdSupport;

  /**
   * Resolve the capability matrix for a target's requested version range.
   * Implementations should delegate to {@link resolveCapabilityMatrix}.
   */
  capabilities(target: TargetSpec): CapabilityResolutionResult;

  /** Detect the locally installed harness for `doctor`, where feasible. */
  detect?(): Promise<DetectionResult>;

  /** Optional complete Agent Plugins package projector for this harness. */
  readonly agentPluginProjector?: AgentPluginProjector<TargetSpec>;
  readonly directAgentPlugin?: DirectAgentPluginProfile;
  /** Negative installation or discovery control for an unchanged package.
   * Independent of both direct support and native translation. */
  readonly directAgentPluginControl?: {
    readonly specVersion: "1.1.0";
    readonly scope: "manifest" | readonly AgentPluginHookEvent[];
    readonly rationale: string;
    readonly validatedOn: DirectAgentPluginProfile["validatedOn"];
  };
  readonly sessionBridge?: AgentPluginSessionBridge;

  compile(
    plugin: PluginIR,
    target: TargetSpec,
    bundle: RuntimeBundle,
    options: AdapterCompileOptions,
  ): Promise<GeneratedArtifact[]>;

  validateArtifacts?(artifacts: GeneratedArtifact[], target: TargetSpec): Promise<Diagnostic[]>;

  runtime: RuntimeAdapter;
}

export type AdapterRegistry = Record<string, HarnessAdapter>;

/** The adapter registered as `id`: an own entry only, so `toString` or `__proto__` is unknown, not inherited (#195). */
export function registeredAdapter(registry: AdapterRegistry, id: string): HarnessAdapter | undefined {
  return Object.hasOwn(registry, id) ? registry[id] : undefined;
}

export interface TargetAdapterResolution {
  adapter?: HarnessAdapter;
  diagnostics: Diagnostic[];
}

export function resolveTargetAdapter(adapter: HarnessAdapter, target: TargetSpec): TargetAdapterResolution {
  return adapter.resolveTarget?.(target) ?? { adapter, diagnostics: [] };
}
