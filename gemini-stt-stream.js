'use strict';

/**
 * Gemini Transcribe Live as a drop-in for the Google Speech V1 streaming object.
 *
 * It offers what server.js uses of that object: write(48 kHz PCM16), end(), writable, destroyed, and
 * the events data ({ results: [{ isFinal, alternatives: [{ transcript }] }] }), error, end and close.
 *
 * Any failure delivers the words already heard, then is emitted once as an error with `geminiFailure: true`, so the server can count it and
 * fall back to Google Speech. `unsentAudio` holds audio that never left because the session did not open.
 */
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const GEMINI_STT_MODEL = 'gemini-transcribe-live-1';
const GEMINI_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const DEFAULT_TIMING = {
    setupMs: 5000, // session must open within this time
    lastWordsMs: 3000, // after end(): longest wait for the final text of words already heard
    settleMs: 1500, // after end(): wait when nothing is pending, or for one more final
    pingMs: 5000, // two missed pongs mean the connection is dead
    noTextMs: 30000 // speech was detected but no text came back (singing can look like speech)
};

/** 48 kHz → 16 kHz PCM16 with a low-pass filter; keeps its state between chunks of any size. */
class Downsampler {
    constructor() {
        const taps = 63, cutoff = 7000 / 48000, mid = (taps - 1) / 2;
        const h = Array.from({ length: taps }, (_, i) => {
            const x = i - mid;
            const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
            return sinc * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1)));
        });
        const sum = h.reduce((a, b) => a + b, 0);
        this.h = Float64Array.from(h, v => v / sum);
        this.tail = new Float64Array(taps - 1);
        this.phase = 0; // samples to skip before the next output
    }

    process(chunk) {
        const n = chunk.length >> 1, keep = this.tail.length;
        const x = new Float64Array(keep + n);
        x.set(this.tail);
        for (let i = 0; i < n; i++) x[keep + i] = chunk.readInt16LE(i * 2);
        const out = Buffer.alloc(Math.max(0, Math.ceil((n - this.phase) / 3)) * 2);
        let o = 0, i = this.phase;
        for (; i < n; i += 3) {
            let v = 0;
            for (let k = 0; k <= keep; k++) v += this.h[k] * x[i + k];
            out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), o);
            o += 2;
        }
        this.phase = i - n;
        this.tail = x.slice(n);
        return out;
    }
}

const LEADING_PUNCTUATION = /^[\s.,:;!?…]+/; // left over from the sentence before
const wordKey = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Live text after a final starts with that final's last words again ("…adolescent." → "adolescent. Câțiva"). */
function dropRepeatedStart(interim, lastFinal) {
    const words = interim.replace(/^[^\p{L}\p{N}]+/u, '').split(/\s+/).filter(Boolean);
    const before = lastFinal.split(/\s+/).map(wordKey).filter(Boolean);
    for (let n = Math.min(8, words.length, before.length); n > 0; n--) {
        if (words.slice(0, n).every((w, i) => wordKey(w) === before[before.length - n + i])) {
            return words.slice(n).join(' ');
        }
    }
    return words.join(' ');
}

class GeminiSttStream extends EventEmitter {
    constructor({ apiKey, languageCode, url = GEMINI_URL, timing = {} }) {
        super();
        this.timing = { ...DEFAULT_TIMING, ...timing };
        this.writable = true;
        this.readable = true;
        this.destroyed = false;
        this.ready = false;
        this.ending = false;
        this.queue = []; // original chunks, held until the session is open
        this.pending = ''; // words heard but not final yet
        this.lastFinal = '';
        this.downsampler = new Downsampler();
        this.timers = {};
        this.missedPongs = 0;

        this.ws = new WebSocket(url, { headers: { 'x-goog-api-key': apiKey }, handshakeTimeout: this.timing.setupMs });
        this.timers.setup = setTimeout(() => this.fail('session did not open in time'), this.timing.setupMs);
        this.ws.on('open', () => this.send({
            setup: {
                model: `models/${GEMINI_STT_MODEL}`,
                generationConfig: { responseModalities: ['TEXT'] },
                inputAudioTranscription: { languageCodes: [languageCode] }
            }
        }));
        this.ws.on('message', (raw) => this.onMessage(raw));
        this.ws.on('pong', () => { this.missedPongs = 0; });
        this.ws.on('error', (e) => this.fail(e.message));
        this.ws.on('close', (code, reason) => {
            if (this.ending) this.finish();
            else this.fail(`connection closed (${code}) ${reason}`);
        });
    }

    send(message) {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
    }

    sendAudio(chunk) {
        const data = this.downsampler.process(chunk);
        if (data.length) this.send({ realtimeInput: { audio: { data: data.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
    }

    write(chunk) {
        if (!this.writable) return false;
        if (this.ready) this.sendAudio(chunk);
        else this.queue.push(chunk);
        return true;
    }

    /** Close the sending side: the last words are still delivered, then end and close follow. */
    end() {
        if (this.ending || this.destroyed) return;
        this.ending = true;
        this.writable = false;
        if (this.ready) this.closeAudio();
    }

    closeAudio() {
        this.send({ realtimeInput: { audioStreamEnd: true } });
        this.waitForLastWords();
    }

    waitForLastWords() {
        clearTimeout(this.timers.last);
        this.timers.last = setTimeout(() => this.finish(), this.pending ? this.timing.lastWordsMs : this.timing.settleMs);
    }

    onMessage(raw) {
        if (this.destroyed) return;
        let message;
        try { message = JSON.parse(raw); } catch (e) { return; }
        if (message.setupComplete) return this.onReady();

        const content = message.serverContent || {};
        const interim = dropRepeatedStart(content.interimInputTranscription?.text || '', this.lastFinal);
        const final = (content.inputTranscription?.text || '').replace(LEADING_PUNCTUATION, '').trim();
        if (message.voiceActivity?.type === 'ACTIVITY_START' && !this.timers.noText) {
            this.timers.noText = setTimeout(() => this.fail('speech detected but no text returned'), this.timing.noTextMs);
        }
        if (interim || final || message.voiceActivity?.type === 'ACTIVITY_END') {
            clearTimeout(this.timers.noText);
            this.timers.noText = null;
        }
        if (interim) {
            this.pending = interim;
            this.result(interim, false);
        }
        if (final) {
            this.pending = '';
            this.lastFinal = final;
            this.result(final, true);
        }
        if (this.ending && (interim || final)) this.waitForLastWords();
    }

    onReady() {
        clearTimeout(this.timers.setup);
        this.ready = true;
        for (const chunk of this.queue) this.sendAudio(chunk);
        this.queue = [];
        this.timers.ping = setInterval(() => {
            if (this.missedPongs >= 2) return this.fail('connection stopped answering');
            this.missedPongs++;
            if (this.ws.readyState === WebSocket.OPEN) this.ws.ping();
        }, this.timing.pingMs);
        if (this.ending) this.closeAudio();
    }

    result(transcript, isFinal) {
        this.emit('data', { results: [{ isFinal, alternatives: [{ transcript }] }] });
    }

    finish() {
        if (this.destroyed) return;
        const words = this.pending;
        this.pending = '';
        this.close();
        if (words) this.result(words, true); // never confirmed, but heard: show them rather than lose them
        this.emit('end');
        this.emit('close');
    }

    fail(reason) {
        if (this.destroyed) return;
        const unsentAudio = this.queue;
        const words = this.pending;
        this.pending = '';
        this.close();
        if (words) this.result(words, true);
        this.emit('error', Object.assign(new Error(`Gemini transcription: ${reason}`), { geminiFailure: true, unsentAudio }));
    }

    close() {
        this.destroyed = true;
        this.writable = false;
        this.queue = [];
        Object.values(this.timers).forEach(clearTimeout); // also clears the ping interval
        this.ws.on('error', () => {}); // closing a socket that is still connecting raises an error
        this.ws.close();
    }
}

module.exports = { GeminiSttStream, Downsampler, dropRepeatedStart, GEMINI_STT_MODEL };
