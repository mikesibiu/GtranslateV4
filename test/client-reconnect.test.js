/**
 * A dropped connection must not end the meeting (2026-12-24, 20:07: the page stopped recording on
 * "transport close" and the rest of the meeting was not translated). Loads the real page and client.
 */
const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');

function loadPage() {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const scripts = [...html.matchAll(/<script\s+src="\/([^"]+)"/g)].map(m => m[1]).filter(s => !s.startsWith('socket.io/'));
    const { window } = new JSDOM(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ''), {
        runScripts: 'outside-only', url: 'https://translate.example.test/', pretendToBeVisual: true,
    });
    const handlers = {};
    const sent = [];
    const socket = { connected: true, on(evt, cb) { handlers[evt] = cb; }, emit(evt, data) { sent.push([evt, data]); } };
    let options;
    window.io = (opts) => { options = opts; return socket; };
    window.speechSynthesis = { getVoices: () => [], addEventListener() {}, cancel() {}, speak() {}, resume() {} };
    window.SpeechSynthesisUtterance = function () {};
    window.console = { log() {}, warn() {}, info() {}, debug() {}, error() {} };
    window.alert = () => {};
    window.fetch = async () => ({ ok: true });
    window.eval(scripts.map(s => fs.readFileSync(path.join(ROOT, s), 'utf8')).join('\n;\n') + '\n;window.__app = app;');
    const app = window.__app;
    const drop = (reason) => { socket.connected = false; handlers.disconnect(reason); };
    const reconnect = () => { socket.connected = true; handlers.connect(); };
    return { app, sent, drop, reconnect, options, status: () => window.document.querySelector('.status').textContent, window, handlers };
}

describe('client keeps translating after a dropped connection', () => {
    let page;
    beforeEach(() => {
        page = loadPage();
        page.app.isRecording = true; // microphone capture itself needs a real browser
        page.app.offlineAudio = [];
        page.app.streamingRequest = { sourceLanguage: 'ro-RO', targetLang: 'en', mode: 'earbuds' };
    });
    afterEach(() => { page.app.stopLatencyMonitoring(); page.window.close(); });

    it('keeps recording and says it is reconnecting', () => {
        page.drop('transport close');
        expect(page.app.isRecording).to.equal(true);
        expect(page.status()).to.match(/reconnecting/i);
    });

    it('restarts streaming with the same settings, then sends the audio of the gap in order', () => {
        page.drop('ping timeout');
        page.app.sendAudio('a');
        page.app.sendAudio('b');
        expect(page.sent).to.deep.equal([]);
        page.reconnect();
        expect(page.sent).to.deep.equal([['start-streaming', page.app.streamingRequest], ['voice', false], ['audio-data', 'a'], ['audio-data', 'b']]);
        page.app.sendAudio('c');
        expect(page.sent[page.sent.length - 1]).to.deep.equal(['audio-data', 'c']);
    });

    it('bills the minutes before the drop once, after reconnecting', () => {
        const billed = [];
        page.app.trackBilling = (type, amount) => billed.push([type, Math.round(amount)]);
        page.app.currentSourceLanguage = 'ro-RO';
        page.app.sttStartTime = Date.now() - 3 * 60000;
        page.drop('transport close');
        expect(billed).to.deep.equal([]);
        page.reconnect();
        page.drop('transport close');
        page.reconnect();
        expect(billed).to.deep.equal([['stt', 3]]);
    });

    it('keeps only the latest audio of a long gap', () => {
        page.drop('transport close');
        for (let i = 0; i < 1000; i++) page.app.sendAudio(i);
        page.reconnect();
        const audio = page.sent.filter(([evt]) => evt === 'audio-data').map(([, data]) => data);
        expect(audio.length).to.be.within(100, 250);
        expect(audio[audio.length - 1]).to.equal(999);
    });

    it('stops when the server refuses the client', () => {
        page.drop('io server disconnect');
        expect(page.app.isRecording).to.equal(false);
        expect(page.status()).to.equal('Disconnected from server');
    });

    it('stops and explains when the server cannot start a stream', () => {
        page.drop('transport close');
        page.reconnect();
        expect(page.status()).to.not.match(/listening/i);
        page.handlers['start-error']({ message: 'no stream' });
        expect(page.app.isRecording).to.equal(false);
        expect(page.status()).to.contain('no stream');
    });

    it('does not start streaming on connect when nothing was being recorded', () => {
        page.app.isRecording = false;
        page.drop('transport close');
        page.reconnect();
        expect(page.sent).to.deep.equal([]);
    });

    it('never gives up reconnecting', () => expect(page.options.reconnectionAttempts).to.equal(Infinity));
});
