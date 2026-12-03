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
/** A nonempty string, or `undefined` for anything else. */
function identity(value) {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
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
export function phantomId(index) {
    return `call-phantom-${index}`;
}
/** The same chunk with an id, touching only the fields that carry one. */
function withId(chunk, id) {
    if (chunk.type === 'tool-call-delta')
        return { ...chunk, id: id };
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        return { ...chunk, block: { ...chunk.block, id: id } };
    }
    return chunk;
}
/**
 * The gate. One instance per stream; it holds no state across streams.
 *
 * Single-use per stream is a property, not a convention: `finish()` settles every
 * open block, and a second stream fed to the same instance would be judged
 * against the first one's indexes and against a buffer that no longer belongs to
 * it.
 */
export class ChunkGate {
    policy;
    buffer = [];
    tracked = new Map();
    /** Blocks emitted in this stream, by index — the ones a non-`tool-calls` finish would strand. */
    emitted = new Map();
    /** Decisions taken but withheld until the terminal `finish` names its reason. */
    pending = new Map();
    /** Whether the terminal `finish` chunk has been seen. */
    ended = false;
    /** @param policy - the configured decision and the finding sink. */
    constructor(policy) {
        this.policy = policy;
    }
    /**
     * Take one chunk from the source stream.
     * @param chunk - the next chunk, in stream order.
     */
    offer(chunk) {
        switch (chunk.type) {
            case 'block-start': {
                // Only a tool-call block is ever judged, and a repeated `block-start`
                // for an index the assembler already knows is ignored by it as well.
                if (chunk.blockType !== 'tool-call' || this.tracked.has(chunk.index)) {
                    this.plain(chunk);
                    return;
                }
                this.hold(this.opened(chunk.index), chunk);
                return;
            }
            case 'tool-call-delta': {
                // A delta-only protocol is explicitly supported by the assembler, so the
                // first delta may be the first evidence of the block — and it is judged
                // by the same rule as any other.
                const tracked = this.tracked.get(chunk.index) ?? this.opened(chunk.index);
                if (tracked.closed) {
                    this.plain(chunk);
                    return;
                }
                if (typeof chunk.id === 'string')
                    tracked.stated = chunk.id;
                if (chunk.name !== undefined && chunk.name.length > 0)
                    tracked.name = chunk.name;
                if (!tracked.held) {
                    this.plain(chunk);
                    return;
                }
                this.hold(tracked, chunk);
                // Both halves of the identity have arrived, so the block is ordinary.
                // Release it here rather than at `block-end` so a long argument stream
                // keeps reaching the consumer as it arrives. A delta that stated an id but
                // no name is *not* enough: whether the block names a tool at all is still
                // open, and a name that never arrives is the block this gate withholds.
                if (identity(chunk.id) !== undefined && tracked.name !== undefined) {
                    this.settle(tracked, 'identity-present', 'keep');
                }
                return;
            }
            case 'block-end': {
                if (chunk.block.type !== 'tool-call') {
                    this.plain(chunk);
                    return;
                }
                const tracked = this.tracked.get(chunk.index);
                if (tracked === undefined) {
                    // No `block-start` and no delta: this closing block is the block, and
                    // the assembler will use it verbatim.
                    const fresh = this.opened(chunk.index);
                    this.hold(fresh, chunk);
                    this.close(fresh, chunk.block.id, chunk.block.name);
                    return;
                }
                if (tracked.closed) {
                    this.plain(chunk);
                    return;
                }
                if (tracked.held) {
                    this.hold(tracked, chunk);
                    this.close(tracked, chunk.block.id, chunk.block.name);
                    return;
                }
                // The deltas already stated a usable identity, so this block is ordinary
                // — but the closing block still has the last word, and a `block-end`
                // without an identity would *take that id away*: `assemble()` returns a
                // closed block verbatim, so the durable call would lose the id its own
                // stream declared. Restoring it is not a guess; it is the value the same
                // stream already stated, and the reason is reported separately from
                // `empty-id` for exactly that reason.
                const stated = identity(tracked.stated);
                if (identity(chunk.block.id) === undefined && stated !== undefined) {
                    this.hold(tracked, chunk);
                    this.settle(tracked, 'id-lost-at-close', this.policy.decision, stated);
                    this.tracked.delete(chunk.index);
                    return;
                }
                this.plain(chunk);
                this.tracked.delete(chunk.index);
                return;
            }
            case 'finish': {
                this.ended = true;
                this.resolvePending(chunk.reason.kind === 'tool-calls');
                this.reportStranded(chunk.reason.kind === 'tool-calls');
                this.plain(chunk);
                return;
            }
            default: {
                this.plain(chunk);
                return;
            }
        }
    }
    /**
     * Release or delete the blocks kept for the terminal reason.
     * @param carriesToolCalls - whether the stream announced `tool-calls`, which is
     *   the only reason a tool-call block is legitimately part of the answer.
     */
    resolvePending(carriesToolCalls) {
        const entries = [...this.pending.values()];
        this.pending.clear();
        for (const entry of entries) {
            const { tracked, decision, reason, written } = entry;
            const withheld = !carriesToolCalls && this.policy.stop === 'drop' && decision !== 'suppress';
            // The verdict is the measurement; `apply` is the permission to act on it.
            // A measuring mount still reports what it *would* withhold, and the chunks
            // leave the stream as they arrived — the same discipline `unnamed` follows,
            // where an unapplied withholding is reported and not performed.
            const removed = withheld && this.policy.apply;
            for (const slot of tracked.slots) {
                slot.held = false;
                if (removed)
                    slot.chunk = undefined;
            }
            tracked.slots = [];
            tracked.held = false;
            if (withheld) {
                this.report(tracked, 'suppress', 'finish-not-tool-calls', undefined);
                continue;
            }
            this.note(tracked, decision, written);
            this.report(tracked, decision, reason, written);
        }
    }
    /**
     * Report the blocks this stream already emitted, when its terminal reason says
     * they were never part of the answer.
     *
     * Only the measuring posture reports here: `drop` reports each block as it
     * withholds it, and `off` reports nothing at all.
     * @param carriesToolCalls - whether the stream announced `tool-calls`.
     */
    reportStranded(carriesToolCalls) {
        if (carriesToolCalls || this.policy.stop !== 'observe')
            return;
        for (const [index, entry] of this.emitted) {
            this.policy.onFinding({
                index, verdict: 'suppress', reason: 'finish-not-tool-calls', written: undefined, name: entry.name,
            });
        }
    }
    /**
     * Everything that has become safe to emit, in order.
     * @returns the chunks, oldest first; empty while a held block is first in the buffer.
     */
    drain() {
        const out = [];
        while (this.buffer.length > 0 && this.buffer[0]?.held !== true) {
            const slot = this.buffer.shift();
            if (slot?.chunk !== undefined)
                out.push(slot.chunk);
        }
        return out;
    }
    /**
     * Settle a stream that ended.
     *
     * A block still held here was never closed, so it will be assembled from its
     * deltas — which is why an id that was never stated at all is left alone: the
     * assembler's `?? call-<index>` covers it, and reporting a repair there would
     * be this plugin taking credit for core's own behaviour.
     */
    finish() {
        // A stream that ended without a terminal `finish` chunk never named a
        // reason, so nothing may be deleted on a guess: the blocks are released
        // with the decision already taken for them.
        this.ended = true;
        this.resolvePending(true);
        for (const tracked of [...this.tracked.values()]) {
            if (!tracked.held)
                continue;
            const stated = tracked.stated;
            if (stated === undefined)
                this.settle(tracked, 'id-never-arrived', 'keep');
            else if (identity(stated) !== undefined)
                this.settle(tracked, 'identity-present', 'keep');
            else
                this.settle(tracked, 'empty-id', this.policy.decision);
        }
    }
    /**
     * Give up deciding on this stream and hand back everything still buffered, in
     * order and exactly once.
     *
     * The failure it exists for happens *after* a chunk was taken — in the repair,
     * in the drain, or in the caller's own finding sink — so the buffered copy is
     * the authoritative one and the chunk that was being offered is released with
     * it rather than emitted separately.
     */
    release() {
        const out = [];
        for (const slot of this.buffer) {
            if (slot.chunk !== undefined)
                out.push(slot.chunk);
        }
        this.buffer.length = 0;
        this.tracked.clear();
        this.pending.clear();
        this.emitted.clear();
        return out;
    }
    /** Open tracking for a block, held until its identity is settled. */
    opened(index) {
        const tracked = { index, slots: [], stated: undefined, name: undefined, held: true, closed: false };
        this.tracked.set(index, tracked);
        return tracked;
    }
    /** Append a chunk that needs no decision. */
    plain(chunk) {
        this.buffer.push({ chunk, held: false });
    }
    /** Append one of a held block's own chunks. */
    hold(tracked, chunk) {
        const slot = { chunk, held: true };
        this.buffer.push(slot);
        tracked.slots.push(slot);
    }
    /**
     * Decide a block whose stream has closed.
     * @param tracked - the block being settled.
     * @param id - the id on the closing block, which the assembler uses verbatim.
     * @param name - the name on the closing block. It is the last word on whether
     *   this block names a tool at all, and it is never rewritten: the only choice
     *   the name offers is to keep the block or withhold it.
     */
    close(tracked, id, name) {
        tracked.closed = true;
        if (tracked.name === undefined && name.length > 0)
            tracked.name = name;
        // Nothing named a tool: no delta did, and the closing block — which the
        // assembler uses verbatim — does not either. There is no honest repair for
        // this. A name this gate wrote would dispatch a tool the model never asked
        // for, and a call replayed with an empty name is exactly what a strict
        // provider rejects for every later turn (#13945). Withholding the block whole
        // removes it from the message and from the replay record at once, and an
        // assistant message with no tool-call block completes the turn honestly.
        if (tracked.name === undefined && this.policy.unnamed === 'suppress') {
            this.settle(tracked, 'empty-name', 'suppress');
            return;
        }
        if (identity(id) !== undefined) {
            this.settle(tracked, 'identity-present', 'keep');
            return;
        }
        // The closing block carries no identity, and it is the block the assembler
        // will use — so the call is unanswerable as streamed. If a delta had stated
        // an id, that is the one the call was going to have, and the repair puts it
        // back; otherwise the block never had one to lose.
        const stated = identity(tracked.stated);
        this.settle(tracked, stated === undefined ? 'empty-id' : 'id-lost-at-close', this.policy.decision, stated);
    }
    /**
     * Release a block and report what was decided.
     * @param tracked - the block to release.
     * @param reason - the evidence for the decision.
     * @param decision - what is to be done with the block. The gate chooses it per
     *   arm, so the only question left here is whether this mount is acting at all.
     * @param stated - an id the stream itself declared, when the repair restores one.
     */
    settle(tracked, reason, decision, stated = undefined) {
        const written = decision === 'answer' ? stated ?? phantomId(tracked.index) : undefined;
        // A block that stays in the stream is exactly the block a `stop`-ending
        // stream would strand, so dropping has to hold it until the reason arrives.
        // The id rewrite is applied now — it is a property of this block alone —
        // while the release waits for a chunk that has not arrived yet.
        const deferred = this.policy.stop === 'drop' && !this.ended && decision !== 'suppress';
        for (const slot of tracked.slots) {
            slot.held = deferred;
            if (!this.policy.apply)
                continue;
            if (decision === 'suppress') {
                slot.chunk = undefined;
                continue;
            }
            if (written !== undefined && slot.chunk !== undefined)
                slot.chunk = withId(slot.chunk, written);
        }
        if (deferred) {
            this.pending.set(tracked.index, { tracked, decision, reason, written });
            return;
        }
        tracked.slots = [];
        tracked.held = false;
        this.note(tracked, decision, written);
        this.report(tracked, decision, reason, written);
    }
    /** Remember a block that stayed in the stream. */
    note(tracked, decision, _written) {
        if (decision !== 'suppress')
            this.emitted.set(tracked.index, { name: tracked.name });
    }
    /** Publish one decision. */
    report(tracked, verdict, reason, written) {
        this.policy.onFinding({ index: tracked.index, verdict, reason, written, name: tracked.name });
    }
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
export async function* guardChunks(source, policy) {
    const gate = new ChunkGate(policy);
    let failed = false;
    for await (const chunk of source) {
        if (failed) {
            yield chunk;
            continue;
        }
        try {
            gate.offer(chunk);
            for (const emitted of gate.drain())
                yield emitted;
        }
        catch (error) {
            failed = true;
            policy.onFailure?.(error);
            // Everything the gate had taken, released in order and unchanged. The
            // chunk being offered is in that buffer: the failure it can reach — a
            // repair, a drain, the caller's sink — happens after the chunk was taken.
            for (const emitted of gate.release())
                yield emitted;
        }
    }
    if (failed)
        return;
    try {
        gate.finish();
        for (const emitted of gate.drain())
            yield emitted;
    }
    catch (error) {
        policy.onFailure?.(error);
        for (const emitted of gate.release())
            yield emitted;
    }
}
