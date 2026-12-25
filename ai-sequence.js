'use strict';

/* ═══════════════════════════════════════════════════════════════════
   ai-sequence.js  (v2 — with Gold Training Example Support)
   ─────────────────────────────────────────────────────────────────
   New in v2:
   • Loads gold examples from disk (JSON file written by training studio)
   • Gold examples are prioritized over workshop history in blending
   • Gold examples are marked `is_gold: true` in the LLM payload so the
     model follows them closely
   • Graceful fallback: if no gold file and no LLM key → deterministic
     rules still work, using workshop history alone
   ═══════════════════════════════════════════════════════════════════ */

const fs   = require('fs');
const path = require('path');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r05 = v => Math.round(v * 2) / 2;
const pnum = v => { const n = parseFloat(String(v).replace(',', '.')); return isFinite(n) ? n : 0; };
const cleanName = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
const norm = s => String(s == null ? '' : s).trim().toLowerCase();

function uniqueRounded(arr, step = 0.5) {
  const map = new Map();
  for (const v of arr) {
    if (!isFinite(v) || v <= 0) continue;
    const k = Math.round(v / step) * step;
    if (!map.has(k)) map.set(k, v);
  }
  return Array.from(map.values()).sort((a, b) => a - b);
}
function uniqNumbers(arr) {
  const out = [];
  for (const v of arr) {
    const n = pnum(v);
    if (isFinite(n) && !out.some(x => Math.abs(x - n) < 1e-6)) out.push(n);
  }
  return out.sort((a, b) => a - b);
}
function median(arr) {
  if (!arr.length) return 0;
  const a = arr.slice().sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function makeBBox(dx, dy, dz) {
  const dims = [dx, dy, dz].sort((a, b) => b - a);
  const maxDim = dims[0], midDim = dims[1], minDim = dims[2];
  return {
    dx, dy, dz, maxDim, midDim, minDim,
    aspect: minDim > 0 ? maxDim / minDim : 0,
    crossRatio: minDim > 0 ? midDim / minDim : 0,
    planarity: midDim > 0 ? maxDim / midDim : 0
  };
}
function fmtDims(b) {
  if (!b) return '';
  const f = v => Math.round(v);
  return `${f(b.maxDim)}×${f(b.midDim)}×${f(b.minDim)} mm`;
}

/* ─────────────────────────── Part Type Hints ─────────────────────── */

const PART_TYPE_MAP = {
  auto:     { kind: null,        label: 'Auto-detect',                    boost: 0 },
  shaft:    { kind: 'shaft',     label: 'Shaft / Axle / Pin (Turned)',    boost: 6 },
  plate:    { kind: 'plate',     label: 'Plate / Block / Bracket',        boost: 6 },
  sheet:    { kind: 'sheet',     label: 'Sheet Metal',                    boost: 6 },
  assembly: { kind: 'assembly',  label: 'Welded Assembly',                boost: 6 },
  fastener: { kind: 'fastener',  label: 'Fastener / Bolted Assembly',     boost: 6 },
  complex:  { kind: 'complex',   label: 'Complex CNC / 3D Contour',       boost: 6 },
  gear:     { kind: 'gear',      label: 'Gear / Sprocket',                boost: 6 },
  bushing:  { kind: 'bushing',   label: 'Bushing / Sleeve / Ring',        boost: 6 },
  housing:  { kind: 'housing',   label: 'Housing / Casing',               boost: 6 }
};
function normalizePartType(raw) {
  const k = String(raw || 'auto').trim().toLowerCase();
  return PART_TYPE_MAP[k] ? k : 'auto';
}
function partTypeInfo(raw) { return PART_TYPE_MAP[normalizePartType(raw)] || PART_TYPE_MAP.auto; }

/* ─────────────────────────── Gold Example Loading ────────────────── */

function loadGoldExamples() {
  const filePath = process.env.TRAINING_EXAMPLES_PATH
    || path.join(process.cwd(), 'data', 'training-examples.json');
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    const arr = Array.isArray(data) ? data : (data.examples || []);
    return arr
      .filter(e => (e.quality_score || 0) >= 4)
      .map(normalizeTrainingExample)
      .filter(e => e && e.operations.length);
  } catch (err) {
    console.warn('[ai-sequence] Could not load gold examples:', err.message);
    return [];
  }
}

function normalizeTrainingExample(e) {
  const input   = e.input || {};
  const output  = e.output || {};
  const specs   = input.drawing_specs || {};
  const partName = input.part_name || e.part_name || specs['Part Name'] || '';
  const material = input.material || specs.Material || specs['Material'] || e.material || '';
  const ops = (output.operations || e.operations || []).map(o => ({
    operation_name:   o.operation_name || '',
    operational_time: pnum(o.operational_time),
    setup_time:       pnum(o.setup_time),
    department:       o.department || '',
    notes:            o.notes || ''
  })).filter(o => o.operation_name);
  if (!ops.length) return null;
  return {
    part_name: partName,
    part_type: e.part_type || 'auto',
    material,
    operations: ops,
    quality_score: e.quality_score || 5,
    drawing_specs: specs,
    is_gold: true
  };
}

/* ─────────────────────────── STEP parser ─────────────────────────── */

function analyzeStepText(text, filename) {
  const geo = {
    source: 'step', fileName: filename || '',
    bodies: 0, faces: 0, planes: 0,
    cylRadii: [], cylRadiiUnique: [], cylCount: 0,
    circleRadii: [], circleCount: 0,
    cones: [], tori: [], spheres: 0, bsplines: 0, ellipses: 0,
    products: [], bbox: null, unit: 'mm'
  };
  if (!text || text.length < 50) return geo;

  const countRe = re => (text.match(re) || []).length;
  geo.bodies = countRe(/(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\s*\(/g);
  geo.faces = countRe(/ADVANCED_FACE\s*\(/g);
  geo.planes = countRe(/\bPLANE\s*\(/g);
  geo.spheres = countRe(/SPHERICAL_SURFACE\s*\(/g);
  geo.bsplines = countRe(/B_SPLINE_SURFACE(?:_WITH_KNOTS)?\s*\(/g);
  geo.ellipses = countRe(/\bELLIPSE\s*\(/g);

  if (/CONVERSION_BASED_UNIT\s*\(\s*'INCH'/i.test(text)) geo.unit = 'inch';
  else geo.unit = 'mm';
  const scale = geo.unit === 'inch' ? 25.4 : 1;

  const grab = (re, n) => {
    const out = []; let m; re.lastIndex = 0;
    while ((m = re.exec(text)) && out.length < 6000) {
      out.push(n === 1 ? parseFloat(m[1]) : [parseFloat(m[1]), parseFloat(m[2])]);
    }
    return out;
  };

  const rawCyl = grab(/CYLINDRICAL_SURFACE\s*\(\s*'[^']*'\s*,\s*#\d+\s*,\s*([-+0-9.eE]+)\s*\)/g, 1).filter(v => v > 0);
  const rawCir = grab(/CIRCLE\s*\(\s*'[^']*'\s*,\s*#\d+\s*,\s*([-+0-9.eE]+)\s*\)/g, 1).filter(v => v > 0);
  const rawCone = grab(/CONICAL_SURFACE\s*\(\s*'[^']*'\s*,\s*#\d+\s*,\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)/g, 2);
  const rawTori = grab(/TOROIDAL_SURFACE\s*\(\s*'[^']*'\s*,\s*#\d+\s*,\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)/g, 2);

  geo.cylRadii = rawCyl.map(r => r * scale);
  geo.cylCount = geo.cylRadii.length;
  geo.cylRadiiUnique = uniqueRounded(geo.cylRadii, 0.5);
  geo.circleRadii = rawCir.map(r => r * scale);
  geo.circleCount = geo.circleRadii.length;
  geo.cones = rawCone.map(([r, a]) => [r * scale, a]);
  geo.tori = rawTori.map(([R, r]) => [R * scale, r * scale]);

  const names = [];
  let m;
  const reProd = /PRODUCT\s*\(\s*'([^']*)'\s*,\s*'([^']*)'/g;
  while ((m = reProd.exec(text)) && names.length < 40) {
    const n = (m[2] || m[1] || '').trim();
    if (n && !/^(none|part|solid|body|product|default|part\d*)$/i.test(n)) names.push(n);
  }
  const reBody = /MANIFOLD_SOLID_BREP\s*\(\s*'([^']*)'/g;
  while ((m = reBody.exec(text)) && names.length < 60) {
    const n = (m[1] || '').trim();
    if (n && !/^(none|part|solid|body|product|default|part\d*)$/i.test(n)) names.push(n);
  }
  const fm = text.match(/FILE_NAME\s*\(\s*'([^']*)'/);
  if (fm && fm[1] && !names.length) names.push(fm[1].replace(/\.(step|stp)$/i, ''));
  geo.products = Array.from(new Set(names)).slice(0, 10);

  const rePt = /CARTESIAN_POINT\s*\(\s*'[^']*'\s*,\s*\(\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)\s*\)\s*\)/g;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let count = 0;
  while ((m = rePt.exec(text)) && count < 200000) {
    const x = +m[1], y = +m[2], z = +m[3];
    if (!isFinite(x) || !isFinite(y) || !isFinite(z)) continue;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    count++;
  }
  if (count > 0 && isFinite(minX)) {
    geo.bbox = makeBBox((maxX - minX) * scale, (maxY - minY) * scale, (maxZ - minZ) * scale);
  }
  return geo;
}

/* ─────────────────────────── STL parser ──────────────────────────── */

function analyzeStlBuffer(buf) {
  const geo = {
    source: 'stl', bodies: 1, faces: 0, triangles: 0, planes: 0,
    cylRadii: [], cylRadiiUnique: [], cylCount: 0,
    circleRadii: [], circleCount: 0,
    cones: [], tori: [], spheres: 0, bsplines: 0, ellipses: 0,
    products: [], bbox: null, unit: 'mm',
    volumeCm3: 0, surfaceAreaCm2: 0, roundness: null
  };
  if (!buf || !buf.length) return geo;

  let isBinary = false, triCount = 0;
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    const expected = 84 + n * 50;
    if (n > 0 && Math.abs(buf.length - expected) <= 64) { isBinary = true; triCount = n; }
  }

  const pts = [];
  if (isBinary) {
    const maxTris = Math.min(triCount, 50000);
    for (let i = 0; i < maxTris; i++) {
      const base = 84 + i * 50 + 12;
      for (let v = 0; v < 3; v++) {
        const o = base + v * 12;
        pts.push([buf.readFloatLE(o), buf.readFloatLE(o + 4), buf.readFloatLE(o + 8)]);
      }
    }
    geo.triangles = triCount;
  } else {
    const text = buf.toString('utf8');
    const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
    let m, c = 0;
    while ((m = re.exec(text)) && c < 180000) { pts.push([+m[1], +m[2], +m[3]]); c++; }
    geo.triangles = Math.floor(c / 3);
  }
  geo.faces = geo.triangles * 2;
  if (!pts.length) return geo;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
    if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2];
  }
  const dx = maxX - minX, dy = maxY - minY, dz = maxZ - minZ;
  geo.bbox = makeBBox(dx, dy, dz);

  let vol = 0, area = 0;
  for (let i = 0; i + 2 < pts.length; i += 3) {
    const a = pts[i], b = pts[i + 1], c = pts[i + 2];
    const cx = b[1] * c[2] - b[2] * c[1];
    const cy = b[2] * c[0] - b[0] * c[2];
    const cz = b[0] * c[1] - b[1] * c[0];
    vol += (a[0] * cx + a[1] * cy + a[2] * cz) / 6;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    area += Math.sqrt(nx * nx + ny * ny + nz * nz) / 2;
  }
  geo.volumeCm3 = Math.abs(vol) / 1000;
  geo.surfaceAreaCm2 = area / 100;

  const axes = [dx, dy, dz];
  const longAxis = axes.indexOf(Math.max(...axes));
  const cx0 = (minX + maxX) / 2, cy0 = (minY + maxY) / 2, cz0 = (minZ + maxZ) / 2;
  const radii = [];
  for (let i = 0; i < pts.length; i += 2) {
    const p = pts[i];
    let r;
    if (longAxis === 0) r = Math.hypot(p[1] - cy0, p[2] - cz0);
    else if (longAxis === 1) r = Math.hypot(p[0] - cx0, p[2] - cz0);
    else r = Math.hypot(p[0] - cx0, p[1] - cy0);
    radii.push(r);
  }
  const medR = median(radii);
  let variance = 0;
  for (const r of radii) variance += (r - medR) * (r - medR);
  const std = Math.sqrt(variance / Math.max(radii.length, 1));
  geo.roundness = {
    medianRadius: medR,
    radiusStdRatio: medR > 0 ? std / medR : 1,
    isCylindrical: (geo.bbox.aspect >= 1.8 && medR > 0 && std / medR < 0.32)
  };
  return geo;
}

/* ─────────────────────────── Drawing text parser ─────────────────── */

const KNOWN_MATERIALS = /\b(S235JR|S235J0|S235J2|S355JR|S355J0|S355J2|S275JR|S275J0|S355MC|S420MC|St37|St52|C15|C22|C35|C40|C45|C45E|C60|42CrMo4|42CrMoS4|41Cr4|34CrNiMo6|16MnCr5|20MnCr5|EN8|EN8D|EN9|EN19|EN24|EN31|AISI\s?1018|AISI\s?1020|AISI\s?1045|AISI\s?4140|AISI\s?4340|AISI\s?304|AISI\s?316|AISI\s?316L|SS\s?304|SS\s?316|SS\s?316L|SUS304|SUS316|6061(?:-T6)?|6082(?:-T6)?|6063(?:-T6)?|7075(?:-T6)?|2024(?:-T3|-T4)?|5052|5083|AlSi10Mg|AlSi7Mg|ADC12|GG20|GG25|GG30|GGG40|GGG50|GGG60|EN-GJL-250|EN-GJS-400-15|Duplex|Bronze|Brass|Copper|Titanium|Ti-6Al-4V|CuZn|C36000)\b/i;

function parseDrawingText(text) {
  const t = String(text || '');
  const f = {
    rawText: t, material: '', diameters: [], threads: [], tolerances: [], fits: [],
    raValues: [], heatTreatment: '', coating: '', welding: false,
    chamfer: '', fillet: '', deburr: false, quantity: null,
    partName: '', drawingNo: '', projectName: '', clientName: '', title: '',
    units: 'mm', thickness: null, bend: false, generalTol: '',
    tightTol: false, hrc: null, keywords: [], minTol: null, minRa: null,
    userStockType: '', userToleranceLevel: '', userHeatTreatment: false, userWelding: false
  };
  if (!t.trim()) return f;

  let m;
  const mat = t.match(KNOWN_MATERIALS);
  if (mat) f.material = mat[1].replace(/\s+/g, ' ').toUpperCase();
  else {
    const mm = t.match(/(?:material|matl?\.?)\s*[:\-]?\s*([A-Za-z0-9 .\-\/+]{2,40})/i);
    if (mm) f.material = mm[1].trim();
  }

  const diaRe = /[\u00D8\u03A6\u2300\u00F8\u0424]\s*([0-9]+(?:[.,][0-9]+)?)/g;
  while ((m = diaRe.exec(t)) && f.diameters.length < 40) f.diameters.push(pnum(m[1]));
  f.diameters = uniqNumbers(f.diameters);

  const thRe = /\b(M\s?\d+(?:[.,]\d+)?(?:\s*[xX×]\s*[\d.,]+)?|UNC\s?\d+(?:[-#]\d+)?|UNF\s?\d+(?:[-#]\d+)?|\d+\/\d+\s*-\s*\d+\s*UNC)\b/g;
  while ((m = thRe.exec(t)) && f.threads.length < 40) f.threads.push(m[1].replace(/\s+/g, '').toUpperCase());
  f.threads = Array.from(new Set(f.threads));

  const tolRe = /(?:±|\+\/-|\+-)\s*([0-9]*[.,]?[0-9]+)/g;
  while ((m = tolRe.exec(t)) && f.tolerances.length < 30) {
    const v = pnum(m[1]); if (v > 0) f.tolerances.push(v);
  }
  const asymRe = /([+-]\s*0?[.,]\d{2,4})\s*\/\s*([+-]\s*0?[.,]\d{2,4})/g;
  while ((m = asymRe.exec(t)) && f.tolerances.length < 40) {
    f.tolerances.push(Math.abs(pnum(m[1])), Math.abs(pnum(m[2])));
  }
  f.tolerances = uniqNumbers(f.tolerances);

  const fitRe = /\b((?:JS|js|H|h|G|g|F|f|E|e|D|d|K|k|M|m|N|n|P|p|R|r|S|s))(5|6|7|8|9|10|11|12|13)\b/g;
  const validFit = /^(?:JS|js|H|h|G|g|F|f|E|e|D|d|K|k|M|m|N|n|P|p|R|r|S|s)(?:5|6|7|8|9|10|11|12|13)$/;
  while ((m = fitRe.exec(t)) && f.fits.length < 30) {
    const v = m[0];
    if (!/^(M|m)(6|8|10|12)$/.test(v) && validFit.test(v)) f.fits.push(v);
  }
  f.fits = Array.from(new Set(f.fits));

  const raRe = /Ra\s*[=:]?\s*([0-9]+(?:[.,][0-9]+)?)/gi;
  while ((m = raRe.exec(t)) && f.raValues.length < 20) f.raValues.push(pnum(m[1]));
  const nRe = /\bN([3-9]|1[0-2])\b/g;
  const nMap = { 3: 50, 4: 25, 5: 12.5, 6: 6.3, 7: 3.2, 8: 1.6, 9: 0.8, 10: 0.4, 11: 0.2, 12: 0.1 };
  while ((m = nRe.exec(t)) && f.raValues.length < 30) f.raValues.push(nMap[+m[1]]);
  f.raValues = uniqNumbers(f.raValues.filter(v => v > 0));

  const hrcM = t.match(/(?:HRC|HRc)\s*[=:]?\s*(\d{2})(?:\s*[-–~]\s*(\d{2}))?/);
  if (hrcM) f.hrc = { min: +hrcM[1], max: hrcM[2] ? +hrcM[2] : +hrcM[1] };
  const htPatterns = [
    /\b(hardening|hardened|quench(?:ed|ing)?|case\s*hardened|induction\s*hardened|through\s*hardened)\b/i,
    /\b(tempering|tempered)\b/i,
    /\b(nitriding|nitrided|nitride)\b/i,
    /\b(annealing|annealed|normalizing|normalized)\b/i,
    /\b(stress\s*relieving|stress\s*relieved)\b/i
  ];
  const ht = [];
  for (const re of htPatterns) { const x = t.match(re); if (x) ht.push(x[1].toLowerCase()); }
  if (f.hrc || ht.length) f.heatTreatment = ht.length ? ht.join(', ') : 'hardening';

  const coatM = t.match(/\b(powder\s*coat(?:ed|ing)?|paint(?:ed|ing)?|primer|galvani[sz]ed|zinc\s*plat(?:ed|ing)?|anodiz(?:ed|ing)?|chrom(?:e|ium)\s*plat(?:ed|ing)?|black\s*oxide|phosphat(?:e|ed|ing)|epoxy)\b/i);
  if (coatM) f.coating = coatM[1].toLowerCase();

  f.welding = /\b(weld(?:ed|ing)?|fillet\s*weld|butt\s*weld|tig|mig|mag|stick\s*weld|saw\s*weld|AWS\s*D1\.\d|ISO\s*5817)\b/i.test(t);

  const chM = t.match(/(?:chamfer\s*)?([0-9]+(?:[.,][0-9]+)?)\s*[xX×]\s*45\s*°?/);
  if (chM) f.chamfer = `${chM[1]}x45°`;
  else if (/chamfer/i.test(t)) f.chamfer = 'chamfer';

  const flM = t.match(/\bR\s?([0-9]+(?:[.,][0-9]+)?)/);
  if (flM) f.fillet = `R${flM[1]}`;

  f.deburr = /\b(deburr?|remove\s+burrs?|break\s+(?:all\s+)?(?:sharp\s+)?edges?)\b/i.test(t);

  const qM = t.match(/\b(?:qty|quantity|q'?ty|no\.?\s*of\s*pcs?|pcs)\s*[:\-]?\s*(\d{1,6})/i);
  if (qM) f.quantity = +qM[1];

  const partM = t.match(/(?:part\s*(?:name|no\.?|number)?)\s*[:\-]\s*([A-Za-z0-9][A-Za-z0-9 ._\-\/#]{0,40})/i);
  if (partM) f.partName = partM[1].trim();
  const dwgM = t.match(/(?:dwg\.?|drawing)\s*(?:no\.?|number)?\s*[:\-]\s*([A-Za-z0-9][A-Za-z0-9 ._\-\/#]{0,40})/i);
  if (dwgM) f.drawingNo = dwgM[1].trim();
  const projM = t.match(/(?:project|proj\.?)\s*[:\-]\s*([^\n]{2,60})/i);
  if (projM) f.projectName = projM[1].trim();
  const titleM = t.match(/title\s*[:\-]\s*([^\n]{2,60})/i);
  if (titleM) f.title = titleM[1].trim();
  const cliM = t.match(/(?:client|customer)\s*[:\-]\s*([^\n]{2,60})/i);
  if (cliM) f.clientName = cliM[1].trim();

  if (/\b(inch|inches|in\.)\b/i.test(t)) f.units = 'inch';

  const thkM = t.match(/(?:thk\.?|thickness|t)\s*[=:]?\s*([0-9]+(?:[.,][0-9]+)?)\s*(?:mm)?/i);
  if (thkM && /mm|thk|thickness/i.test(t)) f.thickness = pnum(thkM[1]);
  const thk2 = t.match(/([0-9]+(?:[.,][0-9]+)?)\s*mm\s*(?:thk|thickness)/i);
  if (thk2) f.thickness = pnum(thk2[1]);

  f.bend = /\b(bend|bending|bent)\b/i.test(t);

  const gt = t.match(/ISO\s*2768\s*[-–]?\s*([a-zA-Z]{1,2})/i);
  if (gt) f.generalTol = 'ISO 2768-' + gt[1];

  f.minTol = f.tolerances.length ? Math.min(...f.tolerances) : null;
  f.minRa = f.raValues.length ? Math.min(...f.raValues) : null;
  const tightFit = f.fits.some(x => /^(?:H|h|g|f|k|m|n|p|r|s)(5|6|7)$/i.test(x));
  f.tightTol = (f.minTol != null && f.minTol <= 0.05) || tightFit || (f.minRa != null && f.minRa <= 1.6);

  const kw = [];
  if (/\b(shaft|axle|spindle|pin)\b/i.test(t)) kw.push('shaft');
  if (/\b(plate|bracket|cover|base\s*plate|flange|housing|block)\b/i.test(t)) kw.push('plate');
  if (/\b(sheet|sheet\s*metal|bent|fold)\b/i.test(t)) kw.push('sheet');
  if (/\b(weldment|weld(?:ed)?\s*(?:assembly|sub-?assembly)|assembly)\b/i.test(t)) kw.push('assembly');
  if (/\b(gear|sprocket)\b/i.test(t)) kw.push('gear');
  if (/\b(bushing|sleeve|ring)\b/i.test(t)) kw.push('bushing');
  f.keywords = kw;

  return f;
}

function mergeTextFeatures(a, b) {
  const out = { ...a };
  for (const k of ['material', 'drawingNo', 'partName', 'projectName', 'clientName', 'title', 'coating', 'heatTreatment', 'chamfer', 'fillet', 'generalTol']) {
    if ((!out[k] || !String(out[k]).trim()) && b[k]) out[k] = b[k];
  }
  out.diameters = uniqNumbers([...(out.diameters || []), ...((b.diameters || []).map(pnum))]);
  out.threads = Array.from(new Set([...(out.threads || []), ...((b.threads || []).map(x => String(x).toUpperCase()))]));
  out.tolerances = uniqNumbers([...(out.tolerances || []), ...((b.tolerances || []).map(pnum))]);
  out.fits = Array.from(new Set([...(out.fits || []), ...((b.fits || []).map(String))]));
  out.raValues = uniqNumbers([...(out.raValues || []), ...((b.raValues || []).map(pnum))]);
  out.keywords = Array.from(new Set([...(out.keywords || []), ...((b.keywords || []))]));
  if (out.quantity == null && b.quantity != null) out.quantity = +b.quantity;
  if (out.thickness == null && b.thickness_mm != null) out.thickness = +b.thickness_mm;
  out.welding = !!(out.welding || b.welding);
  out.bend = !!(out.bend || b.bend);
  out.deburr = !!(out.deburr || b.deburr);
  if (!out.heatTreatment && b.heatTreatment) out.heatTreatment = String(b.heatTreatment);
  if (!out.hrc && b.hrc) out.hrc = b.hrc;
  if (b.keywords) for (const k of b.keywords) if (['shaft', 'plate', 'sheet', 'assembly', 'gear', 'bushing', 'housing'].includes(k)) out.keywords.push(k);
  out.keywords = Array.from(new Set(out.keywords));
  out.minTol = out.tolerances.length ? Math.min(...out.tolerances) : null;
  out.minRa = out.raValues.length ? Math.min(...out.raValues) : null;
  out.tightTol = !!(out.tightTol || (out.minTol != null && out.minTol <= 0.05) || (out.minRa != null && out.minRa <= 1.6));
  return out;
}

/* ─────────────────────────── Apply user specs ────────────────────── */

function applyUserSpecs(textF, specs) {
  const s = specs || {};
  const out = { ...textF };
  if (s.material && String(s.material).trim()) out.material = String(s.material).trim();
  if (s.quantity != null && s.quantity !== '' && isFinite(+s.quantity)) out.quantity = +s.quantity;

  const stock = String(s.stockType || 'auto').toLowerCase();
  out.userStockType = stock;

  const tol = String(s.toleranceLevel || 'auto').toLowerCase();
  out.userToleranceLevel = tol;
  if (tol === 'tight' || tol === 'tight_0.05') {
    out.tightTol = true;
    out.tolerances = uniqNumbers([...(out.tolerances || []), 0.05]);
    if (!out.fits.length) out.fits = ['H7'];
  } else if (tol === 'precision') {
    out.tightTol = true;
    out.tolerances = uniqNumbers([...(out.tolerances || []), 0.01]);
    out.raValues = uniqNumbers([...(out.raValues || []), 0.8]);
    if (!out.fits.length) out.fits = ['H6'];
  }

  const heatOn = s.heatTreatment === true || s.heatTreatment === 'true' || s.heatTreatment === 'on';
  if (heatOn) {
    out.heatTreatment = out.heatTreatment || 'hardening';
    out.userHeatTreatment = true;
  }
  const weldOn = s.welding === true || s.welding === 'true' || s.welding === 'on';
  if (weldOn) {
    out.welding = true;
    out.userWelding = true;
  }

  out.minTol = out.tolerances?.length ? Math.min(...out.tolerances) : null;
  out.minRa = out.raValues?.length ? Math.min(...out.raValues) : null;
  out.tightTol = !!(out.tightTol || (out.minTol != null && out.minTol <= 0.05) || (out.minRa != null && out.minRa <= 1.6));
  return out;
}

/* ─────────────────────────── Classification ──────────────────────── */

function classify(geo, tf, partTypeRaw) {
  const hintKey = normalizePartType(partTypeRaw);
  const hintInfo = partTypeInfo(hintKey);
  const reasons = [];
  const scores = { shaft: 0, plate: 0, sheet: 0, assembly: 0, fastener: 0, complex: 0, gear: 0, bushing: 0, housing: 0 };
  const bbox = geo?.bbox || null;
  const cylCount = geo?.cylCount || 0;
  const planes = geo?.planes || 0;
  const bsplines = geo?.bsplines || 0;
  const bodies = geo?.bodies || 0;

  if (geo?.source === 'step' && bodies >= 2) {
    scores.assembly += 3;
    reasons.push(`STEP has ${bodies} solid bodies → likely an assembly`);
  }
  if (bbox) {
    const { aspect, crossRatio, planarity } = bbox;
    if (aspect >= 2.2 && crossRatio <= 2.2) {
      scores.shaft += 3;
      reasons.push(`Envelope ${fmtDims(bbox)} → long with near-circular cross-section (aspect ${aspect.toFixed(1)})`);
    } else if (aspect >= 1.8) scores.shaft += 1;

    if (bbox.minDim > 0 && bbox.minDim <= 5 && bbox.midDim >= 15 * bbox.minDim) {
      scores.sheet += 3;
      reasons.push(`Thin section ${bbox.minDim.toFixed(1)} mm with large planar area → sheet metal`);
    }
    if (planarity <= 3.5 && crossRatio >= 2.5) {
      scores.plate += 2;
      reasons.push(`Plate-like proportions ${fmtDims(bbox)}`);
    }
  }
  if (geo?.source === 'stl' && geo.roundness?.isCylindrical) {
    scores.shaft += 4;
    reasons.push(`Mesh roundness: radius variation ${(geo.roundness.radiusStdRatio * 100).toFixed(0)}% around longest axis → cylindrical`);
  }
  if (cylCount >= 4 && planes <= cylCount * 1.5) {
    scores.shaft += 2;
    reasons.push(`${cylCount} cylindrical faces vs ${planes} planar faces → mostly turned`);
  }
  if (planes >= Math.max(6, cylCount * 1.2)) {
    scores.plate += 2;
    reasons.push(`${planes} planar faces vs ${cylCount} cylindrical → milled / plate`);
  }
  if (bsplines > 0) {
    scores.complex += 2;
    reasons.push(`${bsplines} freeform (B-spline) surface(s) → complex CNC milling`);
  }

  if (tf.bend || tf.thickness != null) {
    scores.sheet += 2;
    reasons.push('Drawing mentions thickness/bend → sheet metal');
  }
  if (tf.welding) {
    scores.assembly += 2;
    reasons.push('Weld notes found → welded assembly / joining');
  }
  if (tf.keywords.includes('shaft')) { scores.shaft += 2; reasons.push('Drawing keyword: shaft/axle/pin'); }
  if (tf.keywords.includes('plate')) { scores.plate += 2; reasons.push('Drawing keyword: plate/bracket/cover/flange/housing'); }
  if (tf.keywords.includes('sheet')) { scores.sheet += 2; reasons.push('Drawing keyword: sheet/bent'); }
  if (tf.keywords.includes('assembly')) { scores.assembly += 2; reasons.push('Drawing keyword: assembly/weldment'); }
  if (tf.keywords.includes('gear')) { scores.gear += 3; reasons.push('Drawing keyword: gear/sprocket'); }
  if (tf.keywords.includes('bushing')) { scores.bushing += 3; reasons.push('Drawing keyword: bushing/sleeve/ring'); }
  if (tf.keywords.includes('housing')) { scores.housing += 2; reasons.push('Drawing keyword: housing/casing'); }

  const st = tf.userStockType;
  if (st && st !== 'auto') {
    if (st === 'round_bar' || st === 'round bar') { scores.shaft += 4; reasons.push('User stock type: Round Bar → turned shaft'); }
    else if (st === 'plate') { scores.plate += 3; reasons.push('User stock type: Plate → milled plate'); }
    else if (st === 'block') { scores.plate += 3; reasons.push('User stock type: Block → milled block'); }
    else if (st === 'sheet') { scores.sheet += 4; reasons.push('User stock type: Sheet → sheet metal'); }
    else if (st === 'tube') { scores.shaft += 2; reasons.push('User stock type: Tube → machined tube'); }
    else if (st === 'casting') { scores.complex += 2; reasons.push('User stock type: Casting → machined casting'); }
    else if (st === 'forging') { scores.shaft += 1; scores.complex += 1; reasons.push('User stock type: Forging → machined forging'); }
  }

  let matchedHint = false;
  if (hintKey !== 'auto' && hintInfo.kind) {
    const boost = hintInfo.boost || 6;
    scores[hintInfo.kind] = (scores[hintInfo.kind] || 0) + boost;
    reasons.push(`User selected part type: "${hintInfo.label}" (boosts classification confidence)`);
    if (
      (hintInfo.kind === 'shaft' && (scores.shaft >= 4 || cylCount >= 3)) ||
      (hintInfo.kind === 'plate' && (scores.plate >= 3 || planes >= 4)) ||
      (hintInfo.kind === 'sheet' && (scores.sheet >= 3)) ||
      (hintInfo.kind === 'assembly' && (scores.assembly >= 2 || tf.welding || bodies >= 2)) ||
      (hintInfo.kind === 'fastener' && (bodies >= 2 || tf.threads?.length > 0)) ||
      (hintInfo.kind === 'complex' && (bsplines > 0)) ||
      (hintInfo.kind === 'gear' && tf.keywords.includes('gear')) ||
      (hintInfo.kind === 'bushing' && (cylCount >= 2)) ||
      (hintInfo.kind === 'housing' && (planes >= 4 || cylCount >= 3))
    ) matchedHint = true;
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const top = ranked[0], second = ranked[1];
  let kind;

  if (top[1] === 0) {
    kind = cylCount > planes * 1.2 ? 'shaft' : 'plate';
    reasons.push(`Limited signals — defaulting to ${kind === 'shaft' ? 'turned shaft' : 'milled plate'} flow`);
  } else if (top[1] === second[1] && top[1] > 0) {
    if (scores.sheet >= 2 && (tf.bend || (bbox && bbox.minDim <= 5))) kind = 'sheet';
    else if (scores.shaft >= scores.plate && cylCount >= planes * 0.5) kind = 'shaft';
    else kind = top[0];
    reasons.push('Mixed signals — resolved by thinness / face ratio');
  } else {
    kind = top[0];
  }

  if (bsplines > 0 && kind !== 'assembly' && kind !== 'sheet' && hintKey === 'auto') {
    kind = 'complex';
    reasons.push('Freeform surfaces override to complex CNC milling');
  }

  const labels = {
    shaft: 'Turned Shaft', plate: 'Milled Plate / Block', sheet: 'Sheet Metal Part',
    assembly: tf.welding ? 'Welded Assembly' : 'Mechanical Assembly',
    fastener: 'Fastener / Bolted Assembly', complex: 'Complex CNC Milled Part',
    gear: 'Gear / Sprocket', bushing: 'Bushing / Sleeve / Ring', housing: 'Housing / Casing'
  };
  const deptDefaults = {
    shaft: 'machine shop', plate: 'machine shop', sheet: 'fabrication',
    assembly: 'assembling', fastener: 'assembling', complex: 'machine shop',
    gear: 'machine shop', bushing: 'machine shop', housing: 'machine shop'
  };

  return {
    kind, label: labels[kind] || kind, scores, reasons,
    deptDefault: deptDefaults[kind] || '',
    matchedHint, hintKey, hintLabel: hintInfo.label
  };
}

/* ─────────────────────────── Operation rules ─────────────────────── */

function estimateOps(kindInfo, geo, tf) {
  const kind = kindInfo.kind;
  const ops = [];
  const bbox = geo?.bbox || null;
  const maxDim = bbox ? bbox.maxDim : 120;
  const midDim = bbox ? bbox.midDim : 60;
  const minDim = bbox ? bbox.minDim : 30;

  const cylRadii = geo?.cylRadii || [];
  const cylCount = geo?.cylCount || cylRadii.length;
  const planes = geo?.planes || 0;
  const faces = geo?.faces || 0;
  const circles = geo?.circleRadii || [];
  const bsplines = geo?.bsplines || 0;
  const bodies = geo?.bodies || 0;

  const threads = tf.threads?.length || 0;
  const fits = tf.fits || [];
  const hasH7 = fits.some(f => /^(H|h)[6-9]$/i.test(f)) || fits.some(f => /H7|H8|H6/i.test(f));
  const minRa = tf.minRa != null ? tf.minRa : null;
  const tightTol = !!tf.tightTol;
  const hrc = !!tf.hrc;
  const heat = tf.heatTreatment || '';
  const hasHeat = !!(heat || hrc);
  const tempered = /temper/i.test(heat);
  const coating = tf.coating || '';
  const welding = !!tf.welding;
  const chamfer = !!tf.chamfer;
  const deburr = !!tf.deburr;
  const diameters = tf.diameters || [];

  const add = (name, opMin, setupMin, dept, notes = '') => {
    ops.push({
      operation_name: name,
      operational_time: r05(clamp(opMin, 0.5, 600)),
      setup_time: r05(clamp(setupMin, 0, 120)),
      department: dept,
      notes
    });
  };

  let holes = 0;
  if (kind === 'shaft' || kind === 'bushing' || kind === 'gear') {
    const R = Math.max(minDim, midDim) / 2;
    holes = cylRadii.filter(r => r > 0.6 && r < R * 0.65).length;
    if (!holes && circles.length) holes = circles.filter(r => r > 0.6 && r < R * 0.65).length;
  } else {
    const ref = Math.min(maxDim, midDim) / 2;
    holes = cylRadii.filter(r => r > 0.6 && r <= ref * 0.45).length;
  }
  if (!geo && diameters.length) {
    holes = Math.max(threads, diameters.filter(d => d > 0 && d <= 12).length);
  }

  if (kind === 'shaft' || kind === 'bushing' || kind === 'gear') {
    const D = Math.max(minDim, midDim);
    const L = maxDim;
    const volCm3 = Math.PI / 4 * D * D * L / 1000;
    const cylAreaCm2 = Math.PI * D * L / 100;

    add('Raw Material Cutting', 2 + L / 150, 5, 'machine shop', `Billet Ø${D.toFixed(0)} × ${L.toFixed(0)} mm`);
    add('Facing', D / 20, 5, 'machine shop');
    add('Turning (Rough)', volCm3 / 40, 15, 'machine shop', `Stock ${volCm3.toFixed(0)} cm³`);
    add('Turning (Finish)', volCm3 / 160, 5, 'machine shop');

    if (holes > 0 || threads > 0) add('Drilling', holes * 2 + threads * 1.5, 5, 'machine shop', `${holes} hole feature(s)`);
    if (threads > 0) add('Tapping', threads * 2, 5, 'machine shop', tf.threads.join(', '));

    if (kind === 'bushing') add('Boring & Honing', Math.max(8, cylAreaCm2 / 25), 10, 'machine shop', 'Internal bore + hone');
    else if (kind === 'gear') add('Gear Cutting / Hobbing', Math.max(15, D / 2 + volCm3 / 60), 25, 'machine shop', 'Tooth profile');
    else if (hasH7 && holes > 0) add('Boring', Math.max(4, holes * 3), 6, 'machine shop', 'Precision bore (H7)');

    if (planes >= 4) add('Milling (Flats / Keyways / Slots)', Math.max(5, (planes - 2) * 2.5), 15, 'machine shop', `${planes - 2} extra planar feature(s)`);

    if (hasHeat) {
      add(tempered ? 'Heat Treatment (Hardening)' : 'Heat Treatment', 60, 10, 'heat treatment', heat || (tf.hrc ? `HRC ${tf.hrc.min}-${tf.hrc.max}` : ''));
      if (tempered) add('Tempering', 45, 5, 'heat treatment');
    }

    if (tightTol || (minRa != null && minRa <= 1.6) || hrc || kind === 'gear') {
      add('Grinding', Math.max(5, cylAreaCm2 / 40), 10, 'machine shop', minRa != null ? `Ra ${minRa}` : 'tight tolerance');
    }

    add(chamfer ? `Chamfering (${tf.chamfer})` : 'Deburring & Chamfering', Math.max(2, 2 + faces * 0.12), 2, 'machine shop');
    if (coating) add(`Surface Treatment (${coating})`, 20, 5, 'finishing');
    add('Final Inspection', Math.max(5, 5 + (cylCount + planes) * 1.2), 5, 'quality control');
    add('Packaging', 8, 2, 'packaging');
    return ops;
  }

  if (kind === 'sheet') {
    const thk = tf.thickness != null ? tf.thickness : (bbox && bbox.minDim <= 6 ? bbox.minDim : 3);
    const areaCm2 = (maxDim * midDim) / 100;
    const textPunch = /punch/i.test(tf.rawText || '');
    const textLaser = /laser|plasma|water\s*jet|flame/i.test(tf.rawText || '');

    let cutName = 'Laser Cutting';
    if (textPunch || (!textLaser && holes >= 8)) cutName = 'Punching';
    else if (!textLaser && holes === 0 && maxDim < 600) cutName = 'Shearing';

    add(cutName, Math.max(3, (maxDim + midDim) / 150 + holes * 0.5), 10, 'fabrication', `${thk} mm sheet`);
    const bendHits = (tf.rawText.match(/\bbend/gi) || []).length;
    const bendCount = tf.bend ? Math.max(1, bendHits || 2) : 1;
    add('Bending', Math.max(4, bendCount * 4), 15, 'fabrication', `${bendCount} bend(s)`);
    if (welding || bodies >= 2) {
      add('Welding', Math.max(10, bodies * 6 + 10), 15, 'fabrication');
      add('Grinding / Post-weld Cleaning', Math.max(4, faces * 0.15), 5, 'fabrication');
    }
    if (deburr || chamfer || !welding) add(chamfer ? `Chamfering (${tf.chamfer})` : 'Deburring', Math.max(2, 2 + faces * 0.08), 2, 'fabrication');
    if (coating) add(`Surface Treatment (${coating})`, Math.max(15, areaCm2 / 40), 8, 'finishing');
    add('Dimensional Inspection', Math.max(5, 5 + holes * 1.0), 5, 'quality control');
    add('Packaging', 8, 2, 'packaging');
    return ops;
  }

  if (kind === 'assembly' || kind === 'fastener') {
    const nBodies = Math.max(bodies || 2, 2);
    const isFastener = kind === 'fastener';
    add('Part Fit-up / Preparation', Math.max(10, nBodies * 5 + 8), 10, 'assembling');

    if (welding && !isFastener) {
      add('Welding', Math.max(12, nBodies * 8 + 10), 15, 'fabrication');
      add('Grinding / Post-weld Cleaning', Math.max(5, faces * 0.15), 5, 'fabrication');
    } else {
      add('Bolting / Fastening', Math.max(8, nBodies * 4 + 8), 8, 'assembling');
      add('Torque Check', Math.max(3, (threads || nBodies) * 1.5), 4, 'assembling');
    }

    add('Dimensional Inspection', Math.max(8, nBodies * 4 + 6), 5, 'quality control');
    if (coating) add(`Surface Treatment (${coating})`, 25, 8, 'finishing');
    add('Final Inspection', Math.max(5, 5 + nBodies * 2), 5, 'quality control');
    add('Packaging', 10, 3, 'packaging');
    return ops;
  }

  if (kind === 'complex' || kind === 'housing') {
    const areaCm2 = (maxDim * midDim) / 100;
    const volCm3 = bbox ? (bbox.dx * bbox.dy * bbox.dz) / 1000 : 0;

    add('Raw Material Cutting', 3 + Math.max(maxDim, midDim) / 200, 5, 'machine shop');
    add('Milling (Facing)', Math.max(4, areaCm2 / 120), 10, 'machine shop');
    add('CNC Milling (3D / Contour / Pockets)', Math.max(20, bsplines * 8 + planes * 2 + volCm3 / 60), 25, 'machine shop', `${bsplines} freeform surface(s)`);
    if (holes > 0) add('Drilling', Math.max(4, holes * 2), 8, 'machine shop', `${holes} hole(s)`);
    if (threads > 0) add('Tapping', threads * 2, 5, 'machine shop', tf.threads.join(', '));
    if (kind === 'housing' || (hasH7 && holes > 0)) add('Boring (Line Boring)', Math.max(5, holes * 3 + 4), 8, 'machine shop', 'Main bore');
    if (hasHeat) {
      add(tempered ? 'Heat Treatment (Hardening)' : 'Heat Treatment', 60, 10, 'heat treatment');
      if (tempered) add('Tempering', 45, 5, 'heat treatment');
    }
    if (tightTol || (minRa != null && minRa <= 1.6) || hrc) add('Grinding / Finishing', Math.max(6, areaCm2 / 45), 10, 'machine shop');
    add(chamfer ? `Chamfering (${tf.chamfer})` : 'Deburring & Chamfering', Math.max(3, 3 + faces * 0.08), 3, 'machine shop');
    if (coating) add(`Surface Treatment (${coating})`, 20, 5, 'finishing');
    add('Final Inspection', Math.max(8, 8 + (planes + cylCount) * 1.0), 5, 'quality control');
    add('Packaging', 8, 2, 'packaging');
    return ops;
  }

  const areaCm2 = (maxDim * midDim) / 100;
  const volCm3 = bbox ? (bbox.dx * bbox.dy * bbox.dz) / 1000 : (maxDim * midDim * minDim) / 1000;
  const extraPlanes = Math.max(0, planes - 2);

  add('Raw Material Cutting', 2 + Math.max(maxDim, midDim) / 200, 5, 'machine shop', bbox ? fmtDims(bbox) : '');
  add('Milling (Facing)', Math.max(4, areaCm2 / 120), 10, 'machine shop');
  add('Milling (Profile / Pockets / Slots)', Math.max(8, extraPlanes * 3 + volCm3 / 80), 20, 'machine shop', extraPlanes ? `${extraPlanes} planar feature(s)` : '');
  if (holes > 0) add('Drilling', Math.max(3, holes * 1.5), 8, 'machine shop', `${holes} hole(s)`);
  if (threads > 0) add('Tapping', threads * 2, 5, 'machine shop', tf.threads.join(', '));
  if (hasH7) add('Boring / Reaming', Math.max(4, holes * 2.5), 6, 'machine shop', 'Precision fit');
  if (hasHeat) {
    add(tempered ? 'Heat Treatment (Hardening)' : 'Heat Treatment', 60, 10, 'heat treatment');
    if (tempered) add('Tempering', 45, 5, 'heat treatment');
  }
  if (tightTol || (minRa != null && minRa <= 0.8) || hrc) add('Surface Grinding', Math.max(5, areaCm2 / 60), 10, 'machine shop', minRa != null ? `Ra ${minRa}` : 'tight tolerance');
  add(chamfer ? `Chamfering (${tf.chamfer})` : 'Deburring & Chamfering', Math.max(2, 2 + faces * 0.08), 2, 'machine shop');
  if (coating) add(`Surface Treatment (${coating})`, 20, 5, 'finishing');
  add('Final Inspection', Math.max(5, 5 + (planes + cylCount + holes) * 1.0), 5, 'quality control');
  add('Packaging', 8, 2, 'packaging');
  return ops;
}

/* ─────────────────────────── Workshop history helpers ─────────────── */

const OP_SYNONYM_GROUPS = [
  ['packaging', 'shopping', 'packing', 'dispatch'],
  ['turning', 'lathe', 'turn'],
  ['milling', 'mill', 'machining center', 'cnc milling'],
  ['drilling', 'drill', 'hole'],
  ['tapping', 'threading', 'tap'],
  ['welding', 'weld', 'join'],
  ['deburring', 'chamfering', 'chamfer', 'deburr'],
  ['inspection', 'qc', 'quality', 'checking']
];

function tokenizeOp(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ')
    .filter(t => t && t.length > 1 && !['and', 'the', 'of', 'to', 'for', 'with'].includes(t));
}
const TOKEN_CANON = new Map();
for (const group of OP_SYNONYM_GROUPS) {
  for (const w of group) {
    for (const t of tokenizeOp(w)) if (!TOKEN_CANON.has(t)) TOKEN_CANON.set(t, group[0]);
  }
}
function canonTokens(name) {
  return tokenizeOp(name).map(t => TOKEN_CANON.get(t) || t);
}
function opSimilarity(a, b) {
  const ta = new Set(canonTokens(a)), tb = new Set(canonTokens(b));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

const KIND_OP_TOKENS = {
  shaft: ['turning', 'turn', 'facing', 'grinding', 'lathe', 'drilling', 'milling', 'tapping'],
  plate: ['milling', 'facing', 'drilling', 'boring', 'tapping', 'grinding'],
  sheet: ['cutting', 'laser', 'punching', 'bending', 'shearing', 'welding', 'deburring'],
  assembly: ['welding', 'fit', 'fitup', 'assembling', 'grinding', 'bolting'],
  fastener: ['assembling', 'bolting', 'fastening', 'torque', 'fitting'],
  complex: ['milling', 'cnc', 'drilling', 'boring', 'tapping'],
  gear: ['turning', 'gear', 'hobbing', 'grinding', 'milling'],
  bushing: ['turning', 'boring', 'honing', 'drilling', 'grinding'],
  housing: ['milling', 'boring', 'drilling', 'tapping', 'facing']
};

/* ─────────────────────────── UPDATED: gold-aware example finding ──── */

function findRelevantExamples(examples, kindInfo, textF, goldExamples = []) {
  const combined = [
    ...goldExamples.map(e => ({ ...e, is_gold: true })),
    ...(examples || []).map(e => ({ ...e, is_gold: false }))
  ];
  if (!combined.length) return [];

  const targetTokens = new Set(KIND_OP_TOKENS[kindInfo.kind] || []);
  const partNameNorm = norm(textF.partName || '');
  const materialNorm = norm(textF.material || '');
  const dimsNorm = norm(textF.dimensionsText || '');

  const scored = combined.map(ex => {
    let score = 0;
    const opTokens = new Set();
    for (const op of ex.operations || []) tokenizeOp(op.operation_name).forEach(t => opTokens.add(t));
    for (const t of targetTokens) if (opTokens.has(t)) score += 2;
    if (partNameNorm && ex.part_name && norm(ex.part_name).includes(partNameNorm)) score += 6;
    if (materialNorm && ex.material && norm(ex.material).includes(materialNorm)) score += 4;
    if (materialNorm && ex.material && norm(ex.material).includes('round bar') && materialNorm.includes('round bar')) score += 3;
    if (dimsNorm && ex.drawing_specs?.Dimensions && norm(ex.drawing_specs.Dimensions).includes(dimsNorm)) score += 3;
    if (ex.is_gold) score += 5;
    return { ex, score };
  }).sort((a, b) => b.score - a.score);

  return scored.filter(s => s.score > 0).slice(0, 5).map(s => ({ ...s.ex, score: s.score }));
}

/* ─────────────────────────── UPDATED: gold-aware blending ─────────── */

function blendWithExamples(ops, examples) {
  if (!examples || !examples.length) return { ops, matched: false, goldMatched: 0 };
  let matched = false;
  let goldMatched = 0;
  const exOps = [];
  for (const ex of examples) {
    for (const op of ex.operations || []) exOps.push({ ...op, _is_gold: !!ex.is_gold });
  }

  const out = ops.map(op => {
    let best = null, bestSim = 0;
    for (const eo of exOps) {
      const sim = opSimilarity(op.operation_name, eo.operation_name);
      const boosted = eo._is_gold ? sim + 0.1 : sim;
      if (boosted > bestSim) { bestSim = boosted; best = eo; }
    }

    if (best && bestSim >= 0.45) {
      matched = true;
      const isGold = !!best._is_gold;
      if (isGold && bestSim >= 0.55) {
        // Adopt gold directly — its times and name are authoritative
        goldMatched++;
        return {
          ...op,
          operation_name: best.operation_name || op.operation_name,
          operational_time: best.operational_time > 0 ? r05(best.operational_time) : op.operational_time,
          setup_time: best.setup_time >= 0 ? r05(best.setup_time) : op.setup_time,
          department: best.department || op.department
        };
      }
      const newName = (bestSim >= 0.6 && best.operation_name) ? best.operation_name : op.operation_name;
      let opTime = op.operational_time, setupTime = op.setup_time, dept = op.department;
      if (bestSim >= 0.75 && best.operational_time > 0) {
        opTime = r05((opTime + best.operational_time) / 2);
        if (best.setup_time > 0) setupTime = r05((setupTime + best.setup_time) / 2);
      }
      if (best.department && bestSim >= 0.6) dept = best.department;
      return { ...op, operation_name: newName, operational_time: opTime, setup_time: setupTime, department: dept };
    }
    return op;
  });
  return { ops: out, matched, goldMatched };
}

/* ─────────────────────────── Feature chips / reasoning ───────────── */

function buildFeatureChips(geo, tf, kindInfo) {
  const chips = [];
  const add = (label, value) => { if (value !== '' && value != null) chips.push({ label, value: String(value) }); };

  add('Shape', kindInfo.label);
  if (kindInfo.hintKey !== 'auto') add('User part type', kindInfo.hintLabel);
  if (tf.userStockType && tf.userStockType !== 'auto') add('Stock type', tf.userStockType);
  if (tf.userToleranceLevel && tf.userToleranceLevel !== 'auto') add('Tolerance level', tf.userToleranceLevel);
  if (tf.userHeatTreatment) add('Heat treatment', 'required (user)');
  if (tf.userWelding) add('Welding', 'required (user)');
  if (geo?.bbox) add('Envelope', fmtDims(geo.bbox));
  if (geo?.bodies) add('Bodies', geo.bodies);
  if (geo?.cylCount) add('Cylindrical faces', geo.cylCount);
  if (geo?.planes) add('Planar faces', geo.planes);
  if (geo?.bsplines) add('Freeform surfaces', geo.bsplines);
  if (geo?.cylRadiiUnique?.length) {
    const shown = geo.cylRadiiUnique.slice(0, 8).map(r => `Ø${(r * 2).toFixed((r * 2) % 1 ? 1 : 0)}`).join(', ');
    add('Cyl. diameters', shown + (geo.cylRadiiUnique.length > 8 ? '…' : ''));
  }
  if (tf.material) add('Material', tf.material);
  if (tf.diameters?.length) add('Drawing Ø', tf.diameters.slice(0, 8).map(d => `Ø${d}`).join(', '));
  if (tf.threads?.length) add('Threads', tf.threads.slice(0, 8).join(', '));
  if (tf.fits?.length) add('Fits', tf.fits.slice(0, 6).join(', '));
  if (tf.tolerances?.length) add('Tolerance', '±' + Math.min(...tf.tolerances));
  if (tf.raValues?.length) add('Surface finish', `Ra ${Math.min(...tf.raValues)}`);
  if (tf.heatTreatment || tf.hrc) add('Heat treatment', tf.heatTreatment || `HRC ${tf.hrc.min}-${tf.hrc.max}`);
  if (tf.coating) add('Coating', tf.coating);
  if (tf.welding) add('Welding', 'required');
  if (tf.chamfer) add('Chamfer', tf.chamfer);
  if (tf.quantity != null) add('Qty', tf.quantity);
  return chips;
}

function buildReasoning(geo, tf, kindInfo, historyMatched, examplesUsed, goldMatched) {
  const out = [];
  if (kindInfo.hintKey !== 'auto') {
    out.push(`Part type selected by user: "${kindInfo.hintLabel}"${kindInfo.matchedHint ? ' — matches file features (high confidence)' : ' — applied as strong prior'}`);
  }
  if (tf.userStockType && tf.userStockType !== 'auto') out.push(`User stock type: ${tf.userStockType}`);
  if (tf.userToleranceLevel && tf.userToleranceLevel !== 'auto') out.push(`User tolerance/finish level: ${tf.userToleranceLevel}`);
  if (tf.userHeatTreatment) out.push('User marked heat treatment required');
  if (tf.userWelding) out.push('User marked welding required');

  if (geo?.source === 'step') {
    out.push(`STEP B-rep: ${geo.bodies} bod${geo.bodies === 1 ? 'y' : 'ies'}, ${geo.faces} faces (${geo.planes} planar, ${geo.cylCount} cylindrical, ${geo.bsplines} freeform)`);
    if (geo.cylRadiiUnique?.length) {
      out.push(`Cylindrical diameters: ${geo.cylRadiiUnique.slice(0, 10).map(r => `Ø${(r * 2).toFixed(1)}`).join(', ')}`);
    }
  } else if (geo?.source === 'stl') {
    out.push(`STL mesh: ${geo.triangles || Math.round(geo.faces / 2)} triangles, envelope ${fmtDims(geo.bbox)}`);
    if (geo.roundness) out.push(`Roundness around longest axis: variation ${(geo.roundness.radiusStdRatio * 100).toFixed(0)}%${geo.roundness.isCylindrical ? ' → cylindrical' : ''}`);
    out.push('STL carries no surface types — holes/threads/tolerances read from drawing text');
  }
  if (tf.material) out.push(`Material: ${tf.material}`);
  if (tf.threads?.length) out.push(`Threads detected: ${tf.threads.slice(0, 6).join(', ')}`);
  if (tf.fits?.length) out.push(`ISO fits: ${tf.fits.slice(0, 6).join(', ')}`);
  if (tf.raValues?.length) out.push(`Surface finish Ra: ${tf.raValues.slice(0, 6).join(', ')}`);
  if (tf.hrc) out.push(`Hardness: HRC ${tf.hrc.min}-${tf.hrc.max}`);
  if (tf.heatTreatment) out.push(`Heat treatment note: ${tf.heatTreatment}`);
  if (tf.coating) out.push(`Coating: ${tf.coating}`);
  if (tf.welding) out.push('Weld callout found → joining operation included');
  if (tf.tightTol) out.push('Tight tolerance / fine finish → grinding or precision finishing included');
  if (goldMatched > 0) {
    out.push(`Adopted ${goldMatched} operation(s) directly from gold training example(s): ${examplesUsed.slice(0, 3).join(', ')}`);
  } else if (historyMatched) {
    out.push(`Blended operation names/times with ${examplesUsed?.length || 1} workshop example(s)${examplesUsed?.length ? ': ' + examplesUsed.join(', ') : ''}`);
  }
  return out;
}

function buildSummary(kindInfo, geo, tf, nOps) {
  const bits = [kindInfo.label];
  if (kindInfo.hintKey !== 'auto') bits.push(`(user: ${kindInfo.hintLabel})`);
  if (geo?.bbox) bits.push(fmtDims(geo.bbox));
  if (tf.material) bits.push(tf.material);
  const feat = [];
  if (geo?.cylCount) feat.push(`${geo.cylCount} cylindrical faces`);
  if (geo?.planes) feat.push(`${geo.planes} planar faces`);
  if (tf.threads?.length) feat.push(`${tf.threads.length} thread${tf.threads.length > 1 ? 's' : ''}`);
  if (tf.raValues?.length) feat.push(`Ra ${Math.min(...tf.raValues)}`);
  if (tf.heatTreatment || tf.hrc) feat.push('heat treatment');
  if (feat.length) bits.push(feat.join(', '));
  return `${bits.join(' · ')} → drafted ${nOps} operation${nOps === 1 ? '' : 's'}.`;
}

function computeConfidence(geo, tf, kindInfo, historyMatched, goldMatched) {
  const breakdown = [];

  let cadScore = 0, cadMax = 50;
  if (geo) {
    cadScore += 35;
    if (geo.bbox) cadScore += 10;
    if (geo.source === 'step') cadScore += 5;
    if (geo.cylRadiiUnique?.length) cadScore += 2;
  }
  cadScore = Math.min(cadScore, cadMax);
  breakdown.push({ label: 'CAD geometry', score: cadScore, max: cadMax, tip: geo ? '' : 'Upload STEP/STL from SolidWorks' });

  let drawScore = 0, drawMax = 35;
  if (tf.rawText?.trim()) drawScore += 8;
  if (tf.material) drawScore += 5;
  if (tf.threads?.length) drawScore += 4;
  if (tf.tolerances?.length || tf.fits?.length) drawScore += 4;
  if (tf.raValues?.length) drawScore += 4;
  if (tf.heatTreatment || tf.hrc || tf.coating) drawScore += 4;
  if (tf.welding) drawScore += 2;
  if (tf.quantity) drawScore += 2;
  if (tf.thickness != null) drawScore += 2;
  drawScore = Math.min(drawScore, drawMax);
  breakdown.push({ label: 'Drawing / OCR', score: drawScore, max: drawMax, tip: (tf.rawText?.trim() ? '' : 'Upload drawing PDF/PNG or fill Material/Tolerance in specs') });

  let hintScore = 0, hintMax = 18;
  if (kindInfo.hintKey !== 'auto') hintScore += 10;
  if (kindInfo.matchedHint) hintScore += 8;
  breakdown.push({ label: 'Part type hint', score: hintScore, max: hintMax, tip: kindInfo.hintKey === 'auto' ? 'Select Part Type to boost' : '' });

  let histScore = 0, histMax = 15;
  if (goldMatched > 0) histScore = 15;
  else if (historyMatched) histScore = 10;
  breakdown.push({ label: 'Training / workshop', score: histScore, max: histMax, tip: historyMatched ? '' : 'No similar saved sequence or gold example matched yet' });

  const base = 25;
  const raw = base + cadScore + drawScore + hintScore + histScore;
  const maxPossible = base + cadMax + drawMax + hintMax + histMax;
  const conf = clamp(Math.round((raw / maxPossible) * 100), 25, 98);
  return { confidence: conf, breakdown };
}

function inferPartName(filename, geo) {
  if (geo?.products?.length) {
    const p = geo.products.find(x => x && x.length > 1 && !/^(part|solid|body|none|default)$/i.test(x));
    if (p) return cleanName(p);
  }
  if (filename) {
    const base = filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    if (base) return cleanName(base);
  }
  return '';
}

/* ─────────────────────────── Optional LLM ────────────────────────── */

async function fetchWithTimeout(url, opts, ms = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}
function safeJsonParse(text) {
  if (!text) return null;
  let s = String(text).trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(s); } catch {}
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i >= 0 && j > i) { try { return JSON.parse(s.slice(i, j + 1)); } catch {} }
  return null;
}
function getLLM() {
  if (process.env.GEMINI_API_KEY) {
    return { provider: 'gemini', key: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' };
  }
  if (process.env.OPENAI_API_KEY) {
    return { provider: 'openai', key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL || 'gpt-4o-mini' };
  }
  return null;
}
async function callLLM({ system, user, image }) {
  const llm = getLLM();
  if (!llm || typeof fetch !== 'function') return null;

  if (llm.provider === 'gemini') {
    const parts = [{ text: (system ? system + '\n\n' : '') + user }];
    if (image?.dataBase64) parts.push({ inline_data: { mime_type: image.mime || 'image/jpeg', data: image.dataBase64 } });
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(llm.model)}:generateContent?key=${encodeURIComponent(llm.key)}`;
    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0.15, responseMimeType: 'application/json' }
      })
    }, 20000);
    if (!r.ok) throw new Error(`Gemini HTTP ${r.status}`);
    const j = await r.json();
    const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    return safeJsonParse(text);
  }

  const content = [{ type: 'text', text: (system ? system + '\n\n' : '') + user }];
  if (image?.dataBase64) content.push({ type: 'image_url', image_url: { url: `data:${image.mime || 'image/jpeg'};base64,${image.dataBase64}` } });
  const r = await fetchWithTimeout('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llm.key}` },
    body: JSON.stringify({
      model: llm.model,
      temperature: 0.15,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system || 'You are a manufacturing process planner.' },
        { role: 'user', content }
      ]
    })
  }, 20000);
  if (!r.ok) throw new Error(`OpenAI HTTP ${r.status}`);
  const j = await r.json();
  return safeJsonParse(j.choices?.[0]?.message?.content);
}

async function visionExtract(imageBase64, filename) {
  const system = 'You are a manufacturing engineer reading a mechanical drawing. Extract only what is visible. Reply with strict JSON only.';
  const user = `Analyse this engineering drawing (filename: ${filename || 'drawing'}). Return JSON:
{"shape":"shaft|plate|sheet|assembly|other","part_name":"","drawing_no":"","project_name":"","client_name":"","material":"","quantity":0,"diameters":[],"threads":[],"tolerances":[],"fits":[],"surface_finish_ra":[],"heat_treatment":"","hrc":null,"coating":"","welding":false,"chamfer":"","thickness_mm":null,"bends":0,"deburr":false,"notes":""}
Use null/empty when not shown.`;
  try {
    const out = await callLLM({ system, user, image: { dataBase64: imageBase64, mime: 'image/jpeg' } });
    if (!out || typeof out !== 'object') return null;
    return {
      material: out.material || '',
      diameters: (out.diameters || []).map(pnum),
      threads: (out.threads || []).map(x => String(x).toUpperCase()),
      tolerances: (out.tolerances || []).map(pnum),
      fits: (out.fits || []).map(String),
      raValues: (out.surface_finish_ra || []).map(pnum),
      heatTreatment: out.heat_treatment || '',
      coating: out.coating || '',
      welding: !!out.welding,
      chamfer: out.chamfer || '',
      quantity: out.quantity != null && out.quantity !== '' ? +out.quantity : null,
      partName: out.part_name || '',
      drawingNo: out.drawing_no || '',
      projectName: out.project_name || '',
      clientName: out.client_name || '',
      thickness_mm: out.thickness_mm != null ? +out.thickness_mm : null,
      bend: !!(out.bends && +out.bends > 0),
      deburr: !!out.deburr,
      keywords: out.shape && ['shaft', 'plate', 'sheet', 'assembly'].includes(out.shape) ? [out.shape] : [],
      hrc: out.hrc || null
    };
  } catch { return null; }
}

async function refineOpsWithLLM({ kindInfo, geo, textF, ops, filename, examples, userSpecs }) {
  const goldEx = (examples || []).filter(e => e.is_gold).map(e => ({
    part_name: e.part_name,
    is_gold: true,
    operations: (e.operations || []).map(o => ({
      operation_name: o.operation_name,
      operational_time: o.operational_time,
      setup_time: o.setup_time,
      department: o.department
    }))
  }));
  const recentEx = (examples || []).filter(e => !e.is_gold).map(e => ({
    part_name: e.part_name,
    is_gold: false,
    operations: (e.operations || []).map(o => ({
      operation_name: o.operation_name,
      operational_time: o.operational_time,
      setup_time: o.setup_time,
      department: o.department
    }))
  }));

  const payload = {
    filename,
    selected_part_type: kindInfo.hintKey !== 'auto' ? kindInfo.hintLabel : null,
    user_specs: userSpecs || {},
    shape: kindInfo.kind,
    shape_label: kindInfo.label,
    geometry: geo ? {
      source: geo.source, bodies: geo.bodies, faces: geo.faces, planes: geo.planes,
      cylindrical_faces: geo.cylCount || 0,
      cylinder_diameters_mm: (geo.cylRadiiUnique || []).slice(0, 12).map(r => +(r * 2).toFixed(1)),
      freeform_surfaces: geo.bsplines || 0,
      bbox_mm: geo.bbox ? [Math.round(geo.bbox.dx), Math.round(geo.bbox.dy), Math.round(geo.bbox.dz)] : null
    } : null,
    drawing: {
      material: textF.material || null,
      threads: textF.threads || [],
      tolerances: textF.tolerances || [],
      fits: textF.fits || [],
      ra: textF.raValues || [],
      heat_treatment: textF.heatTreatment || null,
      hrc: textF.hrc || null,
      coating: textF.coating || null,
      welding: !!textF.welding,
      chamfer: textF.chamfer || null,
      quantity: textF.quantity,
      tight_tolerance: !!textF.tightTol
    },
    gold_examples: goldEx,
    workshop_examples: recentEx,
    draft_operations: ops.map(o => ({
      operation_name: o.operation_name,
      operational_time: o.operational_time,
      setup_time: o.setup_time,
      department: o.department
    }))
  };

  const system = 'You are an experienced machine-shop process planner. You produce realistic operation sequences for quality inspection. Reply with strict JSON only.';
  const user = `Given this extracted part data and draft sequence, refine the sequence.

CRITICAL RULES FOR EXAMPLES:
- gold_examples (is_gold: true) are QUALITY-APPROVED training data. Follow their operation names, department names, and time ranges VERY closely. Deviate only if the geometry clearly requires a different operation.
- workshop_examples (is_gold: false) are recent saved sequences — use them as soft hints, not authoritative.
- Honour selected_part_type and user_specs.
- Keep operation names short and standard.
- Do not invent features not present in the input.
- Times are minutes.

Return JSON:
{"operations":[{"operation_name":"","operational_time":0,"setup_time":0,"department":"","notes":""}],"reasoning":["short point"]}

Data:
${JSON.stringify(payload)}`;

  try {
    const out = await callLLM({ system, user });
    if (!out || !Array.isArray(out.operations) || !out.operations.length) return null;
    const cleanOps = out.operations
      .map(o => ({
        operation_name: cleanName(o.operation_name || ''),
        operational_time: clamp(pnum(o.operational_time), 0.5, 600),
        setup_time: clamp(pnum(o.setup_time), 0, 120),
        department: String(o.department || '').trim(),
        notes: String(o.notes || '').trim()
      }))
      .filter(o => o.operation_name);
    if (!cleanOps.length) return null;
    return {
      operations: cleanOps,
      reasoning: Array.isArray(out.reasoning) ? out.reasoning.slice(0, 8).map(String) : null
    };
  } catch { return null; }
}

/* ─────────────────────────── Main entry ──────────────────────────── */

async function generateSequence(input = {}) {
  const {
    filename = '', dataBase64 = '', ocrText = '', fileKind = '',
    partType = 'auto', part_type,
    userSpecs = {},
    workshopExamples = [],
    goldExamples: goldInput = null
  } = input;

  const hintKey = normalizePartType(partType || part_type || 'auto');
  const hintInfo = partTypeInfo(hintKey);

  // Load gold examples: caller can pass them in, otherwise load from disk
  const goldExamples = Array.isArray(goldInput) ? goldInput.map(normalizeTrainingExample).filter(Boolean)
    : loadGoldExamples();

  let cadObj = input.cad || null;
  let drawObj = input.drawing || null;

  const fname = filename || (cadObj && cadObj.filename) || (drawObj && drawObj.filename) || '';
  const lower = String(fname).toLowerCase();

  if (!cadObj && !drawObj && dataBase64) {
    const kind = fileKind || (/\.(step|stp)$/i.test(lower) ? 'step' : /\.stl$/i.test(lower) ? 'stl' : /\.pdf$/i.test(lower) ? 'pdf' : 'image');
    if (kind === 'step' || kind === 'stl') {
      cadObj = { filename: fname, kind, dataBase64 };
    } else {
      drawObj = { filename: fname, kind: kind === 'pdf' ? 'pdf' : 'image', dataBase64, ocrText: ocrText || '' };
    }
  }

  let geo = null;
  const sourceParts = [];
  let ocr = ocrText || '';
  let drawBase64 = '';

  if (cadObj && cadObj.dataBase64) {
    const buf = Buffer.from(cadObj.dataBase64, 'base64');
    if (buf.length > 25 * 1024 * 1024) throw new Error('CAD file too large (max 25 MB)');
    const cadLower = String(cadObj.filename || '').toLowerCase();
    const cadKind = cadObj.kind || (/\.(step|stp)$/i.test(cadLower) ? 'step' : 'stl');
    if (cadKind === 'step') geo = analyzeStepText(buf.toString('utf8'), cadObj.filename || fname);
    else geo = analyzeStlBuffer(buf);
    sourceParts.push('cad');
  }

  if (drawObj) {
    if (drawObj.ocrText) ocr = [ocr, drawObj.ocrText].filter(Boolean).join('\n');
    if (drawObj.dataBase64) drawBase64 = drawObj.dataBase64;
  }

  let textF = parseDrawingText(ocr);
  if (ocr && ocr.trim()) sourceParts.push('drawing');

  if (drawBase64 && drawBase64.length < 7 * 1024 * 1024 && getLLM()) {
    try {
      const vf = await visionExtract(drawBase64, (drawObj && drawObj.filename) || fname);
      if (vf) { textF = mergeTextFeatures(textF, vf); sourceParts.push('ai-vision'); }
    } catch {}
  }

  textF = applyUserSpecs(textF, userSpecs);

  const kindInfo = classify(geo, textF, hintKey);
  let ops = estimateOps(kindInfo, geo, textF);

  // Gold + workshop history combined
  let matchedExamples = findRelevantExamples(workshopExamples, kindInfo, textF, goldExamples);
  let historyMatched = false;
  let goldMatched = 0;
  if (matchedExamples.length) {
    const blended = blendWithExamples(ops, matchedExamples);
    ops = blended.ops;
    historyMatched = blended.matched;
    goldMatched = blended.goldMatched;
    if (historyMatched) sourceParts.push('history');
    if (goldMatched > 0) sourceParts.push('gold');
  }
  const examplesUsed = matchedExamples.slice(0, 4).map(e => e.part_name || '(untitled)');
  const goldExamplesUsed = matchedExamples.filter(e => e.is_gold).map(e => e.part_name || '(untitled)');

  // LLM refinement (with gold + recent examples clearly separated)
  if (getLLM() && ops.length && typeof fetch === 'function') {
    try {
      const refined = await refineOpsWithLLM({
        kindInfo, geo, textF, ops, filename: fname,
        examples: matchedExamples, userSpecs
      });
      if (refined?.operations?.length) {
        ops = refined.operations;
        if (refined.reasoning?.length) kindInfo.reasons.push(...refined.reasoning);
        sourceParts.push('ai-llm');
      }
    } catch {}
  }

  const meta = {
    part_name: textF.partName || inferPartName(fname, geo) || '',
    project_name: textF.projectName || textF.title || '',
    sub_assembly_name: '',
    sub_sub_assembly_name: '',
    part_drawing: textF.drawingNo || '',
    client_name: textF.clientName || '',
    tag_no: '',
    work_station: kindInfo.deptDefault || '',
    location: '',
    quantity: textF.quantity != null ? String(textF.quantity) : ''
  };

  const features = buildFeatureChips(geo, textF, kindInfo);
  const confObj = computeConfidence(geo, textF, kindInfo, historyMatched, goldMatched);
  const reasoning = [
    ...kindInfo.reasons,
    ...buildReasoning(geo, textF, kindInfo, historyMatched, examplesUsed, goldMatched)
  ].slice(0, 16);
  const summary = buildSummary(kindInfo, geo, textF, ops.length);

  return {
    ok: true,
    source: sourceParts.join('+') || 'text',
    kind: kindInfo.kind,
    kindLabel: kindInfo.label,
    partType: hintKey,
    partTypeLabel: hintInfo.label,
    matchedHint: kindInfo.matchedHint,
    matchedHistory: historyMatched,
    goldMatched,
    examplesUsed,
    goldExamplesUsed,
    goldLoadedCount: goldExamples.length,
    geometry: geo,
    text_features: textF,
    meta,
    features,
    reasoning,
    summary,
    confidence: confObj.confidence,
    confidenceBreakdown: confObj.breakdown,
    operations: ops.map(o => ({
      operation_name: o.operation_name,
      operational_time: o.operational_time,
      setup_time: o.setup_time,
      operator_name: '',
      department: o.department || '',
      notes: o.notes || ''
    }))
  };
}

module.exports = { generateSequence };

async function generateSequencesBatch(inputs = [], opts = {}) {
  const list = Array.isArray(inputs) ? inputs : [];
  const results = [];
  for (let i = 0; i < list.length; i++) {
    try {
      const r = await generateSequence(list[i] || {});
      results.push({ ...r, ok: true, part_name: r?.meta?.part_name || list[i]?.extractedMeta?.part_name || list[i]?.filename || `Part ${i + 1}` });
    } catch (err) {
      results.push({ ok: false, error: err.message, part_name: list[i]?.extractedMeta?.part_name || list[i]?.filename || `Part ${i + 1}` });
    }
  }
  return { ok: true, batch: true, count: results.length, results };
}

module.exports = { generateSequence, generateSequencesBatch };
