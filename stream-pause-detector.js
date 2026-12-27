/**
 * Finds a pause between words in the incoming microphone audio.
 *
 * Google ends a recognition stream after ~305 s, so the server has to switch streams during speech.
 * Switching inside a word loses it on both sides; this lets the server switch in a pause instead.
 * The level is relative to recent speech because microphone gain and room noise differ per meeting.
 */
class StreamPauseDetector {
    constructor({ quietRatio = 0.5, quietChunks = 3, smoothing = 0.02 } = {}) {
        this.quietRatio = quietRatio;     // a chunk this far below the recent average is quiet
        this.quietChunks = quietChunks;   // consecutive quiet chunks (~85 ms each) that make a pause
        this.smoothing = smoothing;       // ~50 chunks (4 s) of memory
        this.averageLevel = 0;
        this.quietRun = 0;
    }

    /**
     * @param {Buffer} pcm - LINEAR16 mono chunk
     * @returns {boolean} true while the audio is in a pause
     */
    addChunk(pcm) {
        const samples = Math.floor(pcm.length / 2);
        if (samples === 0) return this.quietRun >= this.quietChunks;
        let sum = 0;
        let count = 0;
        // Every 4th sample is enough to measure loudness.
        for (let i = 0; i < samples; i += 4) {
            const value = pcm.readInt16LE(i * 2);
            sum += value * value;
            count++;
        }
        const level = Math.sqrt(sum / count);
        this.quietRun = level <= this.averageLevel * this.quietRatio ? this.quietRun + 1 : 0;
        this.averageLevel += (level - this.averageLevel) * (this.averageLevel === 0 ? 1 : this.smoothing);
        return this.quietRun >= this.quietChunks;
    }
}

module.exports = StreamPauseDetector;
