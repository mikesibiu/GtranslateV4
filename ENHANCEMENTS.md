# Possible Future Enhancements

## AI-Assisted STT Garble Correction

**Problem:** Google STT sometimes mishears Romanian words in ways the post-processor cannot fix — e.g. "hova" for "Iehova", "România" for "Ieremia", "salariigatului" for "sala regătului". These are phonetic errors where the correct word cannot be recovered by regex alone.

**Idea:** Add a fast LLM (Gemini Flash or Claude Haiku) as a context-aware correction step on the garbled Romanian STT text before it reaches Google Translate.

**Recommended approach: non-blocking background correction**
1. Emit translation immediately via the current pipeline (no latency impact)
2. Simultaneously fire an async LLM call with the garbled Romanian text and a system prompt: *"This is live Romanian STT from a JW midweek/weekend meeting. Fix obvious STT recognition errors. Output corrected Romanian only. Do not translate."*
3. If the LLM returns within 2–3 seconds and the card is still visible, emit a `correction` Socket.IO event to update the displayed text

**Tradeoffs:**
- Cost: ~100 events per meeting × 2 meetings/week → ~200 LLM calls/week. At Gemini Flash pricing this is negligible.
- Latency: zero impact on initial display (non-blocking)
- Risk: LLM can hallucinate plausible-but-wrong corrections since it only sees English text, not the original audio. Mitigated by operating on the Romanian (not English) and keeping the prompt narrow.
- Complexity: requires a `correction` event on the client side to update an already-displayed card

**Alternative approaches considered:**
- Blocking pre/post LLM step: adds 200–400ms per event — noticeable at a live meeting
- LLM on English output: worse than Romanian input since translation already lost context

**Status:** Idea — not yet estimated or scoped
