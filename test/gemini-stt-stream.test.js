'use strict';
const { expect } = require('chai');
const { WebSocketServer } = require('ws');
const { GeminiSttStream, Downsampler, dropRepeatedStart } = require('../gemini-stt-stream');

const tone = (hz, seconds) => {
    const b = Buffer.alloc(48000 * seconds * 2);
    for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(10000 * Math.sin((2 * Math.PI * hz * i) / 48000)), i * 2);
    return b;
};
const peak = (b) => { let m = 0; for (let i = 400; i < b.length; i += 2) m = Math.max(m, Math.abs(b.readInt16LE(i))); return m; };

describe('Gemini speech stream', () => {
    describe('Downsampler', () => {
        it('gives the same audio for any chunk size, at a third of the length', () => {
            const audio = tone(440, 1);
            const whole = new Downsampler().process(audio);
            const d = new Downsampler();
            const parts = [];
            for (let i = 0; i < audio.length; i += 8192) parts.push(d.process(audio.subarray(i, i + 8192)));
            expect(whole.length).to.equal(32000);
            expect(Buffer.concat(parts).equals(whole)).to.equal(true);
        });
        it('keeps speech frequencies and removes those that would fold back', () => {
            expect(peak(new Downsampler().process(tone(1000, 1)))).to.be.within(9500, 10500);
            expect(peak(new Downsampler().process(tone(12000, 1)))).to.be.below(200);
        });
        it('handles chunks shorter than one output sample', () => {
            const d = new Downsampler();
            let n = 0;
            for (let i = 0; i < 300; i++) n += d.process(Buffer.alloc(2)).length / 2;
            expect(n).to.equal(100);
        });
    });

    describe('dropRepeatedStart', () => {
        [
            ['adolescent. Câțiva ani', 'era probabil adolescent.', 'Câțiva ani'],
            [' a fi instruit. Tânărul Daniel', 'pentru a fi instruit.', 'Tânărul Daniel'],
            ['. Câțiva ani', 'era adolescent.', 'Câțiva ani'],
            ['adolescent,', 'era probabil adolescent.', ''],
            ['Tânărul Daniel', 'pentru a fi instruit.', 'Tânărul Daniel'],
            ['primele cuvinte', '', 'primele cuvinte'],
        ].forEach(([interim, last, want]) => it(`"${interim}" after "${last}"`, () => expect(dropRepeatedStart(interim, last)).to.equal(want)));
    });

    describe('session', () => {
        let wss, stream, onMessage, received;
        const timing = { setupMs: 300, lastWordsMs: 200, settleMs: 60, pingMs: 60, noTextMs: 150 };
        const start = (options = {}) => {
            stream = new GeminiSttStream({ apiKey: 'test', languageCode: 'ro-RO', url: `ws://localhost:${wss.address().port}`, timing: { ...timing, ...options } });
            stream.log = [];
            stream.on('data', d => stream.log.push([d.results[0].isFinal ? 'final' : 'interim', d.results[0].alternatives[0].transcript]));
            ['end', 'close'].forEach(e => stream.on(e, () => stream.log.push([e])));
            stream.on('error', e => stream.log.push(['error', e]));
            return stream;
        };
        const wait = ms => new Promise(r => setTimeout(r, ms));
        const interim = text => ({ serverContent: { interimInputTranscription: { text } } });
        const final = text => ({ serverContent: { inputTranscription: { text } } });
        beforeEach(done => {
            received = [];
            onMessage = (m, reply) => { if (m.setup) reply({ setupComplete: {} }); };
            wss = new WebSocketServer({ port: 0 }, done);
            wss.on('connection', (ws, req) => {
                received.key = req.headers['x-goog-api-key'];
                ws.on('message', raw => { const m = JSON.parse(raw); received.push(m); onMessage(m, o => ws.send(JSON.stringify(o)), ws); });
            });
        });
        afterEach(done => { if (stream) stream.close(); wss.clients.forEach(c => c.terminate()); wss.close(done); });

        it('sends audio written before the session opened, in order, and reports results', async () => {
            onMessage = (m, reply) => {
                if (m.setup) setTimeout(() => reply({ setupComplete: {} }), 50);
                else if (m.realtimeInput.audio && received.length === 3) { reply(interim('Bună')); reply(final(' . Bună ziua.')); reply(interim('ziua. Dragi')); }
            };
            start();
            stream.write(tone(300, 0.1)); stream.write(tone(300, 0.2));
            await wait(150);
            expect(received.key).to.equal('test');
            expect(received[0].setup.inputAudioTranscription.languageCodes).to.deep.equal(['ro-RO']);
            expect(received.slice(1).map(m => Buffer.from(m.realtimeInput.audio.data, 'base64').length)).to.deep.equal([3200, 6400]);
            expect(stream.log).to.deep.equal([['interim', 'Bună'], ['final', 'Bună ziua.'], ['interim', 'Dragi']]);
        });
        it('end() waits for the last final, then ends once', async () => {
            onMessage = (m, reply) => {
                if (m.setup) { reply({ setupComplete: {} }); reply(interim('ultimele')); }
                else if (m.realtimeInput.audioStreamEnd) setTimeout(() => reply(final('ultimele cuvinte.')), 100);
            };
            start(); await wait(50); stream.end();
            expect(stream.writable).to.equal(false);
            await wait(300);
            expect(stream.log).to.deep.equal([['interim', 'ultimele'], ['final', 'ultimele cuvinte.'], ['end'], ['close']]);
        });
        it('shows heard words even when their final never comes', async () => {
            onMessage = (m, reply) => { if (m.setup) { reply({ setupComplete: {} }); reply(interim('cuvinte auzite')); } };
            start(); await wait(50); stream.end(); await wait(300);
            expect(stream.log).to.deep.equal([['interim', 'cuvinte auzite'], ['final', 'cuvinte auzite'], ['end'], ['close']]);
        });
        it('end() with nothing pending finishes quickly', async () => {
            start(); await wait(50); stream.end(); await wait(120);
            expect(stream.log).to.deep.equal([['end'], ['close']]);
        });
        const failsWith = (pattern, unsent) => {
            expect(stream.log.length).to.equal(1);
            const [kind, e] = stream.log[0];
            expect(kind).to.equal('error');
            expect(e.geminiFailure).to.equal(true);
            expect(e.message).to.match(pattern);
            expect(e.unsentAudio.length).to.equal(unsent);
            expect(stream.writable).to.equal(false);
        };
        it('a refused session is one error that gives the unsent audio back', async () => {
            onMessage = (m, reply, ws) => ws.close(1011, 'credits are depleted');
            start(); stream.write(tone(300, 0.1)); await wait(150);
            failsWith(/1011.*credits/, 1);
        });
        it('a session that never opens is an error', async () => {
            onMessage = () => {};
            start(); stream.write(tone(300, 0.1)); await wait(450);
            failsWith(/did not open/, 1);
        });
        it('a dropped connection is an error', async () => {
            start(); await wait(50); wss.clients.forEach(c => c.terminate()); await wait(50);
            failsWith(/connection closed/, 0);
        });
        it('a dropped connection still delivers the words already heard', async () => {
            onMessage = (m, reply) => { if (m.setup) { reply({ setupComplete: {} }); reply(interim('cuvinte auzite')); } };
            start(); await wait(50); wss.clients.forEach(c => c.terminate()); await wait(50);
            expect(stream.log.map(e => e[0])).to.deep.equal(['interim', 'final', 'error']);
            expect(stream.log[1][1]).to.equal('cuvinte auzite');
        });
        it('a connection that stops answering is an error', async () => {
            wss.on('connection', ws => { ws._receiver.removeAllListeners('ping'); });
            start(); await wait(350);
            failsWith(/stopped answering/, 0);
        });
        it('speech with no text coming back is an error', async () => {
            onMessage = (m, reply) => { if (m.setup) { reply({ setupComplete: {} }); reply({ serverContent: {}, voiceActivity: { type: 'ACTIVITY_START' } }); } };
            start(); await wait(300);
            failsWith(/no text/, 0);
        });
        it('nothing is emitted after an error, and late writes are ignored', async () => {
            start(); await wait(50); wss.clients.forEach(c => c.terminate()); await wait(50);
            expect(stream.write(tone(300, 0.1))).to.equal(false);
            stream.end(); await wait(100);
            expect(stream.log.length).to.equal(1);
        });
    });
});
