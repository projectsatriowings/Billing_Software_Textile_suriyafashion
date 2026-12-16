// Builds the desktop app icon from the Atriowings logo: the logo centred on a rounded-corner tile.
// Writes electron/assets/icon.ico (16-256 px) and electron/assets/icon.png (512 px).
// Run with Electron (it draws with Chromium's canvas, so no extra packages are needed):
//   npx electron scripts/make-rounded-app-icon.cjs [logo file]
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const src = path.resolve(process.argv.find((a, i) => i > 1 && /\.(png|jpe?g)$/i.test(a)) || path.join(root, 'electron/assets/atriowings-logo.jpg'));
const SIZES = [16, 24, 32, 48, 64, 128, 256, 512];

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html,<html><body></body></html>');
  const mime = /\.png$/i.test(src) ? 'image/png' : 'image/jpeg';
  const dataUrl = `data:${mime};base64,${fs.readFileSync(src).toString('base64')}`;
  const out = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(dataUrl)};
    await img.decode();
    // Tile colour = the logo's own background colour, so no box shows around the logo.
    const probe = document.createElement('canvas'); probe.width = img.width; probe.height = img.height;
    const pc = probe.getContext('2d'); pc.drawImage(img, 0, 0);
    const px = pc.getImageData(4, 4, 1, 1).data;
    const bg = 'rgb(' + px[0] + ',' + px[1] + ',' + px[2] + ')';

    // Master drawing at 1024 px; every size is scaled down from it for clean edges.
    const M = 1024, master = document.createElement('canvas'); master.width = master.height = M;
    const c = master.getContext('2d');
    const radius = M * 0.22;
    c.beginPath(); c.roundRect(0, 0, M, M, radius); c.closePath();
    c.fillStyle = bg; c.fill();
    c.save(); c.clip();
    const w = M * 0.84, h = w * img.height / img.width;
    c.imageSmoothingQuality = 'high';
    c.drawImage(img, (M - w) / 2, (M - h) / 2, w, h);
    c.restore();

    const result = {};
    for (const s of ${JSON.stringify(SIZES)}) {
      let cur = master;
      while (cur.width / 2 >= s) { // halve repeatedly for sharp small icons
        const n = document.createElement('canvas'); n.width = n.height = cur.width / 2;
        const nc = n.getContext('2d'); nc.imageSmoothingQuality = 'high'; nc.drawImage(cur, 0, 0, n.width, n.height); cur = n;
      }
      const f = document.createElement('canvas'); f.width = f.height = s;
      const fc = f.getContext('2d'); fc.imageSmoothingQuality = 'high'; fc.drawImage(cur, 0, 0, s, s);
      result[s] = f.toDataURL('image/png').split(',')[1];
    }
    return { bg, result };
  })()`);

  const pngs = SIZES.filter((s) => s <= 256).map((size) => ({ size, data: Buffer.from(out.result[size], 'base64') }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  pngs.forEach(({ size, data }, i) => {
    const e = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, e); dir.writeUInt8(size >= 256 ? 0 : size, e + 1);
    dir.writeUInt8(0, e + 2); dir.writeUInt8(0, e + 3); dir.writeUInt16LE(1, e + 4); dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(data.length, e + 8); dir.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  fs.writeFileSync(path.join(root, 'electron/assets/icon.ico'), Buffer.concat([header, dir, ...pngs.map((p) => p.data)]));
  fs.writeFileSync(path.join(root, 'electron/assets/icon.png'), Buffer.from(out.result[512], 'base64'));
  console.log(`Icon written (tile colour ${out.bg}) from ${path.relative(root, src)}`);
  app.exit(0);
});
