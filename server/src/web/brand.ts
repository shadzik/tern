import sharp from 'sharp';
import { html, raw, type Raw } from './html.js';

/**
 * Tern's two marks. The tick (a diving tern that is also a check mark) stands for the app: header, icons, approvals.
 * The glide (a tern from the side) stands for the creative side: sign-in picture, empty pages, reports.
 * After changing a drawing, run `npm run assets`: it updates the files in /assets and the logo in the report templates.
 */
export const COLORS = { ink: '#14202b', sea: '#12627d', bill: '#e5402f', billOnDark: '#ff6a55' };

const TICK = { width: 152, height: 116 };
// The red lies under the dark part, so no light line can show between them.
const tick = (wings: string, bill: string) =>
  `<path fill="${bill}" d="M31.7 68.4C36.1 80.9 39.3 96.6 41 116C45.8 104.6 52.8 92.5 61.6 80.2Z"/>` +
  `<path fill="${wings}" d="M0 33C15.6 37.3 27.5 51.6 34.6 77.8Q46.4 76 56.1 88.2C76.6 57.2 109.9 24.5 152 0C109 9 75 33 54.5 65C42 45.5 24 33.5 0 33Z"/>`;

const glideShapes = (body: string, bill: string) =>
  `<path fill="${bill}" d="M106 42C120 46 130 51 140 58.5C126 57 114 57 100 60Z"/>` +
  `<path fill="${body}" d="M10 0C32 30 58 44 86 39C95 35 105 37 111 44C110.5 50 107 55 102 59C80 72 44 68 0 88C16 72 32 63 50 59C32 48 16 28 10 0Z"/>`;

const wordmark = (color: string) =>
  `<g transform="translate(172 44) scale(1.25) skewX(-10)" fill="none" stroke="${color}" stroke-width="10">` +
  '<path d="M11 0V33C11 42 15 46 23 46H29M0 16H28"/><path d="M37 31H70C70 21.5 63 14 53.5 14S37 21.5 37 31S44 47.5 53.5 47.5C60 47.5 65 44.5 68 40"/>' +
  '<path d="M84 11V51M84 33C84 21.5 91 15.5 102 16"/><path d="M113 11V51M113 31C113 21 119.5 14 128 14S142 20 142 29V51"/></g>';

type On = 'light' | 'dark';
const colorsOn = (on: On): [main: string, bill: string] => (on === 'dark' ? ['#fff', COLORS.billOnDark] : [COLORS.ink, COLORS.bill]);
const svg = (width: number, height: number, shapes: string, shownHeight = height) =>
  `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Tern" width="${Math.round((width * shownHeight) / height)}" height="${shownHeight}" viewBox="0 0 ${width} ${height}">${shapes}</svg>`;

/** The tick with the name next to it, `height` pixels high. */
export function logo(height: number, on: On): Raw {
  const [main, bill] = colorsOn(on);
  return raw(svg(356, 116, tick(main, bill) + wordmark(main), height));
}

/** The gliding tern. Decoration, so screen readers skip it. */
export function glide(height: number, on: On): Raw {
  return html`<span aria-hidden="true">${raw(svg(140, 88, glideShapes(...colorsOn(on)), height))}</span>`;
}

/** The glide with the name next to it. The reports show it in their own text colour, which also works in dark mode. */
const glideLogo = (main: string, bill: string, height = 110) =>
  svg(356, 110, `<g transform="translate(0 11)">${glideShapes(main, bill)}</g>${wordmark(main)}`, height);

/** The app icon: the tick on sea blue. `corner` 0 is a full square, for systems that round it themselves. */
export function iconSvg(corner: number, size = 100): string {
  const scale = 0.47;
  const [x, y] = [(100 - TICK.width * scale) / 2, (100 - TICK.height * scale) / 2];
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${size}" height="${size}"><rect width="100" height="100" rx="${corner}" fill="${COLORS.sea}"/>` +
    `<g transform="translate(${x.toFixed(2)} ${y.toFixed(2)}) scale(${scale})">${tick('#fff', COLORS.billOnDark)}</g></svg>`
  );
}

/** The app icon inside a page. Decoration, so screen readers skip it. */
export const appIcon = (size: number): Raw => html`<span aria-hidden="true">${raw(iconSvg(22, size))}</span>`;

const pngs = new Map<string, Promise<Buffer>>();
export function iconPng(size: number, corner: number): Promise<Buffer> {
  const key = `${size}/${corner}`;
  let png = pngs.get(key);
  if (!png) {
    png = sharp(Buffer.from(iconSvg(corner)), { density: (72 * size) / 100 }).resize(size, size).png().toBuffer();
    pngs.set(key, png);
  }
  return png;
}

export const reportLogo = (): string => glideLogo('currentColor', COLORS.bill, 26);

/** The files in /assets, by name. `-dark` is for dark backgrounds. */
export function assetFiles(): Record<string, string> {
  return {
    'logo.svg': logo(116, 'light').value,
    'logo-dark.svg': logo(116, 'dark').value,
    'glide-logo.svg': glideLogo(...colorsOn('light')),
    'glide-logo-dark.svg': glideLogo(...colorsOn('dark')),
    'glide.svg': svg(140, 88, glideShapes(...colorsOn('light'))),
    'glide-dark.svg': svg(140, 88, glideShapes(...colorsOn('dark'))),
    'icon.svg': iconSvg(22, 512),
  };
}

let cover: Promise<Buffer> | undefined;
/** The picture that chat apps and social networks show next to a link to this website. */
export const coverPng = (): Promise<Buffer> => (cover ??= sharp(Buffer.from(coverSvg())).png().toBuffer());

function coverSvg(): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="${COLORS.sea}"/>` +
    '<path fill="#0e5069" d="M0 500C260 460 520 540 780 505C960 480 1090 480 1200 500V630H0Z"/><path fill="#0b4259" d="M0 566C240 540 470 590 740 566C920 550 1080 548 1200 560V630H0Z"/>' +
    '<path fill="none" stroke="#fff" stroke-opacity=".5" stroke-width="5" stroke-linecap="round" stroke-dasharray="0 19" d="M-20 470C230 480 420 430 560 300C590 270 620 262 660 262"/>' +
    `<g transform="translate(700 130) scale(2.6)">${glideShapes('#fff', COLORS.billOnDark)}</g><g transform="translate(90 90) scale(1.15)">${tick('#fff', COLORS.billOnDark) + wordmark('#fff')}</g></svg>`
  );
}

/** The sign-in picture: a tern over the sea, at the end of its long flight. */
export function signInArt(): Raw {
  return html`<svg class="art" aria-hidden="true" viewBox="0 0 600 800" preserveAspectRatio="xMidYMid slice">
    <path fill="#0e5069" d="M0 640C150 610 290 664 430 640C500 628 560 626 600 634V800H0Z"/>
    <path fill="#0b4259" d="M0 716C130 694 250 742 390 722C480 710 550 706 600 712V800H0Z"/>
    <path class="route" d="M-20 610C120 640 214 560 150 462C96 380 100 300 236 300"/>
    <g class="bird"><g transform="translate(262 218) scale(1.65)">${raw(glideShapes('#fff', COLORS.billOnDark))}</g></g></svg>`;
}
