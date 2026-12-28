// Preloaded into server.js by stream-handover.test.js: scripted speech recognition and translation, no network.
const fs = require('fs');
const Module = require('module');
const { EventEmitter } = require('events');

const scenario = process.env.FAKE_SCENARIO;
const script = JSON.parse(process.env.FAKE_SCRIPT || 'null'); // [[ms after the first audio, text, isFinal, translation]]
const report = (msg) => process.send && process.send(msg);

const realRead = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
    const content = realRead.call(fs, file, ...rest);
    if (!String(file).endsWith('config.json')) return content;
    const config = JSON.parse(content);
    config.stream.durationLimitMs = Number(process.env.FAKE_LIMIT_MS);
    return JSON.stringify(config);
};

let opened = 0;
class FakeStream extends EventEmitter {
    constructor() {
        super();
        this.id = opened++;
        this.writable = true;
        this.bytes = 0;
        report({ ev: 'open', id: this.id });
    }
    result(transcript, isFinal) {
        this.emit('data', { results: [{ isFinal, alternatives: [{ transcript }] }] });
    }
    write(chunk) {
        if (!this.bytes && this.id === 0) {
            if (script) for (const [ms, text, isFinal] of script) setTimeout(() => this.result(text, isFinal), ms);
            else this.result('first words heard before the switch', false);
        }
        this.bytes += chunk.length;
        report({ ev: 'audio', id: this.id, first: chunk.readInt16LE(0) });
        return true;
    }
    end() {
        this.writable = false;
        report({ ev: 'end', id: this.id });
        if (this.id > 0) return;
        if (scenario === 'silent') return; // Google never answers
        setTimeout(() => {
            if (scenario === 'error') { this.emit('error', new Error('fake failure while finishing')); return; }
            this.result('first words heard before the switch and the last words too', true);
            this.emit('end');
            this.emit('close');
        }, 200);
    }
}

const realLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === '@google-cloud/speech') {
        return { SpeechClient: class { streamingRecognize() { return new FakeStream(); } } };
    }
    if (request === '@google-cloud/translate') {
        return { v3: { TranslationServiceClient: class {
            async translateText({ contents, glossaryConfig }) {
                report({ ev: 'translate', glossary: glossaryConfig?.glossary.split('/').pop() || null });
                await new Promise(r => setTimeout(r, 150));
                const translations = contents.map((content) => {
                    const text = content.replace(/^(?:Dear brothers and sisters|Chers frères et sœurs),\n/, '');
                    const greeting = text === content || scenario === 'greeting-lost' ? '' : 'Dragi frați și surori,\n';
                    return { translatedText: greeting + ((script || []).find(s => s[1] === text)?.[3] || text) };
                });
                return [{ translations, glossaryTranslations: translations }];
            }
        } } };
    }
    return realLoad.call(this, request, ...rest);
};
