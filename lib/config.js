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
export const defaultConfig = {
    mode: 'answer',
    unnamed: 'suppress',
    stop: 'observe',
    report: true,
    historyLimit: 20,
};
/** Read a bounded non-negative integer, falling back for anything else. */
function count(value, fallback, ceiling) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0
        ? Math.min(value, ceiling)
        : fallback;
}
/** Read a boolean, falling back for anything else. */
function flag(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}
/**
 * Resolve a `mode`, keeping only the four spellings this plugin implements.
 * @param value - the configured mode, if any.
 * @returns the configured mode, the default when absent, or `observe` for anything unrecognised.
 */
function mode(value) {
    if (value === undefined)
        return defaultConfig.mode;
    if (value === 'answer' || value === 'suppress' || value === 'observe' || value === 'off')
        return value;
    return 'observe';
}
/**
 * Resolve an `unnamed` policy, keeping only the two spellings this plugin implements.
 *
 * Absent takes the acting default, and an unrecognised spelling takes `keep`:
 * the failure mode of a typo has to be the one that changes nothing, and a
 * setting nobody wrote correctly must never be the reason a block is withheld.
 * @param value - the configured policy, if any.
 * @returns the configured policy, the default when absent, or `keep` for anything unrecognised.
 */
function unnamed(value) {
    if (value === undefined)
        return defaultConfig.unnamed;
    if (value === 'suppress' || value === 'keep')
        return value;
    return 'keep';
}
/**
 * Resolve a `stop` policy, keeping only the three spellings this plugin implements.
 *
 * Absent takes `observe`, and so does an unrecognised spelling: this arm acts on
 * the **terminal** chunk, so a mount that acts is also a mount that holds every
 * tool call until the stream ends. A setting nobody wrote correctly must never
 * buy that cost, nor withhold a call the model really made.
 * @param value - the configured policy, if any.
 * @returns the configured policy, the default when absent, or `observe` for anything unrecognised.
 */
function stop(value) {
    if (value === undefined)
        return defaultConfig.stop;
    if (value === 'observe' || value === 'drop' || value === 'off')
        return value;
    return 'observe';
}
/**
 * Resolve a user configuration into the settings the plugin runs with.
 * @param config - the configuration as mounted, possibly empty.
 * @returns every setting, with defaults applied.
 */
export function normalizeConfig(config) {
    return {
        mode: mode(config.mode),
        unnamed: unnamed(config.unnamed),
        stop: stop(config.stop),
        report: flag(config.report, defaultConfig.report),
        historyLimit: count(config.historyLimit, defaultConfig.historyLimit, 512),
    };
}
