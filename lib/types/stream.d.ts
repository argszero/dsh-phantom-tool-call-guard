/**
 * The stream gate: the one place this plugin decides anything.
 *
 * It is deliberately a **pure chunk transformer** — no Cordis, no LLM registry,
 * no I/O. `offer()` takes chunks one at a time, `drain()` returns whatever has
 * become safe to emit, and `finish()` settles a stream that ended with a block
 * still open.
 *
 * ## The one invariant
 *
 * **What this gate emits is what it was given, in the order it was given**, with
 * a repair applied to the chunks it decided to repair and nothing removed except
 * in a suppressing mode. Order is why the buffer exists: a tool-call block is
 * *held* until its identity is settled, and anything that arrives behind it
 * waits in the same buffer, so a held block can never be overtaken. Nothing is
 * re-ordered and no index is renumbered — `BlockAssembler` keys blocks by index
 * and records their order at first sight, so the index is part of the stream's
 * meaning, not a label this gate may rewrite.
 *
 * ## Why an empty id and not a missing one
 *
 * The harness already has a fallback for a missing id: `BlockAssembler.assemble()`
 * writes `partial.toolCallId ?? call-<index>`. That fallback is defeated by the
 * empty string, because `''` is not nullish. So this gate acts in exactly one
 * place — where the harness's own guard is defeated — and the two halves of a
 * block are read differently because the assembler reads them differently:
 *
 * - **A `block-end` is authoritative.** `assemble()` returns a closed block
 *   verbatim, so the id on `block-end.block` is the id the durable `tool/call`
 *   will carry. An identity that is empty *or absent* there is decisive, whether
 *   or not any delta ran.
 * - **Without a `block-end`**, the id comes from the last delta, and `undefined`
 *   — a delta that carried no id at all — means the assembler's own fallback
 *   will fire. A block whose id was never *stated* is therefore left alone; only
 *   one stated as empty can poison, and only it is repaired.
 *
 * ## Why the name is decided the other way round
 *
 * An empty id has a repair and an empty name does not. The id is a value the
 * harness owns — it writes one into the durable call, and a substituted value
 * costs nothing but provenance. The name is the model's own act: inventing one
 * would dispatch a tool the model never asked for, so the only honest repair is
 * to withhold the block, and withholding is what makes the call disappear from
 * the message *and* from the replay record at once.
 *
 * Withholding is what a strict provider demands (report #13945: Kimi rejected
 * every later turn with 400 because a replayed history carried calls with empty
 * names). It is also survivable: `agent-loop` returns `{ kind: 'completed' }` for
 * an assistant message with no tool-call block, so a turn whose only tool call had
 * no name ends honestly instead of poisoning the session.
 *
 * The two halves therefore form one rule, in this order:
 *
 * 1. **The block names no tool** — no delta stated a name and the closing block
 *    stated none either — so it is withheld (`unnamed: 'suppress'`, the default)
 *    or, if the operator asked to keep such calls, handed to rule 2.
 * 2. **The id is unusable** — empty or absent where the closing block is
 *    authoritative — so it is repaired or withheld per `policy.decision`.
 *
 * A block the operator chose to keep still has to be answerable, which is why
 * rule 2 runs for it and why `unnamed: 'keep'` is the 0.1.1 posture exactly.
 *
 * ## How long a block is held
 *
 * Exactly as long as its identity is unknown — the id *and* the name, because
 * either can be the one thing that poisons the call. In the shipped adapters a
 * healthy block settles at most one chunk behind its start:
 *
 * - `llm-pi-ai` yields the id from the partial it captured at `toolcall_start`
 *   on the block's **first** `tool-call-delta`, and with it the name whenever the
 *   provider gave one (it omits `name` entirely when the provider gave none —
 *   which is exactly the block this plugin withholds);
 * - the DeepSeek Messages translator yields `block-start` and then, immediately,
 *   a `tool-call-delta` carrying `id` and `name` from the block it just built.
 *
 * So the common path buffers one `block-start` and releases it on the next
 * chunk. Only a block whose stream never states both halves is held to its
 * close — and that is the block this plugin exists for. Holding is not free (a
 * downstream consumer sees nothing of a held block), which is why the release is
 * driven by the *first* usable identity rather than by `block-end`: a long
 * streamed tool argument would otherwise arrive at the UI in one burst.
 *
 * ## The third arm: a call in a stream that did not announce tool calls
 *
 * A block can be well-formed — a usable id, a real name — and still be a call
 * the turn never made, because the loop dispatches from the assembled message
 * and not from the finish reason:
 *
 * ```ts
 * // packages/core/agent-loop/src/agent.ts
 * if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }
 * const toolCalls = message.content.filter(block => block.type === 'tool-call')
 * if (toolCalls.length === 0) return { kind: 'completed' }
 * const result = await this.loopCtx.tools.execute({ calls: toolCalls, … })
 * ```
 *
 * `max-tokens` is the only reason that returns before that filter, and an
 * `error` stream throws earlier still. So a provider that streams a tool-call
 * block and closes with `stop` (report #14810) has the call executed and the
 * turn continued, when what the model said was that it had finished.
 *
 * This arm is decided by the terminal `finish` chunk, which is the last thing a
 * stream says. That is why `drop` is the one posture that has to wait: every
 * block that would survive is held until the reason arrives. `observe` needs no
 * wait — it reports the same mismatch against blocks it has already emitted —
 * and `off` does not account for the arm at all.
 *
 * @module @argszero/dsh-phantom-tool-call-guard/stream
 */
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
/** What the gate decided about one tool-call block. */
export type Verdict = 
/** The block's identity is present (or covered by the assembler's own fallback). Nothing was done. */
'keep'
/** The block was given an identity. */
 | 'answer'
/** The block was dropped. */
 | 'suppress';
/**
 * Why it decided that. Each reason is a distinct shape of evidence, because an
 * operator who can only read "repaired: 3" cannot tell a real repair from a
 * false positive.
 */
export type Reason = 
/** The block stated an identity and it was usable. */
'identity-present'
/** The block's identity was stated, and it was empty. */
 | 'empty-id'
/** The block named no tool: no delta stated a name, and the closing block stated none either. */
 | 'empty-name'
/** The deltas carried a usable id and the closing block arrived without one. */
 | 'id-lost-at-close'
/** No chunk ever stated an id, so the assembler's own `?? call-<index>` covers this block. */
 | 'id-never-arrived'
/** The stream carried a tool-call block but ended without announcing `tool-calls`. */
 | 'finish-not-tool-calls';
/** One decision, as the service and the log report it. */
export interface Finding {
    /** The stream index of the block, unchanged. */
    readonly index: number;
    /** What was decided. */
    readonly verdict: Verdict;
    /** The evidence the decision rests on. */
    readonly reason: Reason;
    /** The id written, or the one that would be written when the decision is not applied. */
    readonly written: string | undefined;
    /** The tool name the stream declared, when it declared one. */
    readonly name: string | undefined;
}
/**
 * What the gate does when a stream carries tool-call blocks and ends with a
 * terminal reason that is not `tool-calls`.
 *
 * - `observe` (the default) counts the mismatch and emits the stream unchanged.
 *   This is the posture an operator measures with before trusting a deletion:
 *   the blocks themselves are still what the model produced.
 * - `drop` withholds every tool-call block of such a stream, so nothing reaches
 *   the message or the replay record and the turn completes as a plain answer.
 *   It costs streaming: a block is held until the terminal `finish` arrives,
 *   because the reason that decides it is the last chunk of the stream.
 * - `off` does not account for this arm at all.
 */
export type StopPolicy = 'observe' | 'drop' | 'off';
/** What the gate is allowed to do, and where it reports. */
export interface Policy {
    /** The repair a poisoned block with a usable name is decided to need. */
    readonly decision: 'answer' | 'suppress';
    /**
     * What a block that names no tool is decided to need.
     *
     * `suppress` is the default: no name can be invented, and a replayed history
     * carrying `name: ''` is what a strict provider rejects. `keep` is the 0.1.1
     * posture — the call is dispatched, fails at the registry and closes with a
     * `tool/result` — kept for an operator who wants to see such a call rather than
     * have it withheld.
     */
    readonly unnamed: 'suppress' | 'keep';
    /**
     * Whether that decision is applied to the emitted stream.
     *
     * `false` is the measuring posture: every block is judged exactly as it would
     * be, every finding is reported, and the stream is emitted unchanged. The two
     * runs then differ in nothing but the stream, which is what makes a
     * before/after comparison mean something.
     */
    readonly apply: boolean;
    /** What a tool-call block whose stream ends without `tool-calls` is decided to need. */
    readonly stop: StopPolicy;
    /**
     * Called once per decision, in the order the decisions were reached.
     *
     * A block can produce more than one. An identity that arrives and is then
     * contradicted by its closing block is two true statements about two moments,
     * and so is a block that settled normally in a stream whose terminal reason
     * says it was never part of the answer — the counters count decisions, not
     * blocks.
     */
    readonly onFinding: (finding: Finding) => void;
    /**
     * Called when this gate failed on one stream, once, after which every chunk of
     * that stream is passed through unchanged.
     *
     * The sink itself is the most likely source of such a failure — a logger that
     * throws, an exporter that rejects — so this is reported rather than thrown:
     * a guard whose bug breaks working model calls is a worse failure than the one
     * it repairs.
     */
    readonly onFailure?: (error: unknown) => void;
}
/**
 * The identity this plugin writes when a block's identity is empty.
 *
 * Namespaced, and derived from the block's own stream index so two repairs in
 * one attempt can never collide. A reader who finds it in a log can tell at a
 * glance that the provider did not write it — which is the point: this plugin
 * puts a value into a durable record, and a value that looks like the provider's
 * would be a lie about provenance.
 * @param index - the block's stream index.
 * @returns the id to write.
 */
export declare function phantomId(index: number): string;
/**
 * The gate. One instance per stream; it holds no state across streams.
 *
 * Single-use per stream is a property, not a convention: `finish()` settles every
 * open block, and a second stream fed to the same instance would be judged
 * against the first one's indexes and against a buffer that no longer belongs to
 * it.
 */
export declare class ChunkGate {
    private readonly policy;
    private readonly buffer;
    private readonly tracked;
    /** Blocks emitted in this stream, by index — the ones a non-`tool-calls` finish would strand. */
    private readonly emitted;
    /** Decisions taken but withheld until the terminal `finish` names its reason. */
    private readonly pending;
    /** Whether the terminal `finish` chunk has been seen. */
    private ended;
    /** @param policy - the configured decision and the finding sink. */
    constructor(policy: Policy);
    /**
     * Take one chunk from the source stream.
     * @param chunk - the next chunk, in stream order.
     */
    offer(chunk: StreamChunk): void;
    /**
     * Release or delete the blocks kept for the terminal reason.
     * @param carriesToolCalls - whether the stream announced `tool-calls`, which is
     *   the only reason a tool-call block is legitimately part of the answer.
     */
    private resolvePending;
    /**
     * Report the blocks this stream already emitted, when its terminal reason says
     * they were never part of the answer.
     *
     * Only the measuring posture reports here: `drop` reports each block as it
     * withholds it, and `off` reports nothing at all.
     * @param carriesToolCalls - whether the stream announced `tool-calls`.
     */
    private reportStranded;
    /**
     * Everything that has become safe to emit, in order.
     * @returns the chunks, oldest first; empty while a held block is first in the buffer.
     */
    drain(): StreamChunk[];
    /**
     * Settle a stream that ended.
     *
     * A block still held here was never closed, so it will be assembled from its
     * deltas — which is why an id that was never stated at all is left alone: the
     * assembler's `?? call-<index>` covers it, and reporting a repair there would
     * be this plugin taking credit for core's own behaviour.
     */
    finish(): void;
    /**
     * Give up deciding on this stream and hand back everything still buffered, in
     * order and exactly once.
     *
     * The failure it exists for happens *after* a chunk was taken — in the repair,
     * in the drain, or in the caller's own finding sink — so the buffered copy is
     * the authoritative one and the chunk that was being offered is released with
     * it rather than emitted separately.
     */
    release(): StreamChunk[];
    /** Open tracking for a block, held until its identity is settled. */
    private opened;
    /** Append a chunk that needs no decision. */
    private plain;
    /** Append one of a held block's own chunks. */
    private hold;
    /**
     * Decide a block whose stream has closed.
     * @param tracked - the block being settled.
     * @param id - the id on the closing block, which the assembler uses verbatim.
     * @param name - the name on the closing block. It is the last word on whether
     *   this block names a tool at all, and it is never rewritten: the only choice
     *   the name offers is to keep the block or withhold it.
     */
    private close;
    /**
     * Release a block and report what was decided.
     * @param tracked - the block to release.
     * @param reason - the evidence for the decision.
     * @param decision - what is to be done with the block. The gate chooses it per
     *   arm, so the only question left here is whether this mount is acting at all.
     * @param stated - an id the stream itself declared, when the repair restores one.
     */
    private settle;
    /** Remember a block that stayed in the stream. */
    private note;
    /** Publish one decision. */
    private report;
}
/**
 * Guard one stream: wrap the source so a tool call that could never be answered is
 * repaired or removed before the consumer — and the durable record that consumer
 * writes — sees it. Nothing else about the stream changes.
 * @param source - the chunk stream the `llm/stream` waterfall produced.
 * @param policy - the configured decision and the finding sink.
 * @returns the guarded stream. Abandoning the consumer (an abort, a `break`)
 *   simply closes the source: nothing held is released, because a stream that
 *   was cut short has no more chunks to emit, and the harness discards the tool
 *   calls of an interrupted attempt anyway.
 */
export declare function guardChunks(source: AsyncIterable<StreamChunk>, policy: Policy): AsyncIterable<StreamChunk>;
//# sourceMappingURL=stream.d.ts.map