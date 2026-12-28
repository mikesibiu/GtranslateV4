/**
 * Google limits a recognition stream to ~305 s. The server used to drop the old stream at 290 s with
 * everything it had heard but not yet shown. Runs the real server against scripted speech recognition.
 */
const net = require('net');
const path = require('path');
const { fork } = require('child_process');
const { expect } = require('chai');
const { io } = require('socket.io-client');

const wait = (ms) => new Promise(r => setTimeout(r, ms));
const chunk = (tag) => { // loud audio; the first sample identifies the chunk
    const pcm = Buffer.alloc(8192);
    for (let i = 1; i < 4096; i++) pcm.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
    pcm.writeInt16LE(tag, 0);
    return pcm;
};

describe('planned handover between recognition streams', function () {
    this.timeout(20000);
    let server, socket, events, shown, output;

    async function start(scenario, limitMs = 1000, script = null, [sourceLanguage, targetLang] = ['ro-RO', 'en'], sent = null, translation = null) {
        const port = await new Promise((resolve) => { // a port that is free right now
            const probe = net.createServer().listen(0, () => {
                const free = probe.address().port;
                probe.close(() => resolve(free));
            });
        });
        if (sent) script.push([1e6, sent, true, translation]); // what Google should be sent, never heard
        events = [];
        shown = [];
        const env = {
            ...process.env, PORT: port, FAKE_SCENARIO: scenario, FAKE_LIMIT_MS: limitMs, FAKE_SCRIPT: JSON.stringify(script), NODE_ENV: 'test', APP_PASSWORD: '', DATABASE_URL: '',
            GOOGLE_CREDENTIALS_JSON: JSON.stringify({ project_id: 'fake', client_email: 'a@example.test', private_key: 'x' }),
        };
        server = fork(path.join(__dirname, '..', 'server.js'), [], {
            env, silent: true, execArgv: ['-r', path.join(__dirname, 'helpers', 'fake-google.js')],
        });
        output = '';
        server.stdout.on('data', d => { output += d; });
        server.stderr.on('data', d => { output += d; });
        server.on('message', m => events.push(m));
        socket = io(`http://localhost:${port}`, { transports: ['websocket'], reconnectionDelay: 100, reconnectionDelayMax: 200 });
        socket.on('translation-result', d => shown.push(d.translated));
        await new Promise((resolve) => {
            socket.on('streaming-started', resolve);
            socket.on('connect', () => socket.emit('start-streaming', { sourceLanguage, targetLang, mode: 'talks' }));
        });
    }
    async function speak(ms, state = { tag: 1 }) {
        for (const until = Date.now() + ms; Date.now() < until; await wait(50)) socket.emit('audio-data', chunk(state.tag++));
        return state;
    }
    const audioTags = () => events.filter(e => e.ev === 'audio').map(e => e.first);

    afterEach(async () => {
        socket.close();
        const exited = new Promise(resolve => server.once('exit', resolve));
        server.kill('SIGKILL');
        await exited;
    });

    it('shows the last words of the old stream and passes every audio chunk on, once and in order', async () => {
        await start('final');
        const { tag } = await speak(1800);
        await wait(300);
        expect(shown.join(' ')).to.contain('and the last words too');
        expect(events.filter(e => e.ev === 'open').length).to.be.at.least(2);
        expect(audioTags()).to.deep.equal(Array.from({ length: tag - 1 }, (_, i) => i + 1));
    });

    it('switches streams when the old one fails while finishing', async () => {
        await start('error');
        await speak(1800);
        expect(events.some(e => e.ev === 'audio' && e.id === 1)).to.equal(true);
    });

    it('switches streams when Google never finishes the old one', async () => {
        await start('silent');
        const { tag } = await speak(6500);
        await wait(300);
        expect(events.some(e => e.ev === 'audio' && e.id === 1)).to.equal(true);
        expect(audioTags()).to.deep.equal(Array.from({ length: tag - 1 }, (_, i) => i + 1));
    });

    for (const [languages, glossary] of [[['ro-RO', 'en'], 'ro-en-religious-terms'], [['en-US', 'ro'], null]]) {
        it(`translates ${languages.join(' to ')} with ${glossary || 'no'} glossary`, async () => {
            await start('script', 60000, [[0, 'Good evening to all the brothers.', true]], languages);
            await speak(600);
            expect(events.filter(e => e.ev === 'translate').map(e => e.glossary)).to.deep.equal([glossary]);
            expect(shown).to.have.length(1);
        });
    }

    for (const [scenario, requests] of [['script', 1], ['greeting-lost', 2]]) {
        it(`addresses a group in Romanian and never shows the added greeting (${scenario})`, async () => {
            await start(scenario, 60000, [[0, 'Do you remember when you arrived?', true, 'Vă amintiți când ați ajuns?']], ['en-US', 'ro']);
            await speak(900);
            expect(events.filter(e => e.ev === 'translate')).to.have.length(requests);
            expect(shown).to.deep.equal(['Vă amintiți când ați ajuns?']);
        });
    }

    it('French to Romanian: group address, terms, repaired hearing, and numbers as Google converts them', async () => {
        await start('script', 60000, [[0, "avec l'aide de géant les 144000 anciens vous aident au verset 4 de Révélation 21", true],
        ], ['fr-FR', 'ro'], "avec l'aide de Jéhovah les 144 000 anciens vous aident au verset 4 de Révélation 21",
        'cu ajutorul lui Iehova cei 144.000 de absolvenți vă ajută în Apocalipsa 21, versetul 4');
        await speak(900);
        expect(events.filter(e => e.ev === 'translate').map(e => e.glossary)).to.deep.equal([null]);
        expect(shown).to.deep.equal(['cu ajutorul lui Iehova cei 144.000 de bătrâni vă ajută în Revelația 21, versetul 4']);
    });

    it('shows a new sentence that differs from the last one by a word', async () => {
        await start('script', 60000, [
            [0, 'Și cuvântul era cu Dumnezeu.', true, 'And the word was with God.'],
            [500, 'Și cuvântul era un dumnezeu.', true, 'And the word was a god.'],
        ]);
        await speak(1200);
        expect(shown).to.have.length(2);
        expect(shown[1]).to.match(/was a god/i);
    });

    it('does not show a sentence again when only its translation is reworded', async () => {
        await start('script', 60000, [
            [0, 'Frații au mers în oraș ca să predice azi.', false, 'The brothers went to the city to preach today.'],
            [500, 'Frații au mers în oraș ca să predice azi. Chiar acum.', true, 'Today to preach the city the brothers went to.'],
        ]);
        await speak(1200);
        expect(shown).to.deep.equal(['The brothers went to the city to preach today.']);
        expect(output).to.contain('POST-TRANSLATION DUPLICATE');
    });

    it('survives Stop during the handover followed by a late stream error', async () => {
        await start('error');
        await speak(500);
        while (!events.some(e => e.ev === 'end')) await wait(10);
        socket.emit('stop-streaming');
        await wait(600);
        expect(events.filter(e => e.ev === 'open').length).to.equal(1);
        expect(server.exitCode).to.equal(null);
        expect(output).to.not.match(/uncaught/i);
        await new Promise(resolve => { // the same connection can start again
            socket.once('streaming-started', resolve);
            socket.emit('start-streaming', { sourceLanguage: 'ro-RO', targetLang: 'en', mode: 'talks' });
        });
        await speak(200);
        expect(events.some(e => e.ev === 'audio' && e.id === 1)).to.equal(true);
    });
});
