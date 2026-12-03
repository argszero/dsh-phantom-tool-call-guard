/**
 * The one seam that reaches both the message the model's call becomes and the
 * record that call is replayed from — and the one rule that makes using it safe.
 *
 * ## The gap this closes
 *
 * Report #9215: a model emitted a tool call with **no identity at all** — an
 * empty `id` and an empty `name` — at the tail of a turn. The session never
 * recovered. What happened is an asymmetry at the durable write boundary:
 *
 * - the `tool/call` row is admitted unchecked, so `callId: ""` lands;
 * - its paired `tool/result` is refused by the V4 codec, which requires a
 *   nonempty `toolCallId` matching its tool source
 *   (`packages/session/session-format-v3-to-v4/src/tool-role.ts`:
 *   *"requires toolCallId matching its tool source"*);
 * - the refusal happens while the encoder is building the row, **before** the
 *   append commits, so nothing is written and the dangling `tool/call` stays the
 *   last word of that step;
 * - every later turn resumes from the same seq, re-computes the same result, and
 *   is refused again — the session is dead from that seq onward.
 *
 * The identity is decided before any of that, in the chunk stream: `BlockAssembler`
 * writes `partial.toolCallId ?? call-<index>` for a block that never stated an
 * id, and an empty string is not nullish, so the fallback never fires and the
 * block assembles with `id: ''`.
 *
 * ## Why this seam
 *
 * The `llm/stream` waterfall's **return value** is the only place where one
 * change reaches both halves of the problem. The loop consumes exactly that
 * value: it feeds a `AssistantStreamAttempt` that both assembles the durable
 * `assistant/message` *and* records the raw chunks for replay
 * (`packages/core/agent-loop/src/agent.ts`: `for await (const chunk of stream)`).
 * So a chunk repaired here is repaired in the message and in the replay record at
 * once, and the two cannot disagree afterwards.
 *
 * It is also the *last* such place. The request side of the same waterfall is a
 * read-only observation point — a loop-built request arrives deep-frozen — but
 * the returned stream is a value a listener may replace, which is what this
 * plugin relies on. For that reason the listener registers with `prepend: true`:
 * a waterfall's position is part of its meaning, and the repair must be the last
 * transformation before the consumer, not one an outer layer can undo.
 *
 * ## The third arm
 *
 * A block can be well-formed and still be a call the turn did not make, because
 * the loop dispatches from the assembled message and not from the finish reason:
 * in `agent.ts` only `max-tokens` returns before
 * `message.content.filter(block => block.type === 'tool-call')`, and an error
 * stream throws before that. A provider that streams a tool-call block and
 * closes with `stop` (report #14810) therefore has that call executed and the
 * turn continued. `stop` counts the mismatch by default and withholds the block
 * under `drop`; it is opt-in because the terminal reason is the last chunk of
 * the stream, so acting means holding every such block until then.
 *
 * ## What it does not claim
 *
 * It is **preventive, not curative**. A session whose `tool/call` already landed
 * with an empty id cannot be repaired from here, and this plugin does not try:
 * fixing that needs the write path, which is core's.
 *
 * It repairs the **id** and withholds the **name**, and it does not invent either.
 * An id can be substituted because the harness owns that value; a name is the
 * model's own act, so a block that names no tool is withheld whole rather than
 * given a name it never had (`unnamed: 'suppress'`, the default), or kept exactly
 * as produced (`unnamed: 'keep'`). Every one of those boundaries is stated on the
 * service's own `snapshot()`.
 *
 * @module @argszero/dsh-phantom-tool-call-guard
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Config, GuardMode, Settings } from './config.ts';
import type { Reason, Verdict } from './stream.ts';
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "phantom-tool-call-guard";
/**
 * The service this plugin is about.
 *
 * It never calls the registry — the seam is a chunk stream — but a composition
 * with no models has nothing for this guard to guard, and a mount that silently
 * listened to nothing would be indistinguishable from one that failed to load.
 */
export declare const inject: string[];
export type { Config, GuardMode, Settings, UnnamedPolicy } from './config.ts';
export { defaultConfig, normalizeConfig } from './config.ts';
export type { Finding, Policy, Reason, StopPolicy, Verdict } from './stream.ts';
export { ChunkGate, guardChunks, phantomId } from './stream.ts';
/** Every verdict a finding can carry. */
export declare const VERDICTS: readonly Verdict[];
/** Every reason a finding can carry, in the order the report lists them. */
export declare const REASONS: readonly Reason[];
/** One decision, kept for the bounded history. */
export interface DecisionRecord {
    /** The route the guarded call was bound to. */
    readonly provider: string;
    /** The model the guarded call was bound to. */
    readonly model: string;
    /** The session the call belonged to, when the call names one. */
    readonly sessionId: string | undefined;
    /** The stream index of the block, unchanged. */
    readonly index: number;
    /** What was decided. */
    readonly verdict: Verdict;
    /** The evidence the decision rested on. */
    readonly reason: Reason;
    /** The id written, or the one a repairing mode would have written. */
    readonly written: string | undefined;
    /** The tool name the stream declared, when it declared one. */
    readonly name: string | undefined;
}
/** What the guard has seen and done, as a caller reads it back. */
export interface Counters {
    /** Chunk streams guarded. */
    readonly streams: number;
    /** Guarded streams that failed inside this plugin and were passed through unchanged. */
    readonly errors: number;
    /** Tracked tool-call blocks, by verdict. */
    readonly verdicts: Readonly<Record<Verdict, number>>;
    /** Tracked tool-call blocks, by the evidence that produced the verdict. */
    readonly reasons: Readonly<Record<Reason, number>>;
}
/** The read-only view `mode: 'observe'` and the tests both use. */
export interface Snapshot {
    readonly mode: GuardMode;
    readonly settings: Settings;
    readonly counters: Counters;
    readonly recent: readonly DecisionRecord[];
    /**
     * What this plugin structurally cannot do, stated on every report.
     *
     * A guard that reports only its decisions leaves an operator unable to tell
     * "nothing needed repairing" from "the repair never ran" — and, worse here,
     * unable to tell a prevented session from a poisoned one it arrived too late
     * for.
     */
    readonly notCovered: readonly string[];
}
/** The service this plugin provides. */
export interface PhantomToolCallGuardService {
    /** Counters, recent decisions and the guard's own declared blind spots. */
    snapshot(): Snapshot;
    /** Zero the counters and drop the retained history. */
    reset(): void;
}
/** The name under which the service is provided. */
export declare const SERVICE = "phantomToolCallGuard";
/**
 * Mount the plugin.
 *
 * `config` is whatever a loader entry passed, or `undefined` when it passed
 * nothing, so the default lives here. It cannot live in an exported `Config`:
 * Cordis reads `Config['~standard'].validate` off a plugin's `Config`, and a
 * plain defaults object has no such property, so naming one there makes the mount
 * throw before this function is called.
 * @param ctx - the plugin context.
 * @param config - the plugin configuration.
 */
export declare function apply(ctx: Context, config?: Config): void;
/**
 * The object a loader entry mounts: `vendor/loader` normalises a plugin module
 * with `exports.default ?? exports` and hands this to `ctx.plugin`, which reads
 * `Config['~standard'].validate` off it when it is present.
 *
 * `Config: defaultConfig` used to be exported here. `defaultConfig` is a plain
 * object rather than a schema, so the lookup found no `~standard` and every mount
 * of the installed package died with `TypeError: Cannot read properties of
 * undefined (reading 'validate')` before `apply` ran. The defaults reach a mount
 * through `apply(ctx, config = {})` instead, and the convention in this
 * repository's own packages is a real schema (`export const Config = z.object(…)`)
 * or no `Config` at all — never a plain object.
 */
declare const _default: {
    name: string;
    inject: string[];
    apply: typeof apply;
};
export default _default;
//# sourceMappingURL=index.d.ts.map