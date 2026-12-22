// Tests for the reel-editor skill. They make small clips with ffmpeg, cut reels from them and measure the result.
// Run with: node --test plugin/tests/reel.test.mjs   (needs a Mac with ffmpeg)
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REEL = path.join(path.dirname(fileURLToPath(import.meta.url)), '../skills/reel-editor/scripts/reel.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function ff(...args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...args], { maxBuffer: 1 << 30 });
  assert.equal(r.status, 0, r.stderr?.toString().slice(-1500));
  return r;
}
function reel(...args) {
  return new Promise((resolve) => {
    const child = spawn('node', [REEL, ...args], { cwd: dir });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}
let plans = 0;
/** Every plan gets its own folder, so that the tests can run side by side. */
async function render(plan) {
  const at = path.join(dir, `plan-${++plans}`);
  fs.mkdirSync(at);
  fs.writeFileSync(path.join(at, 'plan.json'), JSON.stringify(plan));
  const r = await reel('render', path.join(at, 'plan.json'));
  return { ...r, at, file: path.join(at, 'out', plan.output ?? 'reel.mp4') };
}
async function good(plan) {
  const r = await render(plan);
  assert.equal(r.code, 0, r.out);
  return r;
}
async function bad(plan, message) {
  const r = await render(plan);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, message);
  assert.doesNotMatch(r.out, /\n\s+at /, 'a clear message, not a stack trace');
}
/** The colour (r, g, b) of an area in every frame. */
function colours(file, [x, y, w, h], extra = []) {
  const r = ff(...extra, '-i', file, '-vf', `crop=${w}:${h}:${x}:${y},scale=1:1:flags=area,scale=in_color_matrix=bt709:in_range=tv,format=rgb24`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-');
  return Array.from({ length: r.stdout.length / 3 }, (_, i) => [...r.stdout.subarray(i * 3, i * 3 + 3)]);
}
const near = (a, b, tolerance) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
/** Loudness in dB of one stretch of sound. */
function db(file, from, to) {
  const r = ff('-i', file, '-map', '0:a:0', '-af', `atrim=${from}:${to},volumedetect`, '-f', 'null', '-');
  return Number(/mean_volume: (-?[\d.]+|-inf)/.exec(r.stderr)[1].replace('-inf', '-120'));
}
/** Loudness as people hear it, in LUFS. */
function lufs(file, from, to) {
  const r = ff('-i', file, '-map', '0:a:0', '-af', `atrim=${from}:${to},ebur128=framelog=quiet`, '-f', 'null', '-');
  return Number(/I:\s+(-?[\d.]+) LUFS/.exec(r.stderr)[1]);
}
const clip = (name) => path.join(dir, name);

before(() => {
  // Every frame n of "count" has the brightness 16 + n: this shows exactly which frame is on screen.
  const count = (rate, seconds, size, ...rest) => ['-f', 'lavfi', '-i', `nullsrc=s=${size}:r=${rate}:d=${seconds},format=yuv420p,geq=lum='16+mod(N,200)':cb=128:cr=128`, ...rest];
  const x264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0'];
  ff(...count(30, 6, '108x192'), ...x264, clip('count30.mp4'));
  ff(...count(120, 1.6, '108x192'), ...x264, clip('count120.mp4'));
  ff(...count('24000/1001', 1, '108x192'), ...x264, clip('film.mp4'));
  // White flashes and beeps at exactly 1.0 and 2.0 s.
  ff('-f', 'lavfi', '-i', "color=black:s=108x192:r=60:d=3,drawbox=c=white:t=fill:enable='between(t,0.999,1.099)+between(t,1.999,2.099)'",
    '-f', 'lavfi', '-i', "aevalsrc='0.5*sin(2*PI*1000*t)*(between(t,1,1.1)+between(t,2,2.1))':s=44100:d=3", ...x264, '-c:a', 'aac', clip('flash.mov'));
  // Red on the left, green in the middle, blue on the right.
  ff('-f', 'lavfi', '-i', 'color=0x00a000:s=1920x1080:r=30:d=2,drawbox=x=0:w=640:c=0xc00000:t=fill,drawbox=x=1280:w=640:c=0x0000c0:t=fill',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', ...x264, clip('wide.mp4'));
  // The same, stored sideways as phones do; upright it is red at the bottom.
  ff('-display_rotation', '90', '-i', clip('wide.mp4'), '-c', 'copy', clip('phone.mov'));
  // Voice-like noise in one clip, background noise in another, and music.
  ff('-f', 'lavfi', '-i', 'color=gray:s=108x192:r=30:d=4', '-f', 'lavfi', '-i', 'anoisesrc=c=pink:r=48000:a=0.05:d=4:seed=1', '-shortest', ...x264, '-c:a', 'aac', clip('voice.mov'));
  ff('-f', 'lavfi', '-i', 'color=gray:s=108x192:r=30:d=4', '-f', 'lavfi', '-i', 'anoisesrc=c=pink:r=48000:a=0.9:d=4:seed=2', '-shortest', ...x264, '-c:a', 'aac', clip('loud.mov'));
  ff('-f', 'lavfi', '-i', 'sine=f=440:r=44100:d=3', clip('music.wav'));
  // An iPhone-like HDR clip of colours whose ordinary values are known.
  ff('-f', 'lavfi', '-i', 'color=0x808080:s=216x384:r=30:d=1', '-vf', 'scale=out_color_matrix=bt2020nc:out_primaries=bt2020:out_transfer=arib-std-b67:out_range=tv,format=yuv420p10le',
    '-c:v', 'libx265', '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc', '-tag:v', 'hvc1', clip('hdr.mov'));
  ff('-f', 'lavfi', '-i', 'color=0x2060c0:s=600x400', '-frames:v', '1', clip('photo 100%.png'));
  // A photo as an iPhone stores it: HEIC, sideways, with a note saying how to turn it. Upright, its lower half is red.
  ff('-f', 'lavfi', '-i', 'color=0x2060c0:s=800x600,drawbox=x=400:w=400:c=0xc00000:t=fill', '-frames:v', '1', clip('sideways.png'));
  const heic = spawnSync('swift', ['-e', `import ImageIO; import Foundation
    let s = CGImageSourceCreateWithURL(URL(fileURLWithPath: "${clip('sideways.png')}") as CFURL, nil)!
    let d = CGImageDestinationCreateWithURL(URL(fileURLWithPath: "${clip('photo.heic')}") as CFURL, "public.heic" as CFString, 1, nil)!
    CGImageDestinationAddImage(d, CGImageSourceCreateImageAtIndex(s, 0, nil)!, [kCGImagePropertyOrientation: 6] as CFDictionary); print(CGImageDestinationFinalize(d))`]);
  assert.equal(heic.stdout.toString().trim(), 'true', heic.stderr.toString());
});

describe('picture', { concurrency: 3 }, () => {
  it('cuts on the exact frame, and shows text exactly as long as its shot', async () => {
    const { file, at } = await good({
      style: { background: '#ff0000' },
      shots: [
        { clip: clip('count30.mp4'), from: 1, to: 2 },
        { clip: clip('count30.mp4'), from: 3, to: 3.5, text: 'A text that is wide enough' },
        { clip: clip('count30.mp4'), from: 0.5, to: 2.5, speed: 2, text: 'A text that is wide enough' },
        { clip: clip('count120.mp4'), from: 0.5, to: 1, speed: 0.25 },
      ],
    });
    const wanted = [
      ...Array.from({ length: 30 }, (_, i) => 30 + i),
      ...Array.from({ length: 15 }, (_, i) => 90 + i),
      ...Array.from({ length: 30 }, (_, i) => 15 + 2 * i),
      ...Array.from({ length: 60 }, (_, i) => 60 + i),
    ];
    const luma = ff('-i', path.join(at, 'out/clean.mov'), '-vf', 'crop=200:200:400:1500,scale=1:1:flags=area,format=yuv420p,extractplanes=y', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-').stdout;
    assert.deepEqual([...luma].map((v) => v - 16), wanted);
    const strip = colours(file, [440, 300, 200, 6]);
    assert.equal(strip.length, 135);
    const red = strip.map(([r, g]) => r - g > 60);
    assert.deepEqual([red.indexOf(true), red.lastIndexOf(true)], [30, 74]);
    assert.ok(red.slice(30, 75).every(Boolean), 'the same text in two shots stays without a gap');
  });

  it('keeps sound and picture together, also when a cut falls between two frames', async () => {
    const { file } = await good({
      shots: [
        { clip: clip('flash.mov'), from: 0.507, to: 1.507 },
        { clip: clip('flash.mov'), from: 1.5, to: 2.5, speed: 0.5, sound: 'natural' },
        { clip: clip('flash.mov'), from: 0, to: 1.5, speed: 1.5, sound: 'voice' },
      ],
    });
    const bright = colours(file, [0, 0, 1080, 1920]).map(([r]) => r > 128);
    const flashes = bright.flatMap((b, i) => (b && !bright[i - 1] ? [i / 30] : []));
    const pcm = ff('-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', '-').stdout;
    const loud = Array.from({ length: Math.floor(pcm.length / 160) }, (_, i) => {
      let peak = 0;
      for (let j = 0; j < 80; j++) peak = Math.max(peak, Math.abs(pcm.readInt16LE((i * 80 + j) * 2)));
      return peak > 1500;
    });
    const beeps = loud.flatMap((b, i) => (b && !loud.slice(Math.max(0, i - 10), i).includes(true) ? [i / 100] : []));
    for (const [i, at] of [0.493, 2, 3 + 1 / 1.5].entries()) {
      assert.ok(Math.abs(flashes[i] - at) < 0.035, `flash ${flashes} should be at ${at}`);
      assert.ok(Math.abs(beeps[i] - at) < 0.05, `beep ${beeps} should be at ${at}`);
    }
    assert.equal(flashes.length, 3);
    assert.equal(beeps.length, 3);
  });

  it('fills the frame, follows the focus, blurs the sides and turns phone clips upright', async () => {
    const { at } = await good({
      shots: [
        { clip: clip('wide.mp4'), from: 0, to: 0.5 },
        { clip: clip('wide.mp4'), from: 0, to: 0.5, focus: [0, 0.5] },
        { clip: clip('wide.mp4'), from: 0, to: 0.5, focus: [0.1, 0.5], focusTo: [0.9, 0.5] },
        { clip: clip('wide.mp4'), from: 0, to: 0.5, fit: 'blur' },
        { clip: clip('phone.mov'), from: 0, to: 0.5 },
        { clip: clip('photo 100%.png'), from: 0, to: 0.5 },
        { clip: clip('photo.heic'), from: 0, to: 1, focusTo: [0.5, 1], zoom: 2 },
      ],
    });
    const clean = path.join(at, 'out/clean.mov');
    const [red, green, blue] = [[192, 0, 0], [0, 160, 0], [0, 0, 192]];
    const middle = colours(clean, [500, 920, 80, 80]);
    assert.equal(middle.length, 120);
    for (const [frame, wanted] of [[7, green], [20, red], [30, red], [44, blue], [52, green], [67, green], [82, [0x20, 0x60, 0xc0]], [119, red]]) {
      assert.ok(near(middle[frame], wanted, 8), `frame ${frame}: ${middle[frame]} instead of ${wanted}`);
    }
    assert.ok(near(colours(clean, [10, 920, 40, 80])[52], red, 8), 'fit "blur" shows the whole clip');
    const [top, bottom] = [colours(clean, [500, 40, 80, 40])[67], colours(clean, [500, 1840, 80, 40])[67]];
    assert.ok((near(top, blue, 8) && near(bottom, red, 8)) || (near(top, red, 8) && near(bottom, blue, 8)), `upright: ${top} / ${bottom}`);
  });

  it('converts HDR to ordinary colours, without a tint', async () => {
    const { file } = await good({ shots: [{ clip: clip('hdr.mov'), from: 0, to: 1 }] });
    const [r, g, b] = colours(file, [400, 900, 200, 200])[15];
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 4, `grey stays grey: ${r} ${g} ${b}`);
    assert.ok(r > 85 && r < 145, `middle grey stays in the middle: ${r}`);
  });

  it('writes a file that meets Instagram\'s requirements', async () => {
    const { file } = await good({ shots: [{ clip: clip('flash.mov'), from: 0, to: 3 }] });
    const info = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]).stdout);
    const [v, a] = info.streams;
    assert.deepEqual([v.codec_name, v.width, v.height, v.pix_fmt, v.r_frame_rate, v.color_space, v.color_transfer, v.nb_frames], ['h264', 1080, 1920, 'yuv420p', '30/1', 'bt709', 'bt709', '90']);
    assert.deepEqual([a.codec_name, a.sample_rate, a.channels], ['aac', '48000', 2]);
    const data = fs.readFileSync(file).toString('latin1');
    assert.ok(data.indexOf('moov') < data.indexOf('mdat'), 'the index comes first');
    assert.ok(!data.slice(0, data.indexOf('mdat')).includes('elst'), 'no edit lists');
  });
});

describe('sound', { concurrency: 3 }, () => {
  it('raises a quiet voice and holds loud background noise back', async () => {
    const { file } = await good({ shots: [{ clip: clip('voice.mov'), from: 0, to: 3, sound: 'voice' }, { clip: clip('loud.mov'), from: 0, to: 3 }] });
    const [voice, noise] = [lufs(file, 0.2, 2.8), lufs(file, 3.2, 5.8)];
    assert.ok(Math.abs(voice - noise - 4) < 1, `voice ${voice}, noise ${noise}`);
  });

  it('lowers music while somebody speaks', async () => {
    const { file, out } = await good({
      shots: [
        { clip: clip('loud.mov'), from: 0, to: 2, sound: 'off' },
        { clip: clip('voice.mov'), from: 0, to: 2, sound: 'voice' },
        { clip: clip('loud.mov'), from: 0, to: 2 },
        { clip: clip('loud.mov'), from: 0, to: 2, sound: 'off' },
      ],
      music: { file: clip('music.wav') },
    });
    const tone = (from, to) => {
      const r = ff('-i', file, '-af', `atrim=${from}:${to},bandpass=f=440:w=10,bandpass=f=440:w=10,volumedetect`, '-f', 'null', '-');
      return Number(/mean_volume: (-?[\d.]+)/.exec(r.stderr)[1]);
    };
    assert.ok(tone(0.5, 1.9) - tone(2.5, 3.9) > 8, `music ${tone(0.5, 1.9)} dB alone, ${tone(2.5, 3.9)} dB under the voice`);
    assert.ok(Math.abs(tone(0.5, 1.9) - tone(6.2, 7)) < 3, 'the music comes back');
    assert.match(out, /music is shorter/);
  });

  it('places a voiceover, and brings the reel to the usual loudness without clipping', async () => {
    const { file } = await good({ shots: [{ clip: clip('count30.mp4'), from: 0, to: 6 }], voiceover: { file: clip('voice.mov'), at: 1 } });
    assert.ok(db(file, 0, 0.9) < -60, 'silent before the voiceover');
    assert.ok(db(file, 1.1, 4.9) > -25);
    assert.ok(db(file, 5.1, 6) < -60, 'silent after it');
    const r = ff('-i', file, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-').stderr.toString();
    const [level, peak] = [/I:\s+(-?[\d.]+) LUFS/, /Peak:\s+(-?[\d.]+) dBFS/].map((p) => Number(p.exec(r)[1]));
    assert.ok(Math.abs(level + 14) < 1.5, `${level} LUFS`);
    assert.ok(peak <= -1, `${peak} dB`);
  });

  it('handles a reel without any sound', async () => {
    const { file, out } = await good({ shots: [{ clip: clip('count30.mp4'), from: 0, to: 3 }] });
    assert.match(out, /The reel is silent/);
    assert.ok(db(file, 0, 3) < -80);
  });
});

describe('text', { concurrency: 3 }, () => {
  it('draws captions at their times, next to a title and a logo', async () => {
    const srt = clip('c.srt');
    fs.writeFileSync(srt, '\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\nFirst **one**\r\n\r\n2\r\n00:00:01,500 --> 00:00:09,000\r\nSecond <b>&\r\n');
    const { file } = await good({
      style: { background: '#0000ff', logo: clip('photo 100%.png') },
      shots: [{ clip: clip('voice.mov'), from: 0, to: 3, text: 'Grüße, żółć, 你好 🎾\nsecond line' }],
      captions: srt,
    });
    // Just inside the upper edge of the caption's box.
    const blue = colours(file, [530, 1150, 20, 4]).map(([r, , b]) => b - r > 60);
    assert.deepEqual([blue.indexOf(true), blue.lastIndexOf(true)], [30, 89]);
    assert.ok(near(colours(file, [100, 300, 20, 20])[0], [0x20, 0x60, 0xc0], 10), 'the logo is at the top left');
    // Instagram covers the top and the bottom of the screen.
    for (const area of [[0, 0, 1080, 260], [0, 1262, 1080, 658]]) assert.ok(near(colours(file, area)[45], [128, 128, 128], 4));
  });

  it('uses a font file, and works without a box behind the text', async () => {
    const { file } = await good({
      style: { background: 'none', fontFile: '/System/Library/Fonts/Supplemental/Georgia Bold.ttf' },
      shots: [{ clip: clip('voice.mov'), from: 0, to: 1, text: 'White letters', position: 'middle' }],
    });
    const row = ff('-i', file, '-frames:v', '1', '-vf', 'crop=1080:80:0:720,format=yuv420p,extractplanes=y', '-f', 'rawvideo', '-').stdout;
    assert.ok(row.some((v) => v > 225) && row.some((v) => v < 60), 'white letters with a dark shadow');
  });

  it('draws bigger and smaller text', async () => {
    const shots = [{ clip: clip('voice.mov'), from: 0, to: 0.2, text: 'Text' }];
    const size = async (textSize) => {
      const { file } = await good({ style: { background: '#ff0000', textSize }, shots });
      const column = ff('-i', file, '-frames:v', '1', '-vf', 'crop=2:300:540:260,scale=in_color_matrix=bt709:in_range=tv,format=rgb24', '-f', 'rawvideo', '-').stdout;
      return Array.from({ length: 300 }, (_, i) => column[i * 6] - column[i * 6 + 1] > 60).lastIndexOf(true);
    };
    const [small, normal, big] = await Promise.all([size(0.6), size(undefined), size(1.5)]);
    assert.ok(small + 20 < normal && normal + 20 < big, `${small} < ${normal} < ${big}`);
  });

  it('explains texts and fonts it cannot use', async () => {
    const shot = { clip: clip('voice.mov'), from: 0, to: 1 };
    await Promise.all([
      bad({ shots: [{ ...shot, text: 'word '.repeat(60) }] }, /Shot 1: this text is too long/),
      bad({ shots: [{ ...shot, text: 'Donaudampfschifffahrtsgesellschaftskapitän' }] }, /Shot 1: this text is too long/),
      bad({ style: { font: 'No Such Font' }, shots: [{ ...shot, text: 'x' }] }, /font "No Such Font" is not installed/),
    ]);
  });
});

describe('plan', { concurrency: 4 }, () => {
  it('explains mistakes', async () => {
    const shot = { clip: clip('voice.mov'), from: 0, to: 1 };
    const cases = [
      [{ shots: [] }, /at least one shot/],
      [{ shots: [{ ...shot, clip: 'missing.mov' }] }, /Shot 1, clip: file not found/],
      [{ shots: [shot, { ...shot, to: 9 }] }, /Shot 2: "to" is 9 s, but .* only 4\.00 s/],
      [{ shots: [{ ...shot, from: 2 }] }, /"to" must be later/],
      [{ shots: [{ ...shot, tekst: 'x' }] }, /unknown settings: tekst/],
      [{ shots: [{ ...shot, speed: 0 }] }, /speed must be a number/],
      [{ shots: [{ ...shot, focus: [2, 0] }] }, /focus must be a number from 0 to 1/],
      [{ shots: [{ ...shot, clip: clip('count30.mp4'), sound: 'voice' }] }, /has no sound/],
      [{ shots: [shot], output: '../x.mp4' }, /output must be a file name/],
      [{ shots: [shot], music: { file: clip('count30.mp4') } }, /music: .* has no sound/],
      [{ shots: [shot], fps: 29 }, /fps must be one of/],
    ];
    await Promise.all(cases.map(([plan, message]) => bad(plan, message)));
  });

  it('never writes over a clip', async () => {
    const at = clip('protected');
    fs.mkdirSync(path.join(at, 'Out'), { recursive: true });
    const own = path.join(at, 'Out', 'clean.mov');
    fs.copyFileSync(clip('voice.mov'), own);
    for (const name of ['Out/clean.mov', 'out/clean.mov']) {
      fs.writeFileSync(path.join(at, 'plan.json'), JSON.stringify({ shots: [{ clip: name, from: 0, to: 1 }] }));
      const r = await reel('render', path.join(at, 'plan.json'));
      if (name === 'Out/clean.mov' || fs.existsSync(path.join(at, 'out'))) assert.match(r.out, /inside the "out" folder|file not found/);
      assert.ok(fs.readFileSync(own).equals(fs.readFileSync(clip('voice.mov'))));
    }
  });

  it('warns about slow motion only when there are too few pictures', async () => {
    const [slow, smooth, film] = await Promise.all([
      good({ shots: [{ clip: clip('count30.mp4'), from: 0, to: 0.5, speed: 0.4 }] }),
      good({ shots: [{ clip: clip('count120.mp4'), from: 0, to: 0.5, speed: 0.25 }] }),
      good({ shots: [{ clip: clip('film.mp4'), from: 0, to: 0.5 }] }),
    ]);
    assert.match(slow.out, /slow motion will stutter/);
    assert.doesNotMatch(smooth.out + film.out, /stutter/);
  });

  it('reuses finished shots, renders changed ones, and leaves the clips alone', async () => {
    const own = clip('own.mov');
    fs.copyFileSync(clip('voice.mov'), own);
    const shot = { clip: own, from: 0, to: 1 };
    const r = await good({ shots: [shot, shot, { ...shot, to: 2 }] });
    const work = () => Object.fromEntries(fs.readdirSync(path.join(r.at, 'work')).filter((f) => f.startsWith('shot-')).map((f) => [f, fs.statSync(path.join(r.at, 'work', f)).mtimeMs]));
    const first = work();
    assert.equal(Object.keys(first).length, 2, 'the same shot twice is made once');
    fs.writeFileSync(path.join(r.at, 'plan.json'), JSON.stringify({ shots: [shot, { ...shot, to: 3 }] }));
    assert.equal((await reel('render', path.join(r.at, 'plan.json'))).code, 0);
    const second = work();
    assert.equal(Object.keys(second).filter((f) => first[f] === second[f]).length, 1, 'the unchanged shot was reused');
    assert.equal(Object.keys(second).length, 2, 'old shots are removed');
    fs.copyFileSync(clip('loud.mov'), own);
    assert.equal((await reel('render', path.join(r.at, 'plan.json'))).code, 0);
    assert.ok(Object.keys(work()).every((f) => !(f in second)), 'a replaced clip is noticed');
    assert.ok(fs.readFileSync(own).equals(fs.readFileSync(clip('loud.mov'))));
  });
});

describe('looking at clips', { concurrency: 3 }, () => {
  it('finds the moment of a sharp noise and skips other files', async () => {
    const folder = clip('folder');
    fs.mkdirSync(folder);
    fs.copyFileSync(clip('flash.mov'), path.join(folder, '1a.mov'));
    fs.writeFileSync(path.join(folder, '2a.mov'), 'not a video');
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'x');
    const r = await reel('inspect', folder, '--out', clip('sheets'));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /1a\.mov: 3\.00 s, 108x192 vertical, 60 fps/);
    assert.match(r.out, /sharpest noises at: 1\.0\d, 2\.0\d s/);
    assert.match(r.out, /2a\.mov: skipped/);
    assert.ok(fs.statSync(clip('sheets/1a.mov.jpg')).size > 1000);
  });
  it('looks closely at one stretch', async () => {
    const r = await reel('frames', clip('wide.mp4'), '--from', '0.5', '--to', '1', '--count', '4', '--out', clip('close'));
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.statSync(r.out.trim()).size > 1000);
  });
});

describe('captions', () => {
  it('writes down speech with the times of the reel, and keeps corrected captions', async (t) => {
    const version = spawnSync('sw_vers', ['-productVersion']).stdout?.toString() ?? '';
    if (!(parseInt(version, 10) >= 26)) return t.skip('needs macOS 26');
    const aiff = clip('say.aiff');
    if (spawnSync('say', ['-o', aiff, 'Throw the ball higher.']).status !== 0) return t.skip('no voice installed');
    ff('-f', 'lavfi', '-i', 'color=gray:s=108x192:r=30:d=4', '-i', aiff, '-af', 'apad', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', clip('speech.mov'));
    const at = path.join(dir, 'speech');
    fs.mkdirSync(at);
    fs.writeFileSync(path.join(at, 'captions.srt'), 'corrected by hand');
    fs.writeFileSync(path.join(at, 'plan.json'), JSON.stringify({ captions: 'captions.srt', shots: [{ clip: clip('count30.mp4'), from: 0, to: 2 }, { clip: clip('speech.mov'), from: 0, to: 2, sound: 'voice' }] }));
    const r = await reel('captions', path.join(at, 'plan.json'), '--language', 'en-US');
    if (/has not downloaded/.test(r.out)) return t.skip('English is not installed for speech recognition');
    assert.equal(r.code, 0, r.out);
    const srt = fs.readFileSync(path.join(at, 'captions.srt'), 'utf8');
    assert.match(srt.replace(/\n/g, ' '), /ball higher/i);
    assert.match(srt, /^1\n00:00:02,\d{3} --> /, 'speech starts with the second shot');
    assert.equal(fs.readFileSync(path.join(at, 'captions-previous.srt'), 'utf8'), 'corrected by hand');
    return undefined;
  });
});
