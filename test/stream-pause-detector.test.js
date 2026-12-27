const { expect } = require('chai');
const StreamPauseDetector = require('../stream-pause-detector');

const chunk = (amplitude) => {
    const pcm = Buffer.alloc(8192);
    for (let i = 0; i < 4096; i++) pcm.writeInt16LE(Math.round(amplitude * Math.sin(i / 5)), i * 2);
    return pcm;
};

describe('StreamPauseDetector', () => {
    const feed = (detector, amplitude, times) => {
        let last;
        for (let i = 0; i < times; i++) last = detector.addChunk(chunk(amplitude));
        return last;
    };

    it('reports no pause during steady speech', () => {
        expect(feed(new StreamPauseDetector(), 8000, 60)).to.equal(false);
    });

    it('reports a pause after three quiet chunks, not two', () => {
        const detector = new StreamPauseDetector();
        feed(detector, 8000, 60);
        expect(feed(detector, 500, 2)).to.equal(false);
        expect(feed(detector, 500, 1)).to.equal(true);
        expect(feed(detector, 8000, 1)).to.equal(false);
    });

    it('adapts to a quiet microphone and to room noise', () => {
        const detector = new StreamPauseDetector();
        feed(detector, 600, 60);
        expect(feed(detector, 400, 3)).to.equal(false);
        expect(feed(detector, 90, 3)).to.equal(true);
    });

    it('accepts an empty chunk', () => {
        expect(new StreamPauseDetector().addChunk(Buffer.alloc(0))).to.equal(false);
    });
});
