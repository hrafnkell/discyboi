/**
 * Disc debug page: what the connected disc reports, any published firmware (older ones too, or a
 * signed image from a file), live raw sensor readings, the disc's log, and the raw recording of
 * the latest throw. For builders checking a new board and for chasing problems.
 */
import '../style.css';
import '../throws/throws.css';
import './debug.css';
import type { LiveSample } from '../ble/protocol';
import { compareVersions } from '../ble/smp';
import { DevicePanel, type FirmwareManifest } from '../ui/devicePanel';
import { h, segmented } from '../ui/dom';

interface Published extends FirmwareManifest {
  date: number;
}

const fake = new URLSearchParams(location.search).has('fake');

const toasts = h('div.toasts', { 'aria-live': 'polite' });
const toast = (msg: string, kind?: 'err') => {
  const t = h('div.toast', { class: kind === 'err' ? 'toast err' : 'toast' }, msg);
  toasts.append(t);
  setTimeout(() => t.remove(), 5000);
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const device = new DevicePanel(fake, () => undefined, toast);
const q = fake ? '?fake=1' : '';
document.body.classList.add('page');
document.body.append(
  h('header.topbar', {},
    h('a.brand', { href: '../', title: 'About discyboi' }, h('span.logo'), 'discyboi', h('small', {}, 'disc debug')),
    h('a.ghostbtn.navlink', { href: `./index.html${q}` }, '← Flight lab'),
    h('a.ghostbtn.navlink', { href: `./throws.html${q}` }, 'Throws'),
    h('div.spacer'), device.el),
  toasts,
);
const wrap = h('main.dwrap');
document.body.append(wrap);

const card = (title: string, ...kids: (Node | null)[]) => h('section.card', {}, h('div.cardhead', {}, h('h2', {}, title)), ...kids);
const saveFile = (data: BlobPart, name: string, type: string) => {
  const a = h('a', { href: URL.createObjectURL(new Blob([data], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

// ---------------------------------------------------------------- disc
const infoEl = h('dl.kv');
function renderInfo() {
  const dev = device.device, s = device.deviceStatus;
  if (!dev) {
    infoEl.replaceChildren(h('p.muted', {}, 'Connect a disc to start (Connect disc, top right).'));
    return;
  }
  const row = (k: string, v: string) => [h('dt', {}, k), h('dd', {}, v)];
  infoEl.replaceChildren(
    ...row('Firmware', dev.firmware ?? 'older than 0.2.0'),
    ...row('State', device.updateProgress ?? s?.state ?? '…'),
    ...row('Battery', s ? `${(s.batteryMv / 1000).toFixed(2)} V` : '…'),
    ...row('Throws since power-on', s ? String(s.throws) : '…'),
  );
}

// ---------------------------------------------------------------- firmware
let published: Published[] = [];
const fwList = h('div.fwlist', {}, h('p.muted', {}, 'Loading…'));
const fileInput = h('input', { type: 'file', accept: '.bin', hidden: true });
fileInput.addEventListener('change', async () => {
  const f = fileInput.files?.[0];
  fileInput.value = '';
  if (!f) return;
  try {
    await device.installFile(new Uint8Array(await f.arrayBuffer()));
  } catch (e) {
    toast(`That file can't be installed: ${errText(e)}`, 'err');
  }
});
const fileBtn = h('button.ghostbtn', { type: 'button', onclick: () => fileInput.click(), title: 'A signed app image (zephyr.signed.bin from firmware/build.sh)' }, 'Install from file…');

async function loadFirmware() {
  try {
    const res = await fetch('/firmware/index.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    published = ((await res.json()) as Published[]).filter((m) => /^[\w.+-]+\.bin$/.test(m.file));
  } catch {
    published = [];
    fwList.replaceChildren(h('p.muted', {}, 'Could not load the list of published firmware.'));
    return;
  }
  renderFirmware();
}

function renderFirmware() {
  if (!published.length) return;
  const dev = device.device, busy = !!device.updateProgress;
  const newest = published[0]?.version;
  fwList.replaceChildren(
    h('table.fwtable', {},
      h('tbody', {},
        ...published.map((m) => {
          const installed = dev?.firmware === m.version;
          const older = dev?.firmware && compareVersions(m.version, dev.firmware) < 0;
          const btn = h('button.ghostbtn', { type: 'button', disabled: !dev?.updateFirmware || installed || busy, onclick: () => void device.installPublished(m) }, installed ? 'Installed' : older ? 'Downgrade' : 'Install');
          return h('tr', { class: installed ? 'on' : undefined },
            h('td', {}, h('b', {}, m.version.split('+')[0]), h('span.muted', {}, ` +${m.version.split('+')[1] ?? ''}`), m.version === newest ? h('span.tag', {}, 'latest') : null),
            h('td.muted', {}, new Date(m.date).toLocaleDateString()),
            h('td.muted', {}, `${Math.round(m.size / 1024)} KB`),
            h('td.right', {}, btn));
        }))),
  );
}

// ---------------------------------------------------------------- live sensors
type Group = 'gyro' | 'acc' | 'rimAcc' | 'hg';
const GROUPS: { id: Group; label: string; unit: string; title: string }[] = [
  { id: 'gyro', label: 'Gyro', unit: 'dps', title: 'Centre IMU gyro (±4000 dps)' },
  { id: 'acc', label: 'Accel', unit: 'g', title: 'Centre IMU accelerometer, low-g (±16 g)' },
  { id: 'rimAcc', label: 'Rim accel', unit: 'g', title: 'Rim IMU (9 mm out) accelerometer, low-g' },
  { id: 'hg', label: 'High-g', unit: 'g', title: 'Centre IMU high-g accelerometer (±320 g)' },
];
const HISTORY_S = 10;
const samples: { t: number; s: LiveSample }[] = [];
let group: Group = 'acc';
let live = false;
let lastSample: LiveSample | undefined;
let rate = 0, rateCount = 0, rateT0 = 0;

const liveBtn = h('button.ghostbtn', { type: 'button', onclick: () => void toggleLive() }, 'Start');
const groupSeg = segmented(GROUPS.map((g) => ({ id: g.id, label: g.label, title: g.title })), group, (g) => {
  group = g;
  draw();
});
const canvas = h('canvas.livechart', { width: 800, height: 220 });
const liveTable = h('table.livetable');
const liveNote = h('p.muted', {}, 'Raw readings from both motion sensors, about 24 a second. The disc stays awake while this runs. Lying still, the accelerometers should read about 1 g, pointing up.');

async function toggleLive() {
  const dev = device.device;
  if (live) {
    live = false;
    await dev?.stopLive?.();
  } else {
    if (!dev?.startLive) return;
    samples.length = 0;
    rateCount = 0;
    rateT0 = performance.now();
    try {
      await dev.startLive((s) => {
        const t = performance.now();
        lastSample = s;
        samples.push({ t, s });
        while (samples.length && samples[0].t < t - HISTORY_S * 1000) samples.shift();
        rateCount++;
        if (t - rateT0 > 1000) {
          rate = (rateCount * 1000) / (t - rateT0);
          rateCount = 0;
          rateT0 = t;
        }
      });
      live = true;
      requestAnimationFrame(frame);
    } catch (e) {
      toast(errText(e), 'err');
    }
  }
  renderLive();
}

const mag = (v: number[]) => Math.hypot(v[0], v[1], v[2]);
/** Fixed decimals, without a "-0". */
const f2 = (v: number, d = 2) => {
  const r = Number(v.toFixed(d));
  return (r === 0 ? 0 : r).toFixed(d);
};

function renderLive() {
  const dev = device.device;
  liveBtn.textContent = live ? 'Stop' : 'Start';
  liveBtn.disabled = !dev?.startLive || !!device.updateProgress;
  const s = lastSample;
  if (!s) {
    liveTable.replaceChildren();
    return;
  }
  const row = (label: string, v: number[], d: number, unit: string) =>
    h('tr', {}, h('th', {}, label), ...v.map((x) => h('td', {}, f2(x, d))), h('td.muted', {}, `|${f2(mag(v), d)}| ${unit}`));
  // Spin from the gyro z, and the in-plane rim − centre difference (centripetal, for spin above ~650 rpm).
  const diff = Math.hypot(s.rimAcc[0] - s.acc[0], s.rimAcc[1] - s.acc[1]);
  liveTable.replaceChildren(
    h('thead', {}, h('tr', {}, h('th'), h('th', {}, 'x'), h('th', {}, 'y'), h('th', {}, 'z'), h('th'))),
    h('tbody', {},
      row('Gyro', s.gyro, 0, 'dps'),
      row('Accel', s.acc, 2, 'g'),
      row('High-g', s.hg, 1, 'g'),
      row('Rim accel', s.rimAcc, 2, 'g'),
      row('Rim high-g', s.rimHg, 1, 'g')),
    h('tfoot', {}, h('tr', {}, h('td.muted', { colspan: 5 },
      `State ${s.state} · ${rate.toFixed(0)} samples/s · spin (gyro z) ${f2(s.gyro[2] / 6, 0)} rpm · rim − centre ${f2(diff, 2)} g`))),
  );
}

const AXIS_COLORS = ['#ff6b6b', '#52d39a', '#4ea8ff'];
function draw() {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, hgt = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hgt * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, hgt);
  if (!samples.length) return;
  const now = samples[samples.length - 1].t;
  const vals = samples.map((p) => p.s[group]);
  let lo = Math.min(...vals.flat()), hi = Math.max(...vals.flat());
  const pad = Math.max((hi - lo) * 0.1, group === 'gyro' ? 20 : 0.2);
  lo -= pad;
  hi += pad;
  const x = (t: number) => w - ((now - t) / (HISTORY_S * 1000)) * w;
  const y = (v: number) => hgt - ((v - lo) / (hi - lo)) * hgt;
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 1;
  if (lo < 0 && hi > 0) {
    ctx.beginPath();
    ctx.moveTo(0, y(0));
    ctx.lineTo(w, y(0));
    ctx.stroke();
  }
  ctx.fillStyle = '#93a1b0';
  ctx.font = '11px system-ui, sans-serif';
  const unit = GROUPS.find((g) => g.id === group)!.unit;
  ctx.fillText(`${f2(hi, 1)} ${unit}`, 4, 12);
  ctx.fillText(`${f2(lo, 1)} ${unit}`, 4, hgt - 4);
  ctx.lineWidth = 2;
  for (let a = 0; a < 3; a++) {
    ctx.strokeStyle = AXIS_COLORS[a];
    ctx.beginPath();
    samples.forEach((p, i) => (i ? ctx.lineTo(x(p.t), y(p.s[group][a])) : ctx.moveTo(x(p.t), y(p.s[group][a]))));
    ctx.stroke();
  }
}

let lastRender = 0;
function frame(t: number) {
  if (!live) return;
  draw();
  if (t - lastRender > 200) {
    lastRender = t;
    renderLive();
  }
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- log
const logPre = h('pre.log', { hidden: true });
let logText = '';
const logBtn = h('button.ghostbtn', { type: 'button', onclick: () => void readLog() }, 'Read log');
const copyBtn = h('button.ghostbtn', { type: 'button', hidden: true, onclick: () => navigator.clipboard.writeText(logText).then(() => toast('Log copied'), () => toast('Could not copy', 'err')) }, 'Copy');
const saveLogBtn = h('button.ghostbtn', { type: 'button', hidden: true, onclick: () => saveFile(logText, `discyboi-log-${stamp()}.txt`, 'text/plain') }, 'Save');

async function readLog() {
  const dev = device.device;
  if (!dev?.readLog) return;
  logBtn.disabled = true;
  try {
    logText = await dev.readLog((p) => (logBtn.textContent = `Reading ${Math.round(p * 100)}%`));
    logPre.textContent = logText || '(empty)';
    logPre.hidden = copyBtn.hidden = saveLogBtn.hidden = false;
    logPre.scrollTop = logPre.scrollHeight;
  } catch (e) {
    toast(errText(e), 'err');
  } finally {
    logBtn.textContent = 'Read log';
    renderButtons();
  }
}

// ---------------------------------------------------------------- raw recording
const rawBtn = h('button.ghostbtn', { type: 'button', onclick: () => void downloadRaw() }, 'Download');
async function downloadRaw() {
  rawBtn.disabled = true;
  rawBtn.textContent = 'Downloading…';
  try {
    const file = await device.downloadCapture();
    saveFile(file as BlobPart, `discyboi-capture-${stamp()}.bin`, 'application/octet-stream');
  } catch (e) {
    toast(errText(e), 'err');
  } finally {
    rawBtn.textContent = 'Download';
    renderButtons();
  }
}

// ---------------------------------------------------------------- page
function renderButtons() {
  const dev = device.device, busy = !!device.updateProgress;
  logBtn.disabled = !dev?.readLog || busy;
  rawBtn.disabled = !dev?.downloadCapture || busy;
  fileBtn.disabled = !dev?.updateFirmware || busy;
}

let wasConnected = false;
device.onChange = () => {
  const on = !!device.device;
  if (!on && (live || wasConnected)) {
    live = false;
    lastSample = undefined;
    samples.length = 0;
  }
  wasConnected = on;
  renderInfo();
  renderFirmware();
  renderLive();
  renderButtons();
};

wrap.append(
  card('Disc', infoEl),
  card('Firmware',
    h('p.muted', {}, 'Every published version, newest first. The disc tries new firmware once and goes back to the old one if it doesn\'t start properly. Older versions may lack features this site uses.'),
    fwList, h('div.row', {}, fileBtn, fileInput)),
  card('Live sensors', h('div.row', {}, liveBtn, groupSeg.el), canvas, liveTable, liveNote),
  card('Log', h('p.muted', {}, 'What the disc has logged since it was switched on (firmware 0.4.4+): the start-up checks first, then the most recent lines.'), h('div.row', {}, logBtn, copyBtn, saveLogBtn), logPre),
  card('Latest throw recording', h('p.muted', {}, 'The raw sensor data of the last throw (3 s at 960 Hz from both sensors) as a .bin file, for firmware/test/replay.'), h('div.row', {}, rawBtn)),
);
device.onChange();
void loadFirmware();
window.addEventListener('pagehide', () => void device.device?.stopLive?.());
