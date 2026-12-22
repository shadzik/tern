#!/usr/bin/env node
// Cuts a vertical reel (1080x1920) from filmed clips, following a plan. Needs a Mac with Node 20+, ffmpeg and Apple's command
// line tools: draw.swift draws the text, because many ffmpeg builds can't. Nothing leaves this computer.
//
//   node reel.mjs check                                  what is installed
//   node reel.mjs inspect <clip or folder> [--out dir]   length, size and loud moments of each clip, plus a contact sheet
//   node reel.mjs frames <video> --from s --to s         a closer look at one stretch, to find exact cut points
//   node reel.mjs render <plan.json>                     the reel, plus a contact sheet to check it
//   node reel.mjs captions <plan.json> --language en-US  captions for what is said in the reel (macOS 26+)
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const W = 1080;
const H = 1920;
const RATE = 48000;
/** Rates at which every video frame holds a whole number of audio samples, so sound and picture can't drift apart. */
const FRAME_RATES = [24, 25, 30, 50, 60];
/** Text stays between 14% and 65% of the height: Instagram's own buttons and caption cover the rest. */
const STRIP = { top: 260, height: 1000, side: 65 };
const TEXT_KINDS = {
  title: { max: 92, min: 56, lines: 3 },
  caption: { max: 66, min: 46, lines: 2 },
};
const LOGO_HEIGHT = 96;
/** Loudness in LUFS. Voices sit above everything else; the finished reel is brought to the usual level for phones. */
const LEVEL = { voice: -16, naturalMax: -20, musicAlone: -16, musicUnderVoice: -20, reel: -14 };
const SLOW = 0.9;
/** Part of the cache key of finished shots: raise it when a change here makes the old ones wrong. */
const CACHE_VERSION = 1;

class UserError extends Error {}
const fail = (message) => {
  throw new UserError(message);
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const secs = (v) => `${v.toFixed(2)} s`;
const even = (v) => Math.ceil(v / 2 - 1e-6) * 2;

// ---------------------------------------------------------------- programs

function run(cmd, args, { timeoutMs = 20 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => (err = (err + d).slice(-20_000)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new UserError(`${cmd} is not installed.`) : e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, stdout: Buffer.concat(out), stderr: err });
    });
  });
}

async function ffmpeg(args, what) {
  const r = await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...args]);
  if (r.code !== 0) fail(`ffmpeg could not ${what}:\n${r.stderr.trim().split('\n').slice(-6).join('\n')}`);
  return r;
}

/** Runs `fn` for every item, a few at a time, and keeps the order of the results. */
async function each(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
let tmpRoot;
let tmpCount = 0;
const tmp = (ext) => path.join((tmpRoot ??= tempDir()), `${++tmpCount}${ext}`);

// ---------------------------------------------------------------- macOS: drawing and speech recognition

let swiftReady;
/** Runs one of the Swift scripts next to this file. */
async function swift(script, args, timeoutMs) {
  if (process.platform !== 'darwin') fail('This tool needs a Mac: it uses macOS to draw text and to recognise speech.');
  // Asking first matters: without the tools, "swift" would open an installer window.
  swiftReady ??= (await run('xcode-select', ['-p'])).code === 0;
  if (!swiftReady) fail("Apple's command line tools are missing. Install them with: xcode-select --install");
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), script);
  const r = await run('swift', [file, ...args], { timeoutMs });
  if (r.timedOut) fail(`${script} took too long and was stopped.`);
  if (r.code !== 0) fail(r.stderr.trim().split('\n').slice(-6).join('\n') || `${script} stopped without a message.`);
}

async function macosVersion() {
  return process.platform === 'darwin' ? (await run('sw_vers', ['-productVersion'])).stdout.toString().trim() : 'not macOS';
}

async function draw(job) {
  const file = tmp('.json');
  fs.writeFileSync(file, JSON.stringify(job));
  await swift('draw.swift', [file], 3 * 60_000);
}

// ---------------------------------------------------------------- reading media files

const PICTURE = /\.(jpe?g|png|webp|heic|heif|tiff?)$/i;

async function probe(original) {
  if (!fs.existsSync(original)) fail(`File not found: ${original}`);
  let file = original;
  const image = PICTURE.test(original);
  if (image) {
    // macOS opens every kind of photo a phone makes, and turns it upright.
    file = tmp('.png');
    await draw({ picture: { from: original, to: file, longest: 4096 } });
  }
  const r = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', `file:${file}`]);
  if (r.code !== 0) fail(`Not a readable video or sound file: ${original}`);
  const info = JSON.parse(r.stdout.toString());
  const video = info.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const sounds = info.streams.filter((s) => s.codec_type === 'audio');
  // Newer iPhones add a second, spatial track that ffmpeg can't decode; the ordinary one comes first.
  const sound = sounds.findIndex((s) => s.codec_name && !['unknown', 'none', 'apac'].includes(s.codec_name));
  const media = { file, original, sound, duration: Number(info.format.duration ?? 0) };
  if (!video) return media;
  const rotation = Math.abs(Number(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0));
  const [sarW, sarH] = (video.sample_aspect_ratio ?? '1:1').split(':').map(Number);
  let width = Math.round(video.width * (sarW > 0 && sarH > 0 ? sarW / sarH : 1));
  let height = video.height;
  if (rotation % 180 === 90) [width, height] = [height, width];
  const [n, d] = (video.avg_frame_rate ?? '0/0').split('/').map(Number);
  return {
    ...media,
    image,
    width,
    height,
    fps: d > 0 ? n / d : 0,
    duration: image ? Infinity : Number(video.duration ?? info.format.duration ?? 0),
    hdr: ['arib-std-b67', 'smpte2084'].includes(video.color_transfer),
    untagged: !video.color_space || video.color_space === 'unknown',
  };
}

let scaleConvertsHdr;
/** Options for ffmpeg's scale filter that bring any clip to the ordinary colours (BT.709) Instagram expects. */
async function colour(m) {
  const base = `out_color_matrix=bt709:out_range=tv${m.untagged && m.height >= 720 && !m.image ? ':in_color_matrix=bt709' : ''}`;
  if (!m.hdr) return base;
  scaleConvertsHdr ??= (await run('ffmpeg', ['-hide_banner', '-h', 'filter=scale'])).stdout.includes('out_transfer');
  if (!scaleConvertsHdr) fail(`${path.basename(m.original)} is an HDR video. Converting its colours needs ffmpeg 8 or later.`);
  // "perceptual" keeps detail in a bright sky, close to what an iPhone does when it shares HDR as SDR.
  return `${base}:out_primaries=bt709:out_transfer=bt709:intent=perceptual`;
}
const TAGS = 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv';

/** Loudness in LUFS, or -70 for silence. */
async function loudness(inputArgs, stream, before = '') {
  const r = await ffmpeg([...inputArgs, '-map', stream, '-vn', '-af', `${before}ebur128=framelog=quiet`, '-f', 'null', '-'], 'measure the sound');
  const found = [...r.stderr.matchAll(/I:\s+(-?[\d.]+|nan|-inf) LUFS/g)].pop()?.[1];
  const v = Number(found);
  return Number.isFinite(v) ? Math.max(v, -70) : -70;
}

/** Where a clip has sound, and its sharpest noises: for sport, often the moment the ball is hit. */
async function soundMap(m) {
  const r = await ffmpeg(['-i', `file:${m.file}`, '-map', `0:a:${m.sound}`, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], 'read the sound');
  const samples = new Int16Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length >> 1);
  const step = 160; // 20 ms
  const db = [];
  for (let i = 0; i + step <= samples.length; i += step) {
    let e = 0;
    for (let j = i; j < i + step; j++) e += samples[j] ** 2;
    db.push(20 * Math.log10(Math.sqrt(e / step) / 32768 + 1e-6));
  }
  const at = (i) => (i * step) / 8000;
  const usual = [...db].sort((a, b) => a - b)[db.length >> 1] ?? -120;
  const peaks = db
    .map((level, i) => ({ level, i }))
    .filter(({ level, i }) => level > Math.max(usual + 12, -45) && level >= Math.max(...db.slice(Math.max(0, i - 15), i + 16)))
    .sort((a, b) => b.level - a.level)
    .slice(0, 8)
    .sort((a, b) => a.i - b.i)
    .map(({ i }) => at(i));
  const spans = [];
  db.forEach((level, i) => {
    if (level < -42) return;
    const last = spans.at(-1);
    if (last && i - last[1] <= 20) last[1] = i;
    else spans.push([i, i]);
  });
  return { peaks, spans: spans.filter(([a, b]) => b - a >= 5).map(([a, b]) => [at(a), at(b + 1)]) };
}

// ---------------------------------------------------------------- contact sheets

async function sheet(m, times, out, title, labels = times.map((t) => secs(t))) {
  const cell = m.height >= m.width ? { width: 250, cols: 5 } : { width: 420, cols: 3 };
  const cellHeight = even((cell.width * m.height) / m.width);
  const conv = await colour(m);
  const cells = await each(times, 4, async (t, i) => {
    const png = tmp('.png');
    const input = m.image ? [] : ['-ss', t.toFixed(3)];
    const filter = `scale=${cell.width}:${cellHeight}:${conv},format=yuv420p,${TAGS},scale=in_color_matrix=bt709:in_range=tv,format=rgb24`;
    // Past the last frame ffmpeg succeeds but writes nothing; that cell stays grey.
    await ffmpeg([...input, '-i', `file:${m.file}`, '-map', '0:v:0', '-frames:v', '1', '-vf', filter, '-update', '1', png], 'read a frame');
    return { png, label: labels[i] };
  });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await draw({ sheet: { out, title, cols: Math.min(cell.cols, cells.length), cellWidth: cell.width, cellHeight, cells } });
  return out;
}

const spread = (from, to, count) => Array.from({ length: count }, (_, i) => from + ((i + 0.5) * (to - from)) / count);

async function inspect(target, outDir) {
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) fail(`Not found: ${target}`);
  const files = fs.statSync(abs).isDirectory()
    ? fs.readdirSync(abs).filter((f) => (PICTURE.test(f) || /\.(mov|mp4|m4v|avi|mkv|webm)$/i.test(f)) && !f.startsWith('.')).sort(new Intl.Collator('en', { numeric: true }).compare).map((f) => path.join(abs, f))
    : [abs];
  if (files.length === 0) fail(`No videos or pictures in ${target}`);
  for (const file of files) {
    const name = path.basename(file);
    let m;
    try {
      m = await probe(file);
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      console.log(`${name}: skipped, ${err.message}`);
      continue;
    }
    if (m.width === undefined) {
      console.log(`${name}: skipped, it has no picture`);
      continue;
    }
    const shape = m.height > m.width ? 'vertical' : m.height === m.width ? 'square' : 'horizontal';
    const notes = [m.image ? 'picture' : secs(m.duration), `${m.width}x${m.height} ${shape}`];
    if (!m.image) notes.push(`${Math.round(m.fps)} fps`);
    if (m.hdr) notes.push('HDR (converted automatically)');
    if (!m.image && m.sound < 0) notes.push('no sound');
    console.log(`\n${name}: ${notes.join(', ')}`);
    if (!m.image && m.sound >= 0) {
      const s = await soundMap(m);
      console.log(`  sound at: ${s.spans.map(([a, b]) => `${a.toFixed(1)}-${b.toFixed(1)}`).join(', ') || 'very quiet throughout'}`);
      if (s.peaks.length) console.log(`  sharpest noises at: ${s.peaks.map((t) => t.toFixed(2)).join(', ')} s`);
    }
    const count = m.image ? 1 : clamp(Math.round(m.duration * 2), 5, 15);
    const out = path.join(outDir, `${name}.jpg`);
    await sheet(m, m.image ? [0] : spread(0, m.duration, count), out, name, m.image ? ['picture'] : undefined);
    console.log(`  frames: ${out}`);
  }
}

// ---------------------------------------------------------------- the plan

function only(obj, allowed, where) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) fail(`${where} must be an object.`);
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) fail(`${where} has unknown settings: ${extra.join(', ')}. Allowed: ${allowed.join(', ')}.`);
}
function num(v, lo, hi, where, fallback) {
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) fail(`${where} must be a number from ${lo} to ${hi}.`);
  return v;
}
function oneOf(v, list, where, fallback) {
  if (v === undefined) return fallback;
  if (!list.includes(v)) fail(`${where} must be one of: ${list.join(', ')}.`);
  return v;
}
function point(v, where) {
  if (!Array.isArray(v) || v.length !== 2) fail(`${where} must be [x, y], each from 0 to 1.`);
  return v.map((n) => num(n, 0, 1, where));
}

function parseSrt(text) {
  const time = (s) => {
    const m = /^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(s.trim());
    if (!m) fail(`Captions: "${s}" is not a time like 00:00:01,500.`);
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
  };
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r/g, '')
    .split(/\n\s*\n/)
    .map((block) => block.trim().split('\n'))
    .filter((lines) => lines.some((l) => l.includes('-->')))
    .map((lines) => {
      const i = lines.findIndex((l) => l.includes('-->'));
      const [from, to] = lines[i].split('-->').map(time);
      return { from, to, text: lines.slice(i + 1).join(' ').trim() };
    })
    .filter((c) => c.text);
}

async function readPlan(planFile, { withCaptions = true } = {}) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  } catch (err) {
    fail(`Could not read the plan ${planFile}: ${err.message}`);
  }
  const dir = path.dirname(path.resolve(planFile));
  const file = (p, where) => {
    if (typeof p !== 'string' || !p) fail(`${where} must be a file name.`);
    const abs = path.resolve(dir, p.replace(/^~(?=\/)/, os.homedir()));
    if (!fs.existsSync(abs)) fail(`${where}: file not found: ${abs}`);
    return abs;
  };
  only(raw, ['output', 'fps', 'style', 'shots', 'captions', 'voiceover', 'music'], 'The plan');
  const fps = oneOf(raw.fps, FRAME_RATES, 'fps', 30);
  const output = raw.output ?? 'reel.mp4';
  if (typeof output !== 'string' || !/^[^/\\]+\.mp4$/.test(output)) fail('output must be a file name ending in .mp4, without a folder.');

  const st = raw.style ?? {};
  only(st, ['font', 'fontFile', 'color', 'accent', 'background', 'logo', 'textSize'], 'style');
  const hex = (v, where, fallback) => {
    if (v === undefined) return fallback;
    if (typeof v !== 'string' || !/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) fail(`${where} must be a colour like #ffe14d.`);
    return v;
  };
  if (st.font !== undefined && (typeof st.font !== 'string' || !/^[\p{L}\p{N} _.-]+$/u.test(st.font))) fail('style.font must be a font name.');
  const style = {
    font: st.font,
    fontFile: st.fontFile === undefined ? undefined : file(st.fontFile, 'style.fontFile'),
    color: hex(st.color, 'style.color', '#ffffff'),
    accent: hex(st.accent, 'style.accent', '#ffe14d'),
    background: st.background === 'none' ? 'none' : hex(st.background, 'style.background', '#000000b8'),
    logo: st.logo === undefined ? undefined : file(st.logo, 'style.logo'),
  };
  style.textSize = num(st.textSize, 0.6, 1.5, 'style.textSize', 1);
  if (style.logo && !/\.(png|jpe?g|webp|svg)$/i.test(style.logo)) fail('style.logo must be a PNG, JPEG, WebP or SVG file.');

  if (!Array.isArray(raw.shots) || raw.shots.length === 0) fail('The plan needs at least one shot in "shots".');
  const known = new Map();
  const shots = [];
  let start = 0;
  for (const [i, s] of raw.shots.entries()) {
    const where = `Shot ${i + 1}`;
    only(s, ['clip', 'from', 'to', 'speed', 'sound', 'focus', 'focusTo', 'zoom', 'fit', 'text', 'position', 'note'], where);
    const clip = file(s.clip, `${where}, clip`);
    if (!known.has(clip)) known.set(clip, await probe(clip));
    const m = known.get(clip);
    if (m.width === undefined) fail(`${where}: ${s.clip} has no picture.`);
    const from = num(s.from, 0, 86400, `${where}, from`);
    const to = num(s.to, 0, 86400, `${where}, to`);
    if (to <= from) fail(`${where}: "to" must be later than "from".`);
    if (to > m.duration + 0.05) fail(`${where}: "to" is ${to} s, but ${s.clip} is only ${secs(m.duration)} long.`);
    const speed = num(s.speed, 0.1, 4, `${where}, speed`, 1);
    const frames = Math.round(((to - from) / speed) * fps);
    if (frames < 3) fail(`${where} is too short to see.`);
    const fit = oneOf(s.fit, ['fill', 'blur'], `${where}, fit`, 'fill');
    if (fit === 'blur' && (s.focus || s.focusTo || s.zoom)) fail(`${where}: focus, focusTo and zoom work only with fit "fill".`);
    const focus = s.focus === undefined ? [0.5, 0.5] : point(s.focus, `${where}, focus`);
    const zoom = num(s.zoom, 1, 4, `${where}, zoom`, 1);
    let sound = oneOf(s.sound, ['voice', 'natural', 'off'], `${where}, sound`, speed < SLOW ? 'off' : 'natural');
    if (m.sound < 0 || m.image) {
      if (s.sound === 'voice') fail(`${where}: ${s.clip} has no sound, so there is no voice to use.`);
      sound = 'off';
    }
    if (s.text !== undefined && (typeof s.text !== 'string' || !s.text.trim())) fail(`${where}, text must be words, or left out.`);
    shots.push({
      n: i + 1, m, name: s.clip, from, to, speed, frames, start, fit, focus, zoom, sound,
      focusTo: s.focusTo === undefined ? focus : point(s.focusTo, `${where}, focusTo`),
      text: s.text?.trim(),
      position: oneOf(s.position, ['top', 'middle', 'bottom'], `${where}, position`, 'top'),
    });
    start += frames;
  }

  let captions = [];
  if (raw.captions !== undefined && withCaptions) {
    captions = parseSrt(fs.readFileSync(file(raw.captions, 'captions'), 'utf8'))
      .map((c) => ({ text: c.text, start: Math.round(c.from * fps), end: Math.min(Math.round(c.to * fps), start) }))
      .sort((a, b) => a.start - b.start);
    if (captions.length === 0) fail('The captions file has no captions in it (SRT format expected).');
    captions.forEach((c, i) => (c.end = Math.min(c.end, captions[i + 1]?.start ?? Infinity)));
    captions = captions.filter((c) => c.end > c.start);
    const clash = shots.find((s) => s.text && s.position === 'bottom' && captions.some((c) => c.start < s.start + s.frames && c.end > s.start));
    if (clash) fail(`Shot ${clash.n}: its text is at the bottom, where the captions go. Use position "top" or "middle".`);
  }
  const track = async (v, where, keys) => {
    if (v === undefined) return undefined;
    only(v, ['file', ...keys], where);
    const m = await probe(file(v.file, `${where}, file`));
    if (m.sound < 0) fail(`${where}: ${v.file} has no sound.`);
    return m;
  };
  const voiceover = await track(raw.voiceover, 'voiceover', ['at']);
  const music = await track(raw.music, 'music', ['from', 'volume']);
  if (voiceover) voiceover.at = num(raw.voiceover.at, 0, 86400, 'voiceover, at', 0);
  if (music) {
    music.from = num(raw.music.from, 0, 86400, 'music, from', 0);
    music.volume = num(raw.music.volume, -30, 12, 'music, volume', 0);
    if (music.from >= music.duration) fail(`music, from: the file is only ${secs(music.duration)} long.`);
  }
  const inputs = [...known.keys(), voiceover?.file, music?.file, style.logo, style.fontFile];
  const outDir = path.join(dir, 'out');
  // The real path, because macOS takes "Out" and "out" for the same folder.
  const real = (p) => fs.realpathSync.native(p);
  if (fs.existsSync(outDir) && inputs.some((f) => f && path.dirname(real(f)) === real(outDir))) fail('A clip is inside the "out" folder, which gets overwritten. Move it elsewhere.');
  return { dir, outDir, workDir: path.join(dir, 'work'), output, fps, style, shots, captions, voiceover, music, frames: start };
}

// ---------------------------------------------------------------- shots

async function pictureFilter(s, fps) {
  const { m } = s;
  const conv = await colour(m);
  const finish = `fps=${fps}:start_time=0,tpad=stop_mode=clone:stop_duration=2,setsar=1,format=yuv420p,${TAGS}`;
  // Time 0 is the moment "from", also when that lies between two pictures: this keeps the sound in step.
  const pace = `setpts=PTS/${s.speed}`;
  const still = m.image ? `loop=loop=-1:size=1,settb=1/${fps},setpts=N,` : '';
  if (s.fit === 'blur') {
    const k = Math.min(W / m.width, H / m.height);
    return (
      `${pace},scale=${even(m.width * k)}:${even(m.height * k)}:flags=lanczos:${conv},split[a][b];` +
      `[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=12,scale=${W}:${H},eq=brightness=-0.06[bg];` +
      `[bg][b]overlay=(W-w)/2:(H-h)/2,${still}${finish}`
    );
  }
  const k = Math.max(W / m.width, H / m.height) * s.zoom;
  const [w, h] = [Math.max(W, even(m.width * k)), Math.max(H, even(m.height * k))];
  const corner = ([x, y]) => [clamp(x * w - W / 2, 0, w - W), clamp(y * h - H / 2, 0, h - H)];
  const [a, b] = [corner(s.focus), corner(s.focusTo)];
  const length = s.frames / fps;
  const move = (p, q) => (Math.abs(p - q) < 1 ? p.toFixed(0) : `'${p.toFixed(1)}+${(q - p).toFixed(1)}*min(t/${length.toFixed(4)},1)'`);
  return `${pace},scale=${w}:${h}:flags=lanczos:${conv},${still}crop=${W}:${H}:${move(a[0], b[0])}:${move(a[1], b[1])},${finish}`;
}

function tempo(speed) {
  const parts = [];
  let rest = speed;
  for (; rest < 0.5; rest /= 0.5) parts.push('atempo=0.5');
  if (Math.abs(rest - 1) > 1e-6) parts.push(`atempo=${rest.toFixed(6)}`);
  return parts.map((p) => `${p},`).join('');
}

async function renderShot(s, plan, warnings) {
  const { m } = s;
  const { fps } = plan;
  const name = `Shot ${s.n} (${path.basename(m.original)})`;
  const enlarged = (s.fit === 'blur' ? Math.min(W / m.width, H / m.height) : Math.max(W / m.width, H / m.height)) * s.zoom;
  if (enlarged > 1.6) warnings.push(`${name} is enlarged ${enlarged.toFixed(1)}x, so it will look soft.`);
  if (!m.image && s.speed < 1 && m.fps * s.speed < fps * 0.8) {
    warnings.push(`${name} has only ${Math.round(m.fps * s.speed)} pictures per second at this speed, so the slow motion will stutter. Film slow motion at 120 or 240 fps.`);
  }
  const samples = Math.round((s.frames * RATE) / fps);
  const span = ['-ss', s.from.toFixed(4), '-t', (s.to - s.from).toFixed(4), '-i', `file:${m.file}`];
  const stat = fs.statSync(m.original);
  const video = await pictureFilter(s, fps);
  const key = crypto.createHash('sha1');
  key.update(JSON.stringify([CACHE_VERSION, m.original, stat.size, stat.mtimeMs, s.from, s.to, s.speed, s.sound, video, fps]));
  const out = path.join(plan.workDir, `shot-${key.digest('hex').slice(0, 16)}.mov`);

  let gain = 0;
  if (s.sound !== 'off') {
    const level = await loudness(span, `0:a:${m.sound}`, s.sound === 'voice' ? 'highpass=f=80,' : '');
    if (s.sound === 'voice' && level < -50) warnings.push(`${name} is marked as voice, but almost nothing can be heard in it.`);
    else if (s.sound === 'voice') gain = clamp(LEVEL.voice - level, -20, 25);
    else gain = Math.min(0, LEVEL.naturalMax - level);
  }
  if (fs.existsSync(out)) return out;

  const input = m.image
    ? ['-i', `file:${m.file}`]
    : ['-ss', s.from.toFixed(4), '-t', (s.to - s.from + 0.5).toFixed(4), '-i', `file:${m.file}`];
  const sound =
    s.sound === 'off'
      ? `anullsrc=r=${RATE}:cl=stereo,atrim=end_sample=${samples}[a]`
      : `[0:a:${m.sound}]aresample=${RATE}:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,${tempo(s.speed)}` +
        `${s.sound === 'voice' ? 'highpass=f=80,' : ''}volume=${gain.toFixed(2)}dB,apad,atrim=end_sample=${samples},` +
        // A few milliseconds of fade hide the click a cut would make.
        `afade=t=in:d=0.012,afade=t=out:st=${(samples / RATE - 0.012).toFixed(4)}:d=0.012[a]`;
  const partial = `${out}.${s.n}.part.mov`; // the same shot can be in the plan twice
  await ffmpeg(
    [
      ...input, '-filter_complex', `[0:v:0]${video}[v];${sound}`, '-map', '[v]', '-map', '[a]', '-frames:v', String(s.frames),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-bf', '0', '-video_track_timescale', String(RATE), '-c:a', 'pcm_f32le', partial,
    ],
    `make shot ${s.n}`,
  );
  fs.renameSync(partial, out);
  return out;
}

// ---------------------------------------------------------------- text

const textKind = (kind, scale) => {
  const { max, min, lines } = TEXT_KINDS[kind];
  return { max: max * scale, min: Math.min(min, max * scale), lines };
};

/** Splits "Your **toss** is low" into plain and accent-coloured parts. */
const textRuns = (text) =>
  text
    .split(/\*\*(.+?)\*\*/s)
    .map((part, i) => ({ text: part, accent: i % 2 === 1 }))
    .filter((r) => r.text);

/** One picture per moment at which the visible text changes, so that every frame needs a single overlay. */
async function drawText(plan) {
  const { shots, captions, style } = plan;
  const titles = [];
  for (const s of shots) {
    const last = titles.at(-1);
    if (!s.text) continue;
    if (last && last.text === s.text && last.position === s.position && last.end === s.start) last.end = s.start + s.frames;
    else titles.push({ kind: 'title', where: `Shot ${s.n}`, text: s.text, position: s.position, start: s.start, end: s.start + s.frames });
  }
  const items = [...titles, ...captions.map((c) => ({ ...c, kind: 'caption', where: 'Captions', position: 'bottom' }))];
  const cuts = [...new Set([0, plan.frames, ...items.flatMap((it) => [it.start, it.end])])].sort((a, b) => a - b);
  const states = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const shown = items.filter((it) => it.start <= cuts[i] && it.end > cuts[i]);
    if (shown.length || style.logo) states.push({ start: cuts[i], end: cuts[i + 1], png: tmp('.png'), shown });
  }
  const list = states.map((s) => ({
    png: s.png,
    items: s.shown.map((it) => ({ ...textKind(it.kind, style.textSize), runs: textRuns(it.text), position: it.position, place: it.where })),
  }));
  if (list.length) await draw({ cards: { width: W, height: STRIP.height, side: STRIP.side, logoHeight: LOGO_HEIGHT, style, list } });
  return states;
}

// ---------------------------------------------------------------- sound

async function mixSound(plan, clean, warnings) {
  const { shots, voiceover, music, fps } = plan;
  const total = Math.round((plan.frames * RATE) / fps);
  const length = total / RATE;
  const voiced = shots.filter((s) => s.sound === 'voice');
  const speech = voiced.length > 0 || voiceover !== undefined;
  const isVoice = voiced.map((s) => `gte(t,${(s.start / fps - 1e-4).toFixed(5)})*lt(t,${((s.start + s.frames) / fps - 1e-4).toFixed(5)})`).join('+') || '0';
  const even48 = `aresample=${RATE},aformat=sample_fmts=fltp:channel_layouts=stereo`;
  const inputs = ['-i', `file:${clean}`];
  // 160 samples divide a video frame at every allowed rate, so the switch between voice and the rest falls exactly on a cut.
  const graph = [
    `[0:a]${even48},asetnsamples=n=160:p=0,asplit=2[c1][c2]`,
    `[c1]volume='${isVoice}':eval=frame[clipvoice]`,
    `[c2]volume='1-(${isVoice})':eval=frame[natural]`,
  ];
  const voices = ['[clipvoice]'];
  const beds = ['[natural]'];
  let n = 1;
  if (voiceover) {
    const file = ['-i', `file:${voiceover.file}`];
    const level = await loudness(file, `0:a:${voiceover.sound}`, 'highpass=f=80,');
    if (level < -50) warnings.push('Almost nothing can be heard in the voiceover.');
    if (voiceover.at + voiceover.duration > length + 0.1) warnings.push(`The voiceover ends ${secs(voiceover.at + voiceover.duration - length)} after the picture, so its end is cut off.`);
    const gain = level < -50 ? 0 : clamp(LEVEL.voice - level, -20, 25);
    inputs.push(...file);
    graph.push(`[${n++}:a:${voiceover.sound}]${even48},highpass=f=80,volume=${gain.toFixed(2)}dB,adelay=${Math.round(voiceover.at * 1000)}:all=1,apad,atrim=end_sample=${total}[vo]`);
    voices.push('[vo]');
  }
  if (music) {
    const part = ['-ss', music.from.toFixed(3), '-t', Math.min(length, music.duration - music.from).toFixed(3), '-i', `file:${music.file}`];
    const level = await loudness(part, `0:a:${music.sound}`);
    if (music.duration - music.from < length - 0.1) warnings.push('The music is shorter than the reel, so it starts again from the beginning.');
    const gain = (speech ? LEVEL.musicUnderVoice : LEVEL.musicAlone) - level + music.volume;
    inputs.push('-stream_loop', '-1', '-ss', music.from.toFixed(3), '-i', `file:${music.file}`);
    graph.push(`[${n++}:a:${music.sound}]${even48},volume=${gain.toFixed(2)}dB,apad,atrim=end_sample=${total},asetpts=N/SR/TB,afade=t=out:st=${Math.max(0, length - 0.8).toFixed(3)}:d=0.8[music]`);
    beds.push('[music]');
  }
  const join = (list, name) => graph.push(`${list.join('')}amix=inputs=${list.length}:duration=longest:normalize=0,atrim=end_sample=${total}[${name}]`);
  join(voices, 'voice');
  join(beds, 'bed');
  // While somebody speaks, everything else steps back.
  graph.push('[voice]asplit=2[say][key]', '[bed][key]sidechaincompress=threshold=0.02:ratio=8:attack=15:release=350[quietbed]');
  join(['[say]', '[quietbed]'], 'mix');
  const wav = tmp('.wav');
  await ffmpeg([...inputs, '-filter_complex', graph.join(';'), '-map', '[mix]', '-c:a', 'pcm_f32le', wav], 'mix the sound');
  const level = await loudness(['-i', wav], '0:a:0');
  if (level <= -60) warnings.push('The reel is silent.');
  // Quiet clips are not raised without limit: that would only make the hiss loud.
  return { wav, gain: level <= -60 ? 0 : clamp(LEVEL.reel - level, -30, 15) };
}

// ---------------------------------------------------------------- the reel

async function cut(plan, warnings) {
  fs.mkdirSync(plan.workDir, { recursive: true });
  fs.mkdirSync(plan.outDir, { recursive: true });
  const parts = await each(plan.shots, 3, (s) => renderShot(s, plan, warnings));
  const list = path.join(plan.workDir, 'shots.txt');
  fs.writeFileSync(list, parts.map((p) => `file '${path.basename(p)}'\n`).join(''));
  const clean = path.join(plan.outDir, 'clean.mov');
  await ffmpeg(['-f', 'concat', '-safe', '0', '-i', `file:${list}`, '-c', 'copy', '-video_track_timescale', String(RATE), clean], 'join the shots');
  // Shots of earlier versions are only a cache.
  for (const f of fs.readdirSync(plan.workDir)) {
    if (/^shot-[0-9a-f]{16}\.mov/.test(f) && !parts.includes(path.join(plan.workDir, f))) fs.rmSync(path.join(plan.workDir, f));
  }
  return clean;
}

async function render(planFile) {
  const plan = await readPlan(planFile);
  const { fps, shots } = plan;
  const warnings = [];
  const states = await drawText(plan); // first: a text that doesn't fit should not cost the time of a whole cut
  const clean = await cut(plan, warnings);
  const { wav, gain } = await mixSound(plan, clean, warnings);

  const inputs = ['-i', `file:${clean}`, '-i', wav];
  const graph = [];
  let last = '[0:v]';
  states.forEach((s, i) => {
    inputs.push('-i', s.png);
    graph.push(`[${i + 2}:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[t${i}]`);
    graph.push(`${last}[t${i}]overlay=0:${STRIP.top}:eof_action=repeat:enable='between(n,${s.start},${s.end - 1})'[v${i}]`);
    last = `[v${i}]`;
  });
  graph.push(`${last}format=yuv420p,${TAGS}[v]`, `[1:a]volume=${gain.toFixed(2)}dB,alimiter=limit=0.8:level=0:latency=1[a]`);
  const out = path.join(plan.outDir, plan.output);
  const partial = path.join(plan.workDir, 'final.part.mp4');
  await ffmpeg(
    [
      ...inputs, '-filter_complex', graph.join(';'), '-map', '[v]', '-map', '[a]', '-frames:v', String(plan.frames),
      // Instagram's published requirements for reels: H.264, 4:2:0, closed GOP, at most 25 Mbit/s, AAC 48 kHz at 128 kbit/s, index first, no edit lists.
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-maxrate', '20M', '-bufsize', '40M', '-profile:v', 'high', '-bf', '0', '-g', String(fps * 2), '-flags', '+cgop',
      '-c:a', 'aac', '-b:a', '128k', '-ar', String(RATE), '-ac', '2', '-movflags', '+faststart', '-use_editlist', '0', '-map_metadata', '-1', partial,
    ],
    'write the reel',
  );
  fs.renameSync(partial, out);

  const m = await probe(out);
  const length = plan.frames / fps;
  if (Math.abs(m.duration - length) > 0.1 || m.width !== W || m.height !== H) fail(`The finished file is not as planned (${secs(m.duration)}, ${m.width}x${m.height}).`);
  if (length < 3) warnings.push('Instagram needs a reel of at least 3 seconds.');
  const size = fs.statSync(out).size / 1024 / 1024;
  if (size > 300) warnings.push('Instagram accepts at most 300 MB.');

  const looks = shots.flatMap((s) => (shots.length <= 7 ? [0.08, 0.6] : [0.5]).map((f) => ({ t: (s.start + s.frames * f) / fps, n: s.n })));
  const sheetFile = path.join(plan.outDir, 'sheet.jpg');
  await sheet(m, looks.map((l) => l.t), sheetFile, `${plan.output}, ${secs(length)}`, looks.map((l) => `${secs(l.t)}, shot ${l.n}`));

  console.log('Shot  In the reel      From the clip');
  for (const s of shots) {
    const a = s.start / fps;
    console.log(`${String(s.n).padStart(3)}   ${a.toFixed(2).padStart(5)}-${(a + s.frames / fps).toFixed(2).padEnd(6)}   ${s.name} ${s.from}-${s.to}${s.speed === 1 ? '' : ` at ${s.speed}x`}, sound: ${s.sound}`);
  }
  console.log(`\nReel:         ${out} (${secs(length)}, ${size.toFixed(1)} MB)`);
  console.log(`Check frames: ${sheetFile}`);
  console.log(`Without text: ${clean} (for the cover)`);
  for (const w of warnings) console.log(`Warning: ${w}`);
}

const srtTime = (s) => {
  const ms = Math.round(s * 1000);
  const two = (n) => String(Math.floor(n)).padStart(2, '0');
  return `${two(ms / 3_600_000)}:${two((ms / 60_000) % 60)}:${two((ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;
};

/** Recognised times are off by a little: keep captions from crossing a cut, and from flickering in tiny gaps. */
function tidy(list, cuts) {
  const near = 0.25;
  const kept = list.map((c) => {
    const from = cuts.find((t) => t > c.from && t - c.from <= near) ?? c.from;
    const to = cuts.findLast((t) => t < c.to && c.to - t <= near) ?? c.to;
    return to - from >= 0.2 ? { ...c, from, to } : c;
  });
  return kept.map((c, i) => {
    const next = kept[i + 1];
    const joined = next && next.from > c.to && next.from - c.to < 0.3 && !cuts.some((t) => t >= c.to - 0.001 && t <= next.from + 0.001);
    return joined ? { ...c, to: next.from } : c;
  });
}

async function captions(planFile, language, install) {
  const macos = await macosVersion();
  if (!(parseInt(macos, 10) >= 26)) fail(`Automatic captions need macOS 26 or later (this is ${macos}). Write the SRT file by hand or with another tool.`);
  const plan = await readPlan(planFile, { withCaptions: false });
  const warnings = [];
  const clean = await cut(plan, warnings);
  // Without the music, but otherwise mixed as in the reel, so that the times are those of the reel.
  const { wav } = await mixSound({ ...plan, music: undefined }, clean, warnings);
  const mono = tmp('.wav');
  await ffmpeg(['-i', wav, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', mono], 'prepare the sound');
  const out = path.join(plan.dir, 'captions.srt');
  const draft = tmp('.srt');
  await swift('transcribe.swift', [mono, language, draft, ...(install ? ['--install'] : [])], 10 * 60_000);
  const list = tidy(parseSrt(fs.readFileSync(draft, 'utf8')), plan.shots.slice(1).map((s) => s.start / plan.fps));
  if (list.length === 0) fail('No speech was recognised in the reel.');
  // Corrections made by hand must survive.
  if (fs.existsSync(out)) fs.renameSync(out, path.join(plan.dir, 'captions-previous.srt'));
  const srt = list.map((c, i) => `${i + 1}\n${srtTime(c.from)} --> ${srtTime(c.to)}\n${c.text}\n`).join('\n');
  fs.writeFileSync(out, srt);
  console.log(srt);
  console.log(`Saved: ${out}\nCheck names and numbers against the script, then add "captions": "captions.srt" to the plan.`);
}

async function check() {
  const v = async (cmd) => (await run(cmd, ['-version'])).stdout.toString().split('\n')[0];
  const lines = [];
  for (const cmd of ['ffmpeg', 'ffprobe']) lines.push(`${cmd}: ${await v(cmd).catch(() => 'MISSING. On a Mac: brew install ffmpeg')}`);
  const sample = { width: 200, height: 100, side: 10, logoHeight: 10, style: { color: '#fff', accent: '#fff', background: '#000' } };
  const item = { ...TEXT_KINDS.caption, max: 20, min: 20, runs: textRuns('test'), position: 'top', place: 'Test' };
  const text = await draw({ cards: { ...sample, list: [{ png: tmp('.png'), items: [item] }] } }).then(() => 'yes', (e) => `MISSING. ${e.message}`);
  lines.push(`drawing text: ${text}`);
  const macos = await macosVersion();
  lines.push(`automatic captions: ${text === 'yes' && parseInt(macos, 10) >= 26 ? 'yes' : `no, they need macOS 26 or later (this is ${macos})`}`);
  console.log(lines.join('\n'));
  if (lines.some((l) => l.includes('MISSING'))) process.exitCode = 1;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      count: { type: 'string' },
      language: { type: 'string' },
      install: { type: 'boolean' },
    },
  });
  const [command, target] = positionals;
  const need = (what) => target ?? fail(`Usage: node reel.mjs ${command} <${what}>`);
  const outDir = path.resolve(values.out ?? 'reel-frames');
  if (command === 'check') return check();
  if (command === 'inspect') return inspect(need('clip or folder'), outDir);
  if (command === 'render') return render(need('plan.json'));
  if (command === 'captions') return captions(need('plan.json'), values.language ?? fail('Say which language is spoken, e.g. --language en-US.'), values.install);
  if (command === 'frames') {
    const m = await probe(path.resolve(need('video')));
    if (m.width === undefined || m.image) fail('That is not a video.');
    const from = num(Number(values.from ?? 0), 0, m.duration, '--from');
    const to = num(Number(values.to ?? m.duration), 0, m.duration + 0.05, '--to');
    if (to <= from) fail('--to must be later than --from.');
    const count = num(Number(values.count ?? 15), 1, 30, '--count');
    const out = path.join(outDir, `${path.basename(m.file)}-${from}-${to}.jpg`);
    console.log(await sheet(m, spread(from, to, Math.round(count)), out, `${path.basename(m.file)}, ${from}-${to} s`));
    return undefined;
  }
  return fail('Commands: check, inspect, frames, render, captions. See the top of this file.');
}

main().catch((err) => {
  console.error(err instanceof UserError || err.code?.startsWith?.('ERR_PARSE_ARGS') ? `Error: ${err.message}` : err);
  process.exit(1);
});
