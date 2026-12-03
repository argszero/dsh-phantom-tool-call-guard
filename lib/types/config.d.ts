/**
 * Configuration, normalized once at mount.
 *
 * The knobs are the five questions an operator actually asks about a plugin
 * that rewrites a model's output stream: *which repair do you want* (`mode`),
 * *and what about a call that names no tool* (`unnamed`), *and a call in a turn
 * that was not about tool calls* (`stop`), *what did you do* (`report`), and
 * *how much of that can I read back* (`historyLimit`).
 *
 * @module @argszero/dsh-phantom-tool-call-guard/config
 */
import type { StopPolicy } from './stream.ts';
export type { StopPolicy } from './stream.ts';
/**
 * What the plugin does with a tool-call block whose identity is empty.
 *
 * - `answer` supplies the missing id, so the call is awarded the one thing it
 *   lacks and the harness can answer it. The block is preserved; the call is
 *   dispatched, fails as an unknown tool if the name is empty too, and a
 *   `tool/result` lands against it. This is the default because it is the
 *   smallest change that makes the session survive, and because a call whose id
 *   an adapter dropped may well be a real call: `answer` runs it.
 * - `suppress` drops the block, the posture the harness already takes for tool
 *   calls it cannot execute safely (max-token truncation).
 * - `observe` decides and counts exactly as it would, and changes nothing.
 * - `off` installs no listener at all.
 */
export type GuardMode = 'answer' | 'suppress' | 'observe' | 'off';
/**
 * What happens to a tool-call block that names no tool.
 *
 * - `suppress` withholds it. No name can be invented, and a replayed history
 *   carrying `name: ''` is what a strict provider rejects (report #13945) — so the
 *   only repair that removes the poison from the message *and* the replay record
 *   is to leave the block out. The turn completes, because `agent-loop` treats an
 *   assistant message with no tool-call block as completed.
 * - `keep` is the pre-0.2 posture: the call is dispatched, fails at the registry
 *   as an unknown tool, and closes with a `tool/result`. Nothing is withheld, and
 *   the call stays in the history exactly as the model produced it.
 */
export type UnnamedPolicy = 'suppress' | 'keep';
/** The plugin configuration as a user writes it. */
export interface Config {
    /** Which repair to apply to a tool-call block whose identity is empty. */
    readonly mode?: GuardMode;
    /** What to do with a tool-call block that names no tool. */
    readonly unnamed?: UnnamedPolicy;
    /** What to do with a tool-call block in a stream that did not announce `tool-calls`. */
    readonly stop?: StopPolicy;
    /** Log one line per decision at `info`. */
    readonly report?: boolean;
    /** How many recent decisions `snapshot()` keeps. `0` keeps none. */
    readonly historyLimit?: number;
}
/** The configuration with every default resolved. */
export interface Settings {
    readonly mode: GuardMode;
    readonly unnamed: UnnamedPolicy;
    readonly stop: StopPolicy;
    readonly report: boolean;
    readonly historyLimit: number;
}
/**
 * The reference defaults, also the fallbacks used per field.
 *
 * A plain object rather than a schema: every value is a primitive, and a plugin
 * that failed to mount because a configuration library disagreed about the
 * spelling of `observe` would be a worse trade than one that reads what it was
 * given.
 *
 * `answer` is the default. The alternative, `suppress`, deletes the block, and
 * deleting is only correct when the block is certainly not a request — which is
 * true of the degenerate phantom this plugin was written for (empty id, empty
 * name, `{}` arguments) and *false* for the second reading of the same symptom:
 * an adapter that lost the id of a call that is real in every other respect. In
 * that second reading `answer` runs the tool the model asked for and `suppress`
 * silently discards it, so the acting default is the one that preserves the
 * call, and the destructive one is one config line away.
 *
 * An **unrecognised** `mode` resolves to `observe` rather than to `answer`: the
 * failure mode of a typo has to be the one that changes nothing, and that rule
 * is about the spelling, not about the absent value (which takes the default).

 * Deliberately **not** exported as the plugin's `Config`: cordis validates a
 * mounted plugin's `Config` through `Config['~standard'].validate`, and a plain
 * defaults object has no `~standard`. The entry point exports
 * `{ name, inject, apply }` with no `Config`, and these defaults arrive through
 * `apply(ctx, config = {})`.
 */
export declare const defaultConfig: Required<Config>;
/**
 * Resolve a user configuration into the settings the plugin runs with.
 * @param config - the configuration as mounted, possibly empty.
 * @returns every setting, with defaults applied.
 */
export declare function normalizeConfig(config: Config): Settings;
//# sourceMappingURL=config.d.ts.map