# Colab message readiness

The four Colab-backed Qwen choices use a fresh readiness check before a new
message is submitted. Other providers and models do not call this endpoint.
`/api/colab-usage?readiness=1` forwards to the authenticated Google gateway and
reads the engine's current readiness and loaded model, without waiting for quota
refresh. Billing staleness alone does not block an otherwise ready engine.

If the GPU is stopped, loading, recovering, unreachable, or running another
model, the composer keeps the text and attachments and explains that nothing
was sent. There is no optimistic running turn or automatic replay when the GPU
later becomes ready. The user sends the preserved draft after readiness.
Navigation, model changes and draft edits during the readiness check cancel the
pending send rather than submitting into a different conversation.

The Google gateway separately rejects inference to an unready model with
`503 colab_not_ready`, including the small race after a successful Web check.
Its former 23-minute startup wait outlived Harness/client timeouts and could
leave a request waiting after the caller had already abandoned it.

Verification covers the model boundary, readiness/billing separation, transport
failures, and the browser sequence of cold GPU -> retained draft/no turn ->
ready GPU -> one accepted turn. This check is not proof that an already-loaded
native inference engine can never stall while processing a prompt.

## Long local-model requests

The managed Colab connection reads its secret from
`CWEB_COLAB_INFER_CHANNEL_SECRET_FILE` and sends inference requests directly to
`http://127.0.0.1:18771/v1`. Flash has a 9-minute native idle timeout and
Daily/Max have 6 minutes. Each uses one retry, a 30-minute request timeout and
a 32,768-token output ceiling. Only `custom/colab/` routes use these budgets.

The outer stream watchdog allows an extra 30 seconds beyond the native idle
budget. A separate deadline for no useful progress is 20 minutes for Flash
or 14 minutes for Daily/Max, spanning retries and recovery legs. Explicit host
timeout overrides still take precedence. Stop remains available throughout.
Native request events show "本地模型处理中，等待输出" until real output arrives;
empty stream frames do not falsely clear this status. This reports request
waiting, not a measured GPU percentage or confirmation of prefill progress.

Native `compaction-basic` uses the selected model's context window, output
reservation and headroom. The threshold defaults to at most 72% of the window.
For these local routes the configuration also reserves 32,768 output tokens
and 16,384 tokens of headroom when computing the target. A configured early
compaction threshold can lower this target. Changing the network timeout
leaves the context budget intact. The selected local model produces its own
summaries. Full conversation history remains available in the Web interface.
